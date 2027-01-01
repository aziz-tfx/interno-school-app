// The log of calls (crm_calls) — one for every telephony, docs/ТЗ_CRM.md,
// section 11. A provider (crm/pbx/) gives its calls in one shape:
//
//   { id, direction: 'in' | 'out', status: 'ringing' | 'talking' | 'answered' | 'unanswered',
//     phone, ext, startedAt, answeredAt, endedAt, waitSec, talkSec, recordingKey,
//     employeeId, number, lang, voicemail — the school's own telephony knows these too }
//
// and saveCall() puts each one in the log once, finds the client, the deal and
// the employee, and writes the line in the client's timeline — from there the
// rules about calls follow (crm/touch.js).
//
// A number nobody knows is kept only with the rule `calls` on. When it gets a
// contact, its calls move into that contact's timeline (adoptCalls).

import { normalizePhone } from '../lib/phone.js'
import { addActivity, createLead } from './service.js'
import { missedCall } from './touch.js'

export const LIVE = ['ringing', 'talking']
const isLive = (status) => LIVE.includes(status)

// SQL of the log and its reports: k — the call, l — its deal, c — its contact
export const JOINS = `LEFT JOIN crm_leads l ON l.id = k.lead_id AND l.deleted_at IS NULL LEFT JOIN crm_contacts c ON c.id = k.contact_id AND c.deleted_at IS NULL`
/** The first time after a missed call that somebody called back, or the client got through. */
export const BACK = (k) => `SELECT b.started_at, b.status, b.direction, b.employee_id FROM crm_calls b WHERE b.tenant_id = ${k}.tenant_id AND b.phone = ${k}.phone
  AND b.started_at > ${k}.started_at AND (b.direction = 'out' OR b.status = 'answered') ORDER BY b.started_at LIMIT 1`
export const MISSED = (k) => `${k}.direction = 'in' AND ${k}.status = 'unanswered'`

/** The client's number as the CRM keeps it; null — an internal call. */
export function clientPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '')
  return digits.length >= 9 ? normalizePhone(digits) : null
}

/** Extension → employee id («Добавочный OnlinePBX» on the employee's card). */
export async function extensions(db, tenantId) {
  const { rows } = await db.query(
    `SELECT id, data->>'pbxExt' AS ext FROM employees WHERE tenant_id = $1 AND coalesce(data->>'pbxExt', '') <> ''
      ORDER BY coalesce(status, 'active') = 'active'`, [tenantId]) // an extension passed on belongs to the one who works
  return Object.fromEntries(rows.map(e => [e.ext.trim(), e.id]))
}

/** Whose number it is: the contact, and their newest open deal, else the newest one. */
async function clientOf(db, tenantId, phone) {
  const { rows: [r] } = await db.query(
    `SELECT c.id AS contact_id, l.id AS lead_id FROM crm_contacts c
       LEFT JOIN LATERAL (SELECT l.id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
                           WHERE l.contact_id = c.id AND l.deleted_at IS NULL ORDER BY (s.kind = 'open') DESC, l.created_at DESC LIMIT 1) l ON true
      WHERE c.tenant_id = $1 AND c.deleted_at IS NULL AND c.phones @> ARRAY[$2] ORDER BY c.created_at LIMIT 1`, [tenantId, phone])
  return { contactId: r?.contact_id || null, leadId: r?.lead_id || null }
}

const lineOf = (k) => ({
  type: 'call', direction: k.direction, channel: k.provider, authorId: k.employee_id,
  body: k.status === 'answered' ? null : k.voicemail ? 'Пропущенный, оставили сообщение' : k.direction === 'in' ? 'Пропущенный' : 'Не дозвонились',
  meta: { duration: k.talk_sec, waitTime: k.wait_sec, ext: k.ext, answered: k.status === 'answered', uuid: k.recording_key, phone: k.phone, ...(k.voicemail && { voicemail: true }), ...(k.outcome && { outcome: k.outcome }) },
  createdAt: k.started_at, amoKey: k.provider === 'amocrm' ? k.external_id : `${k.provider === 'onlinepbx' ? 'onpbx' : k.provider}:${k.external_id}`,
})

/**
 * Puts one call in the log, inside the caller's transaction. Coming again
 * with the same id it only moves forward: ringing → talking → over.
 * @returns {{ call, stored, leadCreated }} stored — it is over and was not before
 */
