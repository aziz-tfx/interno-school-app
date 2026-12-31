-- CRM foundation (docs/ТЗ_CRM.md, stage 1): the logic hangs on codes, not on
-- stage names; money moves deals through a queue; per-school switches.
--
-- Nothing changes for a school until it turns a switch on (crm_rules) or
-- applies the stage mapping: the new columns are empty and the payments
-- trigger does nothing while «auto_stages» is off.

-- ─── Funnels and stages are recognised by code ───────────────────────────
ALTER TABLE crm_pipelines ADD COLUMN code text;           -- sales | postpay | return
CREATE UNIQUE INDEX crm_pipelines_code_idx ON crm_pipelines (tenant_id, code) WHERE code IS NOT NULL;

ALTER TABLE crm_stages ADD COLUMN code text;              -- inbox, new, …, booking, won, lost
-- A stage folded into another one by the mapping: hidden, but kept because
-- the timeline and the amo import still refer to it.
ALTER TABLE crm_stages ADD COLUMN merged_into uuid REFERENCES crm_stages(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX crm_stages_code_idx ON crm_stages (pipeline_id, code) WHERE code IS NOT NULL;
CREATE INDEX crm_stages_merged_idx ON crm_stages (merged_into) WHERE merged_into IS NOT NULL;

-- Which deal stood where before the mapping, so it can be put back.
CREATE TABLE crm_stage_moves (
  tenant_id     text NOT NULL,
  lead_id       uuid NOT NULL REFERENCES crm_leads(id) ON DELETE CASCADE,
  from_stage_id uuid NOT NULL,
  to_stage_id   uuid NOT NULL,
  moved_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_stage_moves_idx ON crm_stage_moves (tenant_id, moved_at);

-- ─── Loss reasons ────────────────────────────────────────────────────────
CREATE TABLE crm_loss_reasons (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         text NOT NULL,
  name_ru           text NOT NULL,
  name_uz           text NOT NULL DEFAULT '',
  returnable        boolean NOT NULL DEFAULT true,  -- goes to «Возврат лидов» later
  return_after_days integer,
  needs_comment     boolean NOT NULL DEFAULT false,
  sort              integer NOT NULL DEFAULT 0,
  archived          boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, name_ru)
);
CREATE TRIGGER crm_loss_reasons_updated_at BEFORE UPDATE ON crm_loss_reasons FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ─── Deals ───────────────────────────────────────────────────────────────
ALTER TABLE crm_leads
  ADD COLUMN parent_lead_id  uuid REFERENCES crm_leads(id) ON DELETE SET NULL, -- the deal this one grew out of
  ADD COLUMN origin_source   text,                                             -- first source of that chain
  ADD COLUMN loss_reason_id  uuid REFERENCES crm_loss_reasons(id) ON DELETE SET NULL,
  -- «Бронь» / «Успешно» set from the payments; people can't move such a deal
  ADD COLUMN stage_by_system boolean NOT NULL DEFAULT false,
  -- { paid, threshold, remaining, signed, saleId, saleDate } — written by crm/sales.js
  ADD COLUMN sale_state      jsonb;
CREATE INDEX crm_leads_student_idx ON crm_leads (student_id) WHERE student_id IS NOT NULL;

-- ─── Switches ────────────────────────────────────────────────────────────
CREATE TABLE crm_rules (
  tenant_id  text NOT NULL,
  key        text NOT NULL,                      -- auto_stages | access | dedupe
  enabled    boolean NOT NULL DEFAULT false,
  params     jsonb NOT NULL DEFAULT '{}'::jsonb, -- auto_stages: { since }
  updated_by text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- ─── Event queue ─────────────────────────────────────────────────────────
-- Append-only: writers never wait for the worker. The worker takes every
-- pending event of one entity at once, so a burst costs one recalculation.
CREATE TABLE outbox_events (
  id              bigserial PRIMARY KEY,
  tenant_id       text NOT NULL,
  topic           text NOT NULL,                 -- student.money
  entity_id       text NOT NULL,
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts        integer NOT NULL DEFAULT 0,
  last_error      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  done_at         timestamptz
);
CREATE INDEX outbox_events_pending_idx ON outbox_events (next_attempt_at, id) WHERE done_at IS NULL;
CREATE INDEX outbox_events_entity_idx ON outbox_events (tenant_id, topic, entity_id) WHERE done_at IS NULL;

-- Payments change in many places (sale form, Finance, Payme, online signing,
-- import) — the trigger catches all of them, in the same transaction.
CREATE FUNCTION enqueue_student_money() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  tenant text := CASE WHEN TG_OP = 'DELETE' THEN OLD.tenant_id ELSE NEW.tenant_id END;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM crm_rules r WHERE r.tenant_id = tenant AND r.key = 'auto_stages' AND r.enabled) THEN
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
CREATE TRIGGER payments_money_event AFTER INSERT OR UPDATE OR DELETE ON payments
  FOR EACH ROW EXECUTE FUNCTION enqueue_student_money();
