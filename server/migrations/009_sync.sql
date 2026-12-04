-- Incremental sync for the document tables.
--
-- A browser keeps its last copy of a collection and asks only for what
-- changed since (GET /api/collections/:name/changes?since=…) instead of
-- downloading every student and payment on each page load.
--
--   • updated_at tells which rows changed. It is now the time of the
--     statement, not of the transaction's start: a row written by a long
--     transaction would otherwise look older than a sync that ran meanwhile
--     and be skipped by it.
--   • deleted rows leave a tombstone, so "what changed" can include them.
--     Tombstones are pruned after a while (src/documents.js); a browser
--     whose copy is older than that reloads the collection in full.

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END $$;

CREATE TABLE doc_tombstones (
  tenant_id  text NOT NULL,
  tbl        text NOT NULL,
  id         text NOT NULL,
  deleted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant_id, tbl, id)
);
CREATE INDEX doc_tombstones_since_idx ON doc_tombstones (tenant_id, tbl, deleted_at);

CREATE FUNCTION record_tombstone() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO doc_tombstones (tenant_id, tbl, id) VALUES (OLD.tenant_id, TG_TABLE_NAME, OLD.id)
  ON CONFLICT (tenant_id, tbl, id) DO UPDATE SET deleted_at = clock_timestamp();
  RETURN NULL;
END $$;

-- Every document table (those made by create_doc_table in 001_core.sql).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'tenants', 'tenant_integrations', 'settings',
    'employees', 'branches', 'rooms', 'courses', 'groups', 'teachers', 'students',
    'payments', 'payme_transactions', 'schedule', 'attendance',
    'sales_plans', 'amo_plans', 'report_plans', 'report_daily',
    'contract_templates', 'automation_settings', 'audit_log', 'messages', 'leads',
    'lms_lessons', 'lms_assignments', 'lms_submissions', 'lms_announcements',
    'lms_modules', 'lms_progress', 'lms_video_progress', 'student_game_data',
    'ai_agent_conversations', 'ai_agent_alerts'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ALTER COLUMN updated_at SET DEFAULT clock_timestamp()', t);
    EXECUTE format('CREATE INDEX %I ON %I (tenant_id, updated_at, id)', t || '_sync_idx', t);
    EXECUTE format('CREATE TRIGGER %I AFTER DELETE ON %I FOR EACH ROW EXECUTE FUNCTION record_tombstone()', t || '_tombstone', t);
  END LOOP;
END $$;
