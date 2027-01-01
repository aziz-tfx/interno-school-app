-- «Чаты» (docs/ТЗ_CRM.md, section 10; stage 5): Instagram and Telegram inside the CRM.
--
-- Nothing changes for a school until it connects a channel and turns the
-- `chats` rule on: the tables stay empty. Adding nullable columns and
-- indexes on them doesn't rewrite crm_activities / crm_files.

-- ─── Connected accounts ──────────────────────────────────────────────────
CREATE TABLE crm_channels (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        text NOT NULL,
  type             text NOT NULL CHECK (type IN ('telegram', 'instagram')),
  external_id      text NOT NULL,                 -- the bot's / account's own number
  name             text NOT NULL DEFAULT '',      -- @name
  credentials      text,                          -- encrypted (lib/secretBox.js)
  can_send         boolean NOT NULL DEFAULT false, -- off: only receives (amo answers)
  settings         jsonb NOT NULL DEFAULT '{}'::jsonb,
  status           text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok', 'error', 'off')), -- off: disconnected, the history stays
  last_error       text,
  last_error_at    timestamptz,
  last_inbound_at  timestamptz,
  checked_at       timestamptz,
  token_expires_at timestamptz,
  created_by       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, type, external_id)
);
-- one account answers from one school
CREATE UNIQUE INDEX crm_channels_live_idx ON crm_channels (type, external_id) WHERE status <> 'off';

-- The school's own Meta app, through which Instagram is connected
CREATE TABLE crm_meta_apps (
  tenant_id    text PRIMARY KEY,
  app_id       text NOT NULL,
  config_id    text NOT NULL DEFAULT '',
  secret       text NOT NULL,                     -- encrypted
  verify_token text NOT NULL,
  updated_by   text,
  updated_at   timestamptz NOT NULL DEFAULT now()
);

