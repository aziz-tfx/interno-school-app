-- Бот техподдержки в Telegram (src/support/, src/routes/support.js) and
-- one-time links that connect a student's Telegram to the school's main bot.

-- The school's support bot. It is a separate bot from the one in
-- tenant_integrations.telegram. The token never leaves the server.
CREATE TABLE support_bots (
  tenant_id        text PRIMARY KEY,
  bot_token        text UNIQUE,          -- null: disconnected, history kept
  bot_username     text,
  staff_chat_id    bigint,               -- supergroup with topics where staff answer
  staff_chat_title text,
  connect_code     text NOT NULL,        -- proves an admin of the school is connecting that group
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- Student groups the bot was added to.
CREATE TABLE support_groups (
  tenant_id  text   NOT NULL,
  chat_id    bigint NOT NULL,
  title      text,
  added_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, chat_id)
);

-- A person who writes to the bot, and their topic in the staff group.
CREATE TABLE support_clients (
  id              bigserial PRIMARY KEY,
  tenant_id       text   NOT NULL,
  tg_user_id      bigint NOT NULL,
  name            text   NOT NULL DEFAULT '',
  username        text,
  lang            text,                  -- 'ru' | 'uz', null until chosen
  phone           text,                  -- shared through Telegram's own button, so it is really theirs
  student_id      text,                  -- students.id; null = «не привязан»
  topic_id        bigint,
  next_category   text,                  -- chosen in the menu, used by the next message
  source_chat_id  bigint,                -- student group they came from
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, tg_user_id),
  UNIQUE (tenant_id, topic_id)
);

CREATE TABLE support_tickets (
  id                bigserial PRIMARY KEY,
  tenant_id         text   NOT NULL,
  client_id         bigint NOT NULL REFERENCES support_clients(id) ON DELETE CASCADE,
  category          text,
  status            text   NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_progress', 'closed')),
  assignee_tg_id    bigint,
  assignee_name     text,
  header_message_id bigint,              -- card with the buttons in the staff topic
  created_at        timestamptz NOT NULL DEFAULT now(),
  first_reply_at    timestamptz,
  closed_at         timestamptz,
  closed_by         text
);
CREATE UNIQUE INDEX support_tickets_one_open_idx ON support_tickets (client_id) WHERE status <> 'closed';
CREATE INDEX support_tickets_tenant_idx ON support_tickets (tenant_id, status, created_at);

-- History, and which message in one chat is the copy of which in the other.
CREATE TABLE support_messages (
  id                bigserial PRIMARY KEY,
  tenant_id         text   NOT NULL,
  client_id         bigint NOT NULL REFERENCES support_clients(id) ON DELETE CASCADE,
  ticket_id         bigint REFERENCES support_tickets(id) ON DELETE CASCADE,
  direction         text   NOT NULL CHECK (direction IN ('in', 'out', 'note')),
  author            text,
  kind              text   NOT NULL,     -- text, photo, voice, …
  body              text,
  client_message_id bigint,
  staff_message_id  bigint,
  created_at        timestamptz NOT NULL DEFAULT now()
);
-- (a private chat's and a group's message ids are unique within that chat)
CREATE UNIQUE INDEX support_messages_client_msg_idx ON support_messages (client_id, client_message_id)
  WHERE client_message_id IS NOT NULL;
CREATE UNIQUE INDEX support_messages_staff_msg_idx ON support_messages (tenant_id, staff_message_id)
  WHERE staff_message_id IS NOT NULL;
CREATE INDEX support_messages_ticket_idx ON support_messages (ticket_id, id);

-- Inbox: an update is stored before Telegram gets its 200, so a restart in
-- the middle loses nothing and a redelivered update is handled once.
CREATE TABLE support_updates (
  tenant_id   text   NOT NULL,
  update_id   bigint NOT NULL,
  data        jsonb  NOT NULL,
  received_at timestamptz NOT NULL DEFAULT now(),
  done_at     timestamptz,
  PRIMARY KEY (tenant_id, update_id)
);
CREATE INDEX support_updates_pending_idx ON support_updates (received_at) WHERE done_at IS NULL;

-- t.me/<main bot>?start=ln_<code>: single use, short-lived. The former
-- st_<studentId> link let anyone who knew a student's id (every classmate
-- sees them in the leaderboard) attach their own Telegram and sign in as them.
CREATE TABLE telegram_link_codes (
  code_hash   text PRIMARY KEY,
  tenant_id   text NOT NULL,
  student_id  text NOT NULL,
  expires_at  timestamptz NOT NULL
);
