-- Automation and «Возврат лидов» (docs/ТЗ_CRM.md, sections 5.2, 7 and 9; stage 4).
--
-- Nothing changes for a school until it turns the rules on (crm_rules): the
-- new tables stay empty and the new columns stay null.

-- ─── Who is on the line ──────────────────────────────────────────────────
CREATE TABLE crm_agent_status (
  id           text PRIMARY KEY REFERENCES employees(id) ON DELETE CASCADE, -- the employee
  tenant_id    text NOT NULL,
  online       boolean NOT NULL DEFAULT false,
  since        timestamptz NOT NULL DEFAULT now(),
  source       text NOT NULL DEFAULT 'manual',        -- manual | door (time tracking) | schedule (end of the day)
  turn         double precision NOT NULL DEFAULT 0,   -- place in the queue: the smallest gets the next request
  last_lead_at timestamptz
);
CREATE INDEX crm_agent_status_online_idx ON crm_agent_status (tenant_id) WHERE online;

ALTER TABLE crm_leads
  ADD COLUMN assigned_at        timestamptz, -- when the present manager got it: «нет ответа» is counted from here
  ADD COLUMN first_response_min integer,     -- working minutes until the first answer (rule response_time)
  ADD COLUMN return_on          date;        -- the day a refused client named themselves
CREATE INDEX crm_leads_silent_idx ON crm_leads (tenant_id, assigned_at)
  WHERE first_response_at IS NULL AND assigned_at IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX crm_leads_parent_idx ON crm_leads (parent_lead_id) WHERE parent_lead_id IS NOT NULL;

-- Whose the request was, one row per hand-over
CREATE TABLE crm_lead_transfers (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  text NOT NULL,
  lead_id    uuid NOT NULL REFERENCES crm_leads(id) ON DELETE CASCADE,
  from_id    text,
  to_id      text,
  kind       text NOT NULL, -- turn | returning (same manager as before) | no_answer | manual
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_lead_transfers_lead_idx ON crm_lead_transfers (lead_id, created_at);

-- What the rules tell a person (the bell). `key` — said once.
CREATE TABLE crm_notices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL,
  employee_id text NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  type        text NOT NULL,
  lead_id     uuid REFERENCES crm_leads(id) ON DELETE CASCADE,
  data        jsonb NOT NULL DEFAULT '{}'::jsonb,
  key         text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, employee_id, key)
);
CREATE INDEX crm_notices_person_idx ON crm_notices (employee_id, created_at DESC);

-- ─── Loss reasons the logic knows by code, whatever they are renamed to ──
ALTER TABLE crm_loss_reasons ADD COLUMN code text;
UPDATE crm_loss_reasons r SET code = v.code FROM (VALUES
  ('Дорого', 'price'), ('Нет денег сейчас', 'money'), ('Не подходит расписание', 'schedule'), ('Не отвечает', 'silent'),
  ('Не пришёл на урок', 'no_show'), ('Думает / советуется', 'thinking'), ('Выбрал другую школу', 'other_school'),
  ('Передумал / нет интереса', 'no_interest'), ('Нет филиала рядом', 'no_branch'), ('Дубль, спам, ошибка номером', 'spam'),
  ('Просил не беспокоить', 'never'), ('Другое', 'other')) AS v(name, code) WHERE r.name_ru = v.name;

-- ─── Open lessons ────────────────────────────────────────────────────────
CREATE TABLE crm_open_lessons (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    text NOT NULL,
  branch_id    text NOT NULL,
  course_id    text,
  language     text,          -- ru | uz
  teacher_id   text,
  starts_at    timestamptz NOT NULL,
  seats        integer NOT NULL CHECK (seats > 0),
  note         text NOT NULL DEFAULT '',
  cancelled_at timestamptz,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_open_lessons_time_idx ON crm_open_lessons (tenant_id, starts_at);

CREATE TABLE crm_lesson_bookings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      text NOT NULL,
  lesson_id      uuid NOT NULL REFERENCES crm_open_lessons(id) ON DELETE CASCADE,
  lead_id        uuid NOT NULL REFERENCES crm_leads(id) ON DELETE CASCADE,
  status         text NOT NULL DEFAULT 'booked' CHECK (status IN ('booked', 'confirmed', 'came', 'missed', 'moved', 'cancelled')),
  marked_by      text,
  marked_at      timestamptz,
  reminded_day   boolean NOT NULL DEFAULT false,
  reminded_hours boolean NOT NULL DEFAULT false,
  created_by     text,        -- null — the AI agent
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
-- a client is on one lesson once; moved and cancelled ones are history
CREATE UNIQUE INDEX crm_lesson_bookings_one_idx ON crm_lesson_bookings (lesson_id, lead_id) WHERE status NOT IN ('moved', 'cancelled');
CREATE INDEX crm_lesson_bookings_lead_idx ON crm_lesson_bookings (lead_id);

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['crm_open_lessons', 'crm_lesson_bookings'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t || '_updated_at', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['crm_agent_status', 'crm_notices', 'crm_open_lessons', 'crm_lesson_bookings'] LOOP
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION notify_change()', t || '_notify', t);
  END LOOP;
END $$;
