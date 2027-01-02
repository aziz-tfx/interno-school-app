-- Moving from amoCRM (docs/ТЗ_CRM.md, section 16): checks and transfers run from
-- the settings page, what they found, and where merged cards went.

-- A card folded into another: a later import from amoCRM follows the link
-- instead of bringing the double back.
ALTER TABLE crm_contacts ADD COLUMN merged_into uuid REFERENCES crm_contacts(id) ON DELETE SET NULL;
ALTER TABLE crm_leads    ADD COLUMN merged_into uuid REFERENCES crm_leads(id) ON DELETE SET NULL;
CREATE INDEX crm_contacts_merged_idx ON crm_contacts (merged_into) WHERE merged_into IS NOT NULL;
CREATE INDEX crm_leads_merged_idx ON crm_leads (merged_into) WHERE merged_into IS NOT NULL;

-- Contacts merged before the column existed: their history line says into whom
UPDATE crm_contacts c SET merged_into = a.contact_id
  FROM crm_activities a, jsonb_array_elements_text(a.meta->'mergedIds') m(id)
 WHERE a.type = 'system' AND jsonb_typeof(a.meta->'mergedIds') = 'array'
   AND c.id::text = m.id AND c.tenant_id = a.tenant_id AND c.deleted_at IS NOT NULL AND a.contact_id IS NOT NULL AND a.contact_id <> c.id;
-- …always the last one of a chain: A into B, B into C → A into C
DO $$ BEGIN
  FOR i IN 1..50 LOOP
    UPDATE crm_contacts c SET merged_into = p.merged_into FROM crm_contacts p WHERE p.id = c.merged_into AND p.merged_into IS NOT NULL AND p.merged_into <> c.id;
    EXIT WHEN NOT FOUND;
  END LOOP;
END $$;

CREATE TABLE crm_transfer_runs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   text NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('check', 'import')),
  whole       boolean NOT NULL DEFAULT false,      -- import: everything, not only what changed
  status      text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'error', 'cancelled')),
  progress    jsonb NOT NULL DEFAULT '{}'::jsonb,  -- { phase, n }
  result      jsonb,                               -- figures only, no clients
  error       text,
  attempts    integer NOT NULL DEFAULT 0,
  created_by  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  started_at  timestamptz,
  beat_at     timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
-- one at a time in a school
CREATE UNIQUE INDEX crm_transfer_runs_active_idx ON crm_transfer_runs (tenant_id) WHERE status IN ('queued', 'running');
CREATE INDEX crm_transfer_runs_last_idx ON crm_transfer_runs (tenant_id, kind, created_at DESC);

-- The differences a check found, one row each
CREATE TABLE crm_transfer_items (
  id          bigserial PRIMARY KEY,
  run_id      uuid NOT NULL REFERENCES crm_transfer_runs(id) ON DELETE CASCADE,
  tenant_id   text NOT NULL,
  kind        text NOT NULL,       -- crm/transfer/check.js KINDS
  name        text NOT NULL DEFAULT '',
  amo_lead    bigint,
  amo_contact bigint,
  lead_id     uuid,
  contact_id  uuid,
  student_id  text,
  in_amo      text,
  in_crm      text,
  side        text                 -- where it was changed later: amo | crm
);
CREATE INDEX crm_transfer_items_run_idx ON crm_transfer_items (run_id, kind, id);
