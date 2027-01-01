-- Two promises of the privacy policy (docs/legal).

-- ─── Student passwords are not readable any more ─────────────────────────
-- The card of a student kept the LMS password in clear so that staff could
-- look it up. Signing in never used it (employees.password_hash does), so
-- the passwords people already have keep working. The audit trail copied
-- whole cards, passwords included.
UPDATE students SET data = data - 'lmsPassword' WHERE data ? 'lmsPassword';

UPDATE audit_log
   SET data = data #- '{before,lmsPassword}' #- '{after,lmsPassword}' #- '{before,password}' #- '{after,password}'
 WHERE data->'before' ?| ARRAY['lmsPassword', 'password']
    OR data->'after'  ?| ARRAY['lmsPassword', 'password'];

-- ─── What was erased on a person's request (crm/erase.js) ────────────────
-- Only ids: amoCRM and the old Firestore still have copies, and an import
-- must not bring an erased person back. kind: amo_contact | amo_lead | a
-- table of documents (students, employees, leads…).
CREATE TABLE erased_refs (
  tenant_id text NOT NULL,
  kind      text NOT NULL,
  ref       text NOT NULL,
  erased_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, kind, ref)
);