export async function saveCall(db, tenantId, provider, call, { byExt, rules, autoLeads = false }) {
  const none = { call: null, stored: false, leadCreated: false }
  const phone = clientPhone(call.phone)
  if (!phone) return none
  const live = isLive(call.status)
  let client = await clientOf(db, tenantId, phone)
  const makeLead = !client.contactId && autoLeads && call.direction === 'in' && !live
  if (!client.contactId && !makeLead && !rules.calls.enabled) return none

  const employeeId = call.employeeId || byExt[call.ext] || null
  // the client asked to erase everything about them, this call included
  const { rows: [erased] } = await db.query(`SELECT 1 FROM erased_refs WHERE tenant_id = $1 AND kind = 'call' AND ref = $2`, [tenantId, call.id])
  if (erased) {
    // asked while they talked: the recording has appeared only now
    if (provider === 'own' && call.recordingKey) await db.query(`INSERT INTO outbox_events (tenant_id, topic, entity_id) VALUES ($1, 'pbx.erase', $2)`, [tenantId, call.id])
    return none
  }
  const { rows: [fresh] } = await db.query(
    `INSERT INTO crm_calls (tenant_id, provider, external_id, direction, status, phone, ext, employee_id, contact_id, lead_id,
                            started_at, answered_at, ended_at, wait_sec, talk_sec, recording_key, number, lang, voicemail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19) ON CONFLICT (tenant_id, provider, external_id) DO NOTHING RETURNING *`,
    [tenantId, provider, call.id, call.direction, call.status, phone, call.ext || null, employeeId, client.contactId, client.leadId,
     call.startedAt, call.answeredAt || null, call.endedAt || null, call.waitSec || 0, call.talkSec || 0, call.recordingKey || null, call.number || null, call.lang || null, call.voicemail === true])
  let row = fresh
  if (!row) {
    const { rows: [known] } = await db.query(
      'SELECT * FROM crm_calls WHERE tenant_id = $1 AND provider = $2 AND external_id = $3 FOR UPDATE', [tenantId, provider, call.id])
    if (!known || !isLive(known.status) || (known.status === 'talking' && call.status === 'ringing')) return { ...none, call: known }
    // as it is now: a deal may have been made while they talked
    if (!client.contactId) client = { contactId: known.contact_id, leadId: known.lead_id }
    row = (await db.query(
      `UPDATE crm_calls SET status = $2, ext = coalesce($3, ext), employee_id = coalesce($4, employee_id), contact_id = $5, lead_id = $6,
              answered_at = coalesce($7, answered_at), ended_at = $8, wait_sec = $9, talk_sec = $10, recording_key = $11, lang = coalesce($12, lang), voicemail = $13, number = coalesce($14, number)${live ? '' : ', started_at = $15'}
        WHERE id = $1 RETURNING *`,
      [known.id, call.status, call.ext || null, employeeId, client.contactId, client.leadId, call.answeredAt || null, call.endedAt || null,
       call.waitSec || 0, call.talkSec || 0, call.recordingKey || null, call.lang || null, call.voicemail === true, call.number || null, ...(live ? [] : [call.startedAt])])).rows[0]
  }
  if (live) return { call: row, stored: false, leadCreated: false }
  // amoCRM's note about the same call came first: the telephony knows better
  await db.query(
    `DELETE FROM crm_calls WHERE id = (SELECT k.id FROM crm_calls k WHERE k.tenant_id = $1 AND k.provider = 'amocrm' AND k.phone = $2 AND k.direction = $3
        AND abs(k.talk_sec - $4) <= 5 AND k.started_at BETWEEN $5::timestamptz - interval '5 minutes' AND $5::timestamptz + interval '90 minutes'
      ORDER BY abs(extract(epoch FROM k.started_at - $5::timestamptz)) LIMIT 1)`, [tenantId, phone, row.direction, row.talk_sec, row.started_at])

  if (!row.contact_id && makeLead) {
    const lead = await createLead(db, tenantId, {
      source: 'call', title: `Звонок +${phone}`, contact: { name: '', phone },
      // a missed call belongs to nobody yet: with the distribution on it goes to whoever is on the line
      responsibleId: (row.status === 'answered' || !rules.distribution.enabled) && row.employee_id || null, createdAt: row.started_at,
    })
    row = (await db.query('UPDATE crm_calls SET contact_id = $2, lead_id = $3 WHERE id = $1 RETURNING *', [row.id, lead.contact_id, lead.id])).rows[0]
  }
  if (row.contact_id) {
    const a = await addActivity(db, tenantId, { ...lineOf(row), leadId: row.lead_id, contactId: row.contact_id })
    await db.query('UPDATE crm_calls SET activity_id = $2 WHERE id = $1', [row.id, a.id])
  } else {
    await missedCall(db, tenantId, { ...lineOf(row), contact_id: null, lead_id: null, created_at: row.started_at }, rules)
  }
  return { call: row, stored: true, leadCreated: makeLead }
}

