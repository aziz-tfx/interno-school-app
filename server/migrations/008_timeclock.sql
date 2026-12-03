-- Учёт рабочего времени сотрудников по терминалам Hikvision (Face ID).
-- See src/routes/timeclock.js.

-- A terminal. It posts every recognised face to /api/timeclock/hik/<push_token>
-- (the token says which school and which terminal it is). address/username/
-- password are optional: with them the server can also reach the terminal
-- (add people and faces, fetch missed events) — that needs a port forwarded
-- on the office router. The password never leaves the server.
CREATE TABLE timeclock_devices (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     text NOT NULL,
  name          text NOT NULL,
  branch        text,
  push_token    text NOT NULL UNIQUE,
  address       text,
  username      text,
  password      text,
  model         text,
  serial        text,
  last_seen_at  timestamptz,      -- any request from the terminal, heartbeats too
  last_event_at timestamptz,      -- last recognised person
  pulled_until  timestamptz,      -- events fetched from the terminal up to here
  last_error    text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX timeclock_devices_tenant_idx ON timeclock_devices (tenant_id);

-- An employee taking part in time tracking: their number on the terminal
-- (employeeNo there), work schedule and how they are paid.
--   schedule: { days: { "1": { "start": "09:00", "end": "18:00" }, … "7": … }, graceMin: 5 }
--             (1 = Monday … 7 = Sunday; a missing day is a day off)
--   pay:      { type: 'monthly' | 'daily' | 'hourly', rate: <сум>,
--               penalty: { type: 'none' | 'per_minute' | 'per_case', amount: <сум> } }
CREATE TABLE timeclock_staff (
  tenant_id    text    NOT NULL,
  employee_id  text    NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  employee_no  integer NOT NULL,
  tracked      boolean NOT NULL DEFAULT true,
  schedule     jsonb   NOT NULL DEFAULT '{}'::jsonb,
  pay          jsonb   NOT NULL DEFAULT '{}'::jsonb,
  has_photo    boolean NOT NULL DEFAULT false,
  -- per terminal: { "<deviceId>": { "at": …, "ok": true, "face": true, "error": "…" } }
  enrolled     jsonb   NOT NULL DEFAULT '{}'::jsonb,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, employee_id),
  UNIQUE (tenant_id, employee_no)
);

-- One recognition on a terminal (or a mark added by hand). The first one of
-- the day is the arrival, the last one the leaving. employee_id is null for
-- a number the terminal knows but the system doesn't (added on the terminal
-- by hand) — kept so the admin can see and fix it.
CREATE TABLE timeclock_events (
  id           bigserial PRIMARY KEY,
  tenant_id    text NOT NULL,
  employee_id  text REFERENCES employees(id) ON DELETE CASCADE,
  employee_no  text NOT NULL DEFAULT '',
  person_name  text,
  device_id    uuid REFERENCES timeclock_devices(id) ON DELETE SET NULL,
  at           timestamptz NOT NULL,
  source       text NOT NULL DEFAULT 'device',   -- 'device' | 'manual'
  verify_mode  text,
  note         text,
  created_by   text,
  deleted_at   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- The same person on the same terminal in the same second is one event:
-- the push and the catch-up fetch both deliver it.
CREATE UNIQUE INDEX timeclock_events_dedupe_idx ON timeclock_events (device_id, employee_no, at)
  WHERE device_id IS NOT NULL;
CREATE INDEX timeclock_events_tenant_at_idx ON timeclock_events (tenant_id, at);
CREATE INDEX timeclock_events_employee_idx ON timeclock_events (tenant_id, employee_id, at);

-- A day that isn't an ordinary work day for one employee:
--   vacation / sick — paid, unpaid — за свой счёт, off — not a work day at all
CREATE TABLE timeclock_marks (
  tenant_id    text NOT NULL,
  employee_id  text NOT NULL REFERENCES employees(id) ON DELETE CASCADE,
  date         date NOT NULL,
  kind         text NOT NULL CHECK (kind IN ('vacation', 'sick', 'unpaid', 'off')),
  note         text,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, employee_id, date)
);
