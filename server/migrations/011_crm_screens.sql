-- CRM screens: how and in what language the client wants to study.
-- NULL — not asked yet. Only adds columns, nothing existing changes.
ALTER TABLE crm_leads
  ADD COLUMN IF NOT EXISTS format   text,  -- offline | online
  ADD COLUMN IF NOT EXISTS language text;  -- ru | uz