/**
 * Calls of numbers that now belong to somebody go into that person's
 * timeline. Nothing follows from them any more: no tasks, no first answers.
 * Calls that already stand in a timeline or a deal stay there.
 * `phones` — only these numbers (a contact was just made); without — all.
 */
export async function adoptCalls(db, tenantId, phones = null) {
  const { rows } = await db.query(
    `SELECT k.*, c.id AS owner FROM crm_calls k
       CROSS JOIN LATERAL (SELECT c.id FROM crm_contacts c WHERE c.tenant_id = k.tenant_id AND c.deleted_at IS NULL AND c.phones @> ARRAY[k.phone] ORDER BY c.created_at LIMIT 1) c
      WHERE k.tenant_id = $1 AND k.contact_id IS NULL AND k.lead_id IS NULL AND k.activity_id IS NULL AND k.phone <> '' AND ($2::text[] IS NULL OR k.phone = ANY($2)) AND NOT k.status = ANY($3)
      ORDER BY k.started_at DESC LIMIT 500 FOR UPDATE OF k SKIP LOCKED`, [tenantId, phones, LIVE])
  for (const k of rows) {
    const line = lineOf(k)
    const { rows: [a] } = await db.query(
      `INSERT INTO crm_activities (tenant_id, contact_id, type, direction, channel, author_id, body, meta, amo_key, created_at)
       VALUES ($1, $2, 'call', $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (tenant_id, amo_key) DO UPDATE SET meta = EXCLUDED.meta RETURNING id`,
      [tenantId, k.owner, line.direction, line.channel, line.authorId, line.body, line.meta, line.amoKey, line.createdAt])
    await db.query('UPDATE crm_calls SET contact_id = $2, activity_id = $3 WHERE id = $1', [k.id, k.owner, a.id])
  }
  if (rows.length) { // «перезвонить» set for the bare number is now about the person
    await db.query(
      `UPDATE crm_tasks t SET contact_id = x.owner FROM unnest($2::text[], $3::uuid[]) AS x(phone, owner)
        WHERE t.tenant_id = $1 AND t.contact_id IS NULL AND t.done_at IS NULL AND starts_with(t.system_key, 'missed:' || x.phone || ':')`,
      [tenantId, rows.map(k => k.phone), rows.map(k => k.owner)])
  }
  return rows.length
}

/** The calls a new contact brought along belong to the deal it was made with. */
export async function callsToLead(db, contactId, leadId) {
  await db.query(`UPDATE crm_activities SET lead_id = $2 WHERE contact_id = $1 AND lead_id IS NULL AND type = 'call'`, [contactId, leadId])
  await db.query('UPDATE crm_calls SET lead_id = $2 WHERE contact_id = $1 AND lead_id IS NULL', [contactId, leadId])
  await db.query(`UPDATE crm_tasks SET lead_id = $2 WHERE contact_id = $1 AND lead_id IS NULL AND done_at IS NULL AND starts_with(system_key, 'missed:')`, [contactId, leadId])
}

/** A call amoCRM kept as a note (crm/amoImport.js); the same call may be known from the telephony itself. */
export async function logAmoCall(db, tenantId, { key, direction, phone, talkSec, link, employeeId, contactId, leadId, at, activityId }) {
  const talk = Math.min(Math.max(Math.round(Number(talkSec) || 0), 0), 86400)
  await db.query(
    `INSERT INTO crm_calls (tenant_id, provider, external_id, direction, status, phone, employee_id, contact_id, lead_id, started_at, answered_at, ended_at, talk_sec, recording_key, activity_id)
     SELECT $1, 'amocrm', $2, $3, $4, x.phone, $6, $7, $8, $9, $10, $11, $12, $13, $14
       FROM (SELECT coalesce($5::text, (SELECT phones[1] FROM crm_contacts WHERE id = $7), '') AS phone) x
      WHERE NOT EXISTS (SELECT 1 FROM crm_calls k WHERE k.tenant_id = $1 AND k.provider <> 'amocrm' AND k.phone = x.phone AND k.direction = $3
                           AND abs(k.talk_sec - $12) <= 5 AND k.started_at BETWEEN $9::timestamptz - interval '90 minutes' AND $9::timestamptz + interval '5 minutes')
     ON CONFLICT (tenant_id, provider, external_id) DO UPDATE SET recording_key = EXCLUDED.recording_key, employee_id = EXCLUDED.employee_id, talk_sec = EXCLUDED.talk_sec, status = EXCLUDED.status`,
    [tenantId, key, direction, talk > 0 ? 'answered' : 'unanswered', clientPhone(phone), employeeId, contactId, leadId, at, talk > 0 ? at : null,
     new Date(at.getTime() + talk * 1000), talk, link || null, activityId])
}
