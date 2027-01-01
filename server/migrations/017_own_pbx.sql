-- The school's own telephony (docs/ТЗ_CRM.md, section 11; stage 6, step Б).
-- The server of telephony is separate (pbx/); here are its address, the shared
-- secret (sealed, crm/pbx/own.js) and the settings it reads from the CRM.
CREATE TABLE crm_pbx (
  id         text PRIMARY KEY,                    -- the school
  tenant_id  text NOT NULL,
  url        text NOT NULL,
  secret     text NOT NULL,
  config     jsonb NOT NULL DEFAULT '{}'::jsonb,  -- numbers, people, limits…: shared/pbxConfig.js
  seen_at    timestamptz,                         -- when it last asked us for the settings
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (id = tenant_id)
);

ALTER TABLE crm_calls
  ADD COLUMN number    text,                              -- which number of the school
  ADD COLUMN lang      text,                              -- chosen in the menu: ru | uz
  ADD COLUMN voicemail boolean NOT NULL DEFAULT false,    -- nobody answered, but they left a message
  ADD COLUMN outcome   text CHECK (outcome IN ('reached', 'no_answer', 'callback', 'wrong_number')),
  ADD COLUMN pinned    boolean NOT NULL DEFAULT false;    -- the recording is kept past its time

-- «Перерыв» — neither calls nor requests; «Не беспокоить» — requests only
ALTER TABLE crm_agent_status ADD COLUMN pause text CHECK (pause IN ('break', 'dnd'));

CREATE TRIGGER crm_pbx_notify AFTER INSERT OR UPDATE OF url, secret, config OR DELETE ON crm_pbx FOR EACH ROW EXECUTE FUNCTION notify_change();
