-- «Звонки» (docs/ТЗ_CRM.md, section 11; stage 6, step А): one log of calls,
-- whatever telephony they came from. The timeline keeps its line about a call
-- (crm_activities), the call itself lives here; calls with nobody we know have
-- no line in any timeline, only a row here.

CREATE TABLE crm_calls (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     text NOT NULL,
  provider      text NOT NULL,                  -- onlinepbx | amocrm (calls that came with the amo import)
  external_id   text NOT NULL,                  -- the call's own id there
  direction     text NOT NULL CHECK (direction IN ('in', 'out')),
  status        text NOT NULL CHECK (status IN ('ringing', 'talking', 'answered', 'unanswered')),
  phone         text NOT NULL DEFAULT '',       -- the client's, 998…; '' — not known
  ext           text,                           -- the employee's extension
  employee_id   text,
  contact_id    uuid REFERENCES crm_contacts(id) ON DELETE SET NULL,
  lead_id       uuid REFERENCES crm_leads(id) ON DELETE SET NULL,
  started_at    timestamptz NOT NULL,
  answered_at   timestamptz,
  ended_at      timestamptz,
  wait_sec      integer NOT NULL DEFAULT 0,
  talk_sec      integer NOT NULL DEFAULT 0,
  recording_key text,                           -- what the provider finds the recording by
  activity_id   uuid REFERENCES crm_activities(id) ON DELETE SET NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, external_id)
);

-- What is already in the timelines. Calls of OnlinePBX first; amoCRM had its
-- own notes about the same calls, and a call must not be counted twice.
INSERT INTO crm_calls (tenant_id, provider, external_id, direction, status, phone, ext, employee_id, contact_id, lead_id,
                       started_at, answered_at, ended_at, wait_sec, talk_sec, recording_key, activity_id)
SELECT a.tenant_id, 'onlinepbx', substr(a.amo_key, 7), coalesce(a.direction, 'in'),
       CASE WHEN a.meta->>'answered' = 'true' THEN 'answered' ELSE 'unanswered' END,
       coalesce(a.meta->>'phone', ''), a.meta->>'ext', a.author_id, a.contact_id, a.lead_id, a.created_at,
       CASE WHEN a.meta->>'answered' = 'true' THEN a.created_at + x.wait * interval '1 second' END,
       a.created_at + (x.wait + x.talk) * interval '1 second', x.wait, x.talk,
       CASE WHEN x.talk > 0 THEN a.meta->>'uuid' END, a.id
  FROM crm_activities a
  CROSS JOIN LATERAL (SELECT least(greatest(coalesce(safe_numeric(a.meta->>'waitTime'), 0), 0), 86400)::int AS wait,
                             least(greatest(coalesce(safe_numeric(a.meta->>'duration'), 0), 0), 86400)::int AS talk) x
 WHERE a.type = 'call' AND a.amo_key LIKE 'onpbx:%';

CREATE INDEX crm_calls_phone_idx ON crm_calls (tenant_id, phone, started_at);

INSERT INTO crm_calls (tenant_id, provider, external_id, direction, status, phone, employee_id, contact_id, lead_id,
                       started_at, answered_at, ended_at, talk_sec, recording_key, activity_id)
SELECT a.tenant_id, 'amocrm', coalesce(a.amo_key, a.id::text), coalesce(a.direction, 'in'),
       CASE WHEN x.talk > 0 THEN 'answered' ELSE 'unanswered' END, x.phone, a.author_id, a.contact_id, a.lead_id,
       a.created_at, CASE WHEN x.talk > 0 THEN a.created_at END, a.created_at + x.talk * interval '1 second',
       x.talk, nullif(a.meta->>'link', ''), a.id
  FROM crm_activities a
  LEFT JOIN crm_contacts c ON c.id = a.contact_id
  CROSS JOIN LATERAL (SELECT regexp_replace(coalesce(nullif(a.meta->>'phone', ''), ''), '\D', '', 'g') AS d) p
  CROSS JOIN LATERAL (SELECT least(greatest(coalesce(safe_numeric(a.meta->>'duration'), 0), 0), 86400)::int AS talk,
         CASE WHEN length(p.d) = 9 THEN '998' || p.d WHEN length(p.d) > 9 THEN p.d ELSE coalesce(c.phones[1], '') END AS phone) x
 WHERE a.type = 'call' AND (a.amo_key IS NULL OR a.amo_key NOT LIKE 'onpbx:%')
   AND NOT EXISTS (SELECT 1 FROM crm_calls k WHERE k.tenant_id = a.tenant_id AND k.provider = 'onlinepbx' AND k.phone = x.phone
                      AND k.direction = coalesce(a.direction, 'in') AND abs(k.talk_sec - x.talk) <= 5
                      AND k.started_at BETWEEN a.created_at - interval '90 minutes' AND a.created_at + interval '5 minutes');

CREATE UNIQUE INDEX crm_calls_activity_idx ON crm_calls (activity_id) WHERE activity_id IS NOT NULL;
CREATE INDEX crm_calls_list_idx ON crm_calls (tenant_id, started_at DESC);
CREATE INDEX crm_calls_contact_idx ON crm_calls (contact_id) WHERE contact_id IS NOT NULL;
CREATE INDEX crm_calls_lead_idx ON crm_calls (lead_id) WHERE lead_id IS NOT NULL;
CREATE INDEX crm_calls_nobody_idx ON crm_calls (tenant_id, phone) WHERE contact_id IS NULL;

CREATE TRIGGER crm_calls_updated_at BEFORE UPDATE ON crm_calls FOR EACH ROW EXECUTE FUNCTION set_updated_at();
CREATE TRIGGER crm_calls_notify AFTER INSERT OR UPDATE OR DELETE ON crm_calls FOR EACH ROW EXECUTE FUNCTION notify_change();
