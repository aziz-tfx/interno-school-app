-- Payment schedules (docs/ТЗ_CRM.md, section 6, stage 3).
--
-- Nothing changes for a school until it turns the `payment_plans` switch on
-- (crm_rules): the tables stay empty and both triggers do nothing.

-- ─── The schedule of a student ───────────────────────────────────────────
CREATE TABLE payment_plans (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      text NOT NULL,
  student_id     text NOT NULL REFERENCES students(id) ON DELETE CASCADE,
  lead_id        uuid REFERENCES crm_leads(id) ON DELETE SET NULL, -- the deal in «Контроль постоплат»
  owner_id       text REFERENCES employees(id) ON DELETE SET NULL, -- who collects; Payme never changes it
  status         text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'cancelled')),
  -- on_schedule | due_soon | overdue | paid | cancelled, as of the last recalculation
  state          text,
  total          numeric(14, 0) NOT NULL,            -- price of the course the parts were made for
  prepaid        numeric(14, 0) NOT NULL DEFAULT 0,  -- paid outside the parts: total = prepaid + sum(parts)
  source         text NOT NULL,                      -- form | date (one old nextPaymentDate) | manual
  payment_id     text,                               -- the payment whose form carried the schedule
  payer          jsonb,                              -- { name, phone } when a company pays
  promise        jsonb,                              -- { id, date, amount, paid, by, at }: valid now
  promise_broken boolean NOT NULL DEFAULT false,
  frozen_from    date,                               -- frozen since; null — studies
  frozen_until   date,                               -- known only for freezes made through a request
  frozen_shift   integer NOT NULL DEFAULT 0,         -- days the parts were already moved by
  cancelled      jsonb,                              -- { on, reason, lastLesson, refund, refundPaymentId, by }
  created_by     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX payment_plans_active_idx ON payment_plans (tenant_id, student_id) WHERE status = 'active';
CREATE INDEX payment_plans_student_idx ON payment_plans (student_id);
CREATE INDEX payment_plans_lead_idx ON payment_plans (lead_id) WHERE lead_id IS NOT NULL;
CREATE TRIGGER payment_plans_updated_at BEFORE UPDATE ON payment_plans FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE payment_installments (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL,
  plan_id     uuid NOT NULL REFERENCES payment_plans(id) ON DELETE CASCADE,
  seq         integer NOT NULL,
  due_date    date NOT NULL,
  base_date   date NOT NULL,              -- the agreed date a manager's own 14 days are counted from
  postponed   integer NOT NULL DEFAULT 0, -- moves made by the manager since then
  amount      numeric(14, 0) NOT NULL CHECK (amount > 0),
  paid_amount numeric(14, 0) NOT NULL DEFAULT 0,
  paid_at     date,                       -- day of the payment that closed it
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_id, seq)
);
CREATE INDEX payment_installments_due_idx ON payment_installments (tenant_id, due_date);

-- Everything that happened to a schedule. `key` makes one-time events
-- one-time (a reminder of a given day, a payment's schedule applied once).
CREATE TABLE payment_plan_events (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  text NOT NULL,
  plan_id    uuid NOT NULL REFERENCES payment_plans(id) ON DELETE CASCADE,
  type       text NOT NULL,  -- created | recalc | postpone | promise | promise_kept | promise_broken | freeze | unfreeze | cancel | refund | reminder
  before     jsonb,
  after      jsonb,
  author_id  text,           -- null — the system
  reason     text,
  key        text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX payment_plan_events_plan_idx ON payment_plan_events (plan_id, created_at DESC);
CREATE INDEX payment_plan_events_type_idx ON payment_plan_events (tenant_id, type, created_at);
CREATE UNIQUE INDEX payment_plan_events_key_idx ON payment_plan_events (plan_id, key) WHERE key IS NOT NULL;

-- What a manager can only ask for: a longer delay, a freeze, a termination.
CREATE TABLE payment_plan_requests (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL,
  plan_id     uuid NOT NULL REFERENCES payment_plans(id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('postpone', 'freeze', 'terminate')),
  status      text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  payload     jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason      text NOT NULL DEFAULT '',
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  decided_by  text,
  decided_at  timestamptz,
  decision    text
);
CREATE UNIQUE INDEX payment_plan_requests_one_idx ON payment_plan_requests (plan_id, type) WHERE status = 'pending';
CREATE INDEX payment_plan_requests_open_idx ON payment_plan_requests (tenant_id, created_at) WHERE status = 'pending';

CREATE TRIGGER payment_plans_notify AFTER INSERT OR UPDATE OR DELETE ON payment_plans FOR EACH ROW EXECUTE FUNCTION notify_change();
CREATE TRIGGER payment_plan_requests_notify AFTER INSERT OR UPDATE OR DELETE ON payment_plan_requests FOR EACH ROW EXECUTE FUNCTION notify_change();

-- ─── Tasks the system sets ───────────────────────────────────────────────
-- 'call:<due date>:<day>' and the like: one task per occasion, however often
-- the student is recalculated; also how the system closes its own tasks.
ALTER TABLE crm_tasks ADD COLUMN system_key text;
CREATE UNIQUE INDEX crm_tasks_system_idx ON crm_tasks (tenant_id, system_key) WHERE system_key IS NOT NULL;

-- ─── The queue listens to payments and students ──────────────────────────
CREATE OR REPLACE FUNCTION enqueue_student_money() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tenant text := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm_rules r WHERE r.tenant_id = tenant AND r.key IN ('auto_stages', 'payment_plans') AND r.enabled) THEN
    RETURN NULL;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.student_id IS NOT NULL AND NEW.student_id <> '' THEN
    INSERT INTO outbox_events (tenant_id, topic, entity_id) VALUES (tenant, 'student.money', NEW.student_id);
  END IF;
  -- deleted, or moved to another student
  IF TG_OP <> 'INSERT' AND OLD.student_id IS NOT NULL AND OLD.student_id <> ''
     AND (TG_OP = 'DELETE' OR OLD.student_id IS DISTINCT FROM NEW.student_id) THEN
    INSERT INTO outbox_events (tenant_id, topic, entity_id) VALUES (tenant, 'student.money', OLD.student_id);
  END IF;
  RETURN NULL;
END $$;

-- The recalculation writes to students itself: it sets interno.plan_sync for
-- its transaction, so it never wakes itself up.
CREATE FUNCTION enqueue_student_terms() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('interno.plan_sync', true), '') = '1' THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM crm_rules r WHERE r.tenant_id = NEW.tenant_id AND r.key = 'payment_plans' AND r.enabled) THEN
    INSERT INTO outbox_events (tenant_id, topic, entity_id) VALUES (NEW.tenant_id, 'student.money', NEW.id);
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER students_terms_event AFTER UPDATE ON students
  FOR EACH ROW WHEN (
    (OLD.data->'status', OLD.data->'totalCoursePrice', OLD.data->'bonusCourses', OLD.data->'course', OLD.data->'freeAccess', OLD.data->'nextPaymentDate')
    IS DISTINCT FROM
    (NEW.data->'status', NEW.data->'totalCoursePrice', NEW.data->'bonusCourses', NEW.data->'course', NEW.data->'freeAccess', NEW.data->'nextPaymentDate'))
  EXECUTE FUNCTION enqueue_student_terms();