-- ─── Conversations: one per person per account ───────────────────────────
CREATE TABLE crm_conversations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       text NOT NULL,
  channel_id      uuid NOT NULL REFERENCES crm_channels(id) ON DELETE CASCADE,
  external_id     text NOT NULL,                  -- the person's number in the channel
  name            text NOT NULL DEFAULT '',
  username        text,
  contact_id      uuid NOT NULL REFERENCES crm_contacts(id) ON DELETE CASCADE,
  lead_id         uuid REFERENCES crm_leads(id) ON DELETE SET NULL,
  last_inbound_at timestamptz,                    -- private messages only: the 24 hours count from it
  last_message_at timestamptz NOT NULL DEFAULT now(),
  unread          integer NOT NULL DEFAULT 0,
  waiting_since   timestamptz,                    -- the client waits for an answer
  -- the AI agent
  mode            text NOT NULL DEFAULT 'ai' CHECK (mode IN ('ai', 'human', 'off')),
  ai_resume_at    timestamptz,                    -- human: when the agent may answer again; null — when turned on
  ai_due_at       timestamptz,                    -- has something to answer, not before this
  ai_attempts     integer NOT NULL DEFAULT 0,
  ai_error        text,
  ai_replies      integer NOT NULL DEFAULT 0,     -- since it was last turned on
  ai_usage        jsonb NOT NULL DEFAULT '{}'::jsonb, -- { prompt, completion, replies }
  handoff_reason  text,
  follow_up_at    timestamptz,
  follow_up_base  timestamptz,
  follow_ups_sent integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (channel_id, external_id)
);
CREATE INDEX crm_conversations_list_idx ON crm_conversations (tenant_id, last_message_at DESC);
CREATE INDEX crm_conversations_waiting_idx ON crm_conversations (tenant_id, waiting_since) WHERE waiting_since IS NOT NULL;
CREATE INDEX crm_conversations_contact_idx ON crm_conversations (contact_id);
CREATE INDEX crm_conversations_lead_idx ON crm_conversations (lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX crm_conversations_ai_idx ON crm_conversations (ai_due_at) WHERE ai_due_at IS NOT NULL;
CREATE INDEX crm_conversations_follow_idx ON crm_conversations (follow_up_at) WHERE follow_up_at IS NOT NULL;

CREATE TABLE crm_messages (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  seq              bigint GENERATED ALWAYS AS IDENTITY,
  tenant_id        text NOT NULL,
  channel_id       uuid NOT NULL REFERENCES crm_channels(id) ON DELETE CASCADE,
  conversation_id  uuid NOT NULL REFERENCES crm_conversations(id) ON DELETE CASCADE,
  kind             text NOT NULL DEFAULT 'direct' CHECK (kind IN ('direct', 'comment')),
  direction        text NOT NULL CHECK (direction IN ('in', 'out')),
  author_type      text NOT NULL CHECK (author_type IN ('client', 'employee', 'ai', 'app')), -- app: written outside the CRM
  author_id        text,
  body             text NOT NULL DEFAULT '',
  attachments      jsonb NOT NULL DEFAULT '[]'::jsonb, -- [{ type, name, mime, size, fileId, state }]
  external_id      text,
  reply_to         uuid REFERENCES crm_messages(id) ON DELETE SET NULL,
  private_reply_to uuid REFERENCES crm_messages(id) ON DELETE SET NULL, -- the one private answer to a comment
  status           text NOT NULL CHECK (status IN ('received', 'queued', 'sending', 'sent', 'read', 'error')),
  error            text,                          -- a code the site has words for
  error_detail     text,
  unclear          boolean NOT NULL DEFAULT false, -- error: it may have been delivered
  client_key       text,                          -- a double click sends once
  meta             jsonb NOT NULL DEFAULT '{}'::jsonb,
  files_due_at     timestamptz,                   -- attachments still to be fetched
  attempts         integer NOT NULL DEFAULT 0,
  next_at          timestamptz NOT NULL DEFAULT now(),
  sent_at          timestamptz,
  read_at          timestamptz,
  deleted_at       timestamptz,                   -- unsent by the client: text and files are gone
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX crm_messages_external_idx ON crm_messages (channel_id, external_id) WHERE external_id IS NOT NULL;
CREATE UNIQUE INDEX crm_messages_key_idx ON crm_messages (conversation_id, client_key) WHERE client_key IS NOT NULL;
CREATE UNIQUE INDEX crm_messages_private_idx ON crm_messages (private_reply_to) WHERE private_reply_to IS NOT NULL AND (status <> 'error' OR unclear);
CREATE INDEX crm_messages_talk_idx ON crm_messages (conversation_id, seq DESC);
CREATE INDEX crm_messages_queue_idx ON crm_messages (next_at) WHERE status IN ('queued', 'sending');
CREATE INDEX crm_messages_files_idx ON crm_messages (files_due_at) WHERE files_due_at IS NOT NULL;
CREATE INDEX crm_messages_text_idx ON crm_messages USING gin (body gin_trgm_ops);

-- What came from a channel, until it is worked through: stored first, so that
-- the channel gets its 200 at once and nothing is lost.
CREATE TABLE crm_channel_events (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id   text NOT NULL,
  channel_id  uuid REFERENCES crm_channels(id) ON DELETE CASCADE, -- null: Instagram names the account inside
  type        text NOT NULL,
  payload     jsonb NOT NULL,
  item        integer, -- only this event of the payload: the others have been worked through
  attempts    integer NOT NULL DEFAULT 0,
  next_at     timestamptz NOT NULL DEFAULT now(),
  error       text,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_channel_events_due_idx ON crm_channel_events (next_at, id);

-- ─── Quick answers ───────────────────────────────────────────────────────
CREATE TABLE crm_templates (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  text NOT NULL,
  name       text NOT NULL,
  body_ru    text NOT NULL DEFAULT '',
  body_uz    text NOT NULL DEFAULT '',
  sort       integer NOT NULL DEFAULT 0,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX crm_templates_tenant_idx ON crm_templates (tenant_id, sort);

-- The timeline shows a message, its text stays in one place
ALTER TABLE crm_activities ADD COLUMN message_id uuid REFERENCES crm_messages(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX crm_activities_message_idx ON crm_activities (message_id) WHERE message_id IS NOT NULL;
ALTER TABLE crm_files ADD COLUMN message_id uuid REFERENCES crm_messages(id) ON DELETE CASCADE;
CREATE INDEX crm_files_message_idx ON crm_files (message_id) WHERE message_id IS NOT NULL;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['crm_channels', 'crm_conversations', 'crm_messages', 'crm_templates'] LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()', t || '_updated_at', t);
    EXECUTE format('CREATE TRIGGER %I AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION notify_change()', t || '_notify', t);
  END LOOP;
END $$;
