// Erasing a person's data on their request (docs/legal/privacy-policy.ru.md,
// section 10). Deleting a card in the CRM only hides it (deleted_at); this
// removes it from the database with everything that hangs on it.
//
//   find      cards that may be the person's: contacts and deals (hidden ones
//             too), students, LMS accounts left without a student, requests
//   collect   the chosen cards → what goes, what stays, what is in the way
//   erase     the same, done; cannot be undone
//
// A phone is often shared by a family, so nothing is taken "by phone" on its
// own: somebody picks the cards, the rest with the same phone are listed.
//
// Payments stay: they are the school's accounts, with the contract in them.
// Copies outside this server (amoCRM, telephony, Telegram) are listed for
// deleting by hand. amoCRM ids and document ids are remembered in
// erased_refs so that an import does not bring the person back.

import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { audit } from '../lib/audit.js'
import { badRequest, HttpError } from '../lib/errors.js'
import { isUuid } from './leadQuery.js'

export const KINDS = ['contact', 'deal', 'student', 'account', 'request']
const PER_KIND = 30
const GONE = 'Данные удалены по запросу клиента'

/** Ids erased earlier, of one school or (documents are imported for all) of every school. */
export async function erasedRefs(db, kind, tenantId = null) {
  const { rows } = await db.query(
    'SELECT ref FROM erased_refs WHERE kind = $1 AND ($2::text IS NULL OR tenant_id = $2)', [kind, tenantId])
  return new Set(rows.map(r => r.ref))
}

const DIGITS = (sql) => `regexp_replace(coalesce(${sql}, ''), '\\D', '', 'g')`
const tail = (phone) => String(phone || '').replace(/\D/g, '').slice(-9)
const tails = (phones) => [...new Set(phones.map(tail).filter(t => t.length === 9))]

// Every kind of card as { id, name, phones, note, hidden, at }
const CARDS = {
  contact: `SELECT c.id::text AS id, c.name, c.phones, coalesce(c.instagram, c.telegram_username) AS note,
                   c.deleted_at IS NOT NULL AS hidden, c.created_at AS at, c.tenant_id FROM crm_contacts c`,
  // only deals without a contact: the others go with theirs
  deal: `SELECT l.id::text AS id, l.title AS name, '{}'::text[] AS phones, NULL AS note,
                l.deleted_at IS NOT NULL AS hidden, l.created_at AS at, l.tenant_id FROM crm_leads l WHERE l.contact_id IS NULL`,
  student: `SELECT s.id, s.data->>'name' AS name, ARRAY[s.phone_digits] AS phones,
                   nullif(concat_ws(', ', nullif(s.data->>'course', ''), nullif(s.data->>'group', '')), '') AS note,
                   false AS hidden, s.created_at AS at, s.tenant_id FROM students s`,
  account: `SELECT e.id, e.data->>'name' AS name, ARRAY[${DIGITS(`coalesce(nullif(e.data->>'phone', ''), e.login)`)}] AS phones, NULL AS note,
                   coalesce(e.data->>'deleted', '') = 'true' AS hidden, e.created_at AS at, e.tenant_id FROM employees e
             WHERE e.role = 'student' AND NOT EXISTS (SELECT 1 FROM students s WHERE s.id = e.data->>'studentId' AND s.tenant_id = e.tenant_id)`,
  request: `SELECT r.id, r.data->>'name' AS name, ARRAY[${DIGITS(`r.data->>'phone'`)}] AS phones,
                   r.data->>'courseName' AS note, false AS hidden, r.created_at AS at, r.tenant_id FROM leads r`,
}
const mapCard = (kind, r) => ({ kind, id: r.id, name: r.name || '', phones: r.phones.filter(Boolean), note: r.note || null, hidden: r.hidden, createdAt: r.at })

async function cards(db, tenantId, kind, condition, params, limit = PER_KIND) {
  const { rows } = await db.query(
    `SELECT * FROM (${CARDS[kind]}) x WHERE x.tenant_id = $1 AND ${condition} ORDER BY at DESC LIMIT ${limit}`, [tenantId, ...params])
  return rows.map(r => mapCard(kind, r))
}

/**
 * SQL: the text holds one of the phones. `$like` and `$exact` are parameters
 * made by phonePatterns(). LIKE alone would also find 77 123 45 67 inside
 * the timestamp 1771234567.
 */
const hasPhone = (sql, like, exact) => `(cardinality(${like}::text[]) > 0 AND ${sql} LIKE ANY(${like}::text[]) AND ${sql} ~ ${exact}::text)`
const phonePatterns = (phones) => [phones.map(p => `%${p}%`), `(^|[^0-9])(998)?(${phones.join('|') || '-'})([^0-9]|$)`]

/** Cards by a phone (part of it) or a name. */
export async function findPeople(db, tenantId, q) {
  const text = String(q || '').trim().replace(/^@/, '')
  const digits = text.replace(/\D/g, '')
  const byPhone = digits.length >= 5 && !/\p{L}/u.test(text)
  if (!byPhone && text.length < 3) throw badRequest('Введите не меньше трёх букв имени или пяти цифр телефона')
  // 90 123 45 67 and +998 90 123 45 67 are the same number
  const like = `%${byPhone ? digits.slice(-9) : text.replace(/[\\%_]/g, '\\$&')}%`
  const where = byPhone
    ? 'EXISTS (SELECT 1 FROM unnest(x.phones) ph WHERE ph LIKE $2)'
    : '(x.name ILIKE $2 OR x.note ILIKE $2)'
  const found = []
  for (const kind of KINDS) {
    found.push(...await cards(db, tenantId, kind, kind === 'deal' && byPhone ? `${DIGITS('x.name')} LIKE $2` : where, [like]))
  }
  return found
}

function cleanSelection(input) {
  const picked = Object.fromEntries(KINDS.map(k => [k, []]))
  for (const item of Array.isArray(input) ? input : []) {
    if (!KINDS.includes(item?.kind) || !item.id) throw badRequest('Неизвестная карточка')
    const id = String(item.id)
    if ((item.kind === 'contact' || item.kind === 'deal') && !isUuid(id)) throw badRequest('Неверный id карточки')
    picked[item.kind].push(id)
  }
  if (!KINDS.some(k => picked[k].length)) throw badRequest('Выберите карточки человека')
  return picked
}

/** The ids behind the chosen cards. With `lock`, nobody changes them until the transaction ends. */
async function resolve(db, tenantId, picked, lock) {
  const ids = async (sql, params) => (await db.query(sql, [tenantId, ...params])).rows
  const FOR = lock ? 'FOR UPDATE' : ''
  const chosen = {}
  for (const kind of KINDS) {
    const list = [...new Set(picked[kind])]
    chosen[kind] = list.length ? await cards(db, tenantId, kind, 'x.id = ANY($2::text[])', [list], list.length) : []
    if (chosen[kind].length !== list.length) throw new HttpError(409, 'Часть карточек уже удалена. Найдите человека заново')
  }
  const contacts = await ids(`SELECT id, phones, student_id, amo_id FROM crm_contacts WHERE tenant_id = $1 AND (id = ANY($2::uuid[]) OR merged_into = ANY($2::uuid[])) ${FOR}`, [picked.contact])
  const contactIds = contacts.map(c => c.id)
  const accountsPicked = await ids(`SELECT id, data->>'studentId' AS student_id FROM employees WHERE tenant_id = $1 AND id = ANY($2::text[]) ${FOR}`, [picked.account])
  const students = await ids(`SELECT id, phone_digits FROM students WHERE tenant_id = $1 AND id = ANY($2::text[]) ${FOR}`, [picked.student])
  // a student deleted earlier left an account, lessons and messages under the old id
  const studentIds = [...new Set([...students.map(s => s.id), ...accountsPicked.map(a => a.student_id).filter(Boolean)])]
  const leads = await ids(
    `SELECT id, title, student_id, coalesce(amo_id::text, custom->>'amoCopyId') AS amo_id, sale_state FROM crm_leads
      WHERE tenant_id = $1 AND (contact_id = ANY($2::uuid[]) OR student_id = ANY($3::text[]) OR id = ANY($4::uuid[])) ${FOR}`,
    [contactIds, studentIds, picked.deal])
  const phones = tails([...contacts.flatMap(c => c.phones), ...students.map(s => s.phone_digits),
    ...[...chosen.request, ...chosen.account].flatMap(r => r.phones)])
  // accounts made before studentId was kept there are known by the phone
  const accounts = await ids(
    `SELECT id FROM employees WHERE tenant_id = $1 AND role = 'student'
        AND (id = ANY($2::text[]) OR data->>'studentId' = ANY($3::text[])
             OR (coalesce(data->>'studentId', '') = '' AND cardinality($3::text[]) > 0 AND right(login_tail, 9) = ANY($4::text[]))) ${FOR}`,
    [picked.account, studentIds, tails(students.map(s => s.phone_digits))])

  const amoContacts = contacts.map(c => c.amo_id).filter(Boolean).map(String)
  const patterns = phonePatterns(phones)
  const mirrored = await ids(
    `SELECT id FROM amo_mirror WHERE tenant_id = $1 AND kind = 'lead' AND ${hasPhone("data->>'name'", '$2', '$3')}`, patterns)
  const amoLeads = [...new Set([...leads.map(l => l.amo_id).filter(Boolean).map(String), ...mirrored.map(r => r.id)])]
  return {
    chosen, contacts, contactIds, students, studentIds, leads, leadIds: leads.map(l => l.id), phones, patterns,
    accountIds: accounts.map(a => a.id), requestIds: chosen.request.map(r => r.id), amoContacts, amoLeads,
  }
}

// What is removed, table by table: [what it is called in the result, table,
// condition, its parameter]. $1 is the school. Children before parents, so
// that the counts are true.
function parts(p) {
  const crm = '(lead_id = ANY($2::uuid[]) OR contact_id = ANY($3::uuid[]))'
  const both = [p.leadIds, p.contactIds]
  const byLead = ['lead_id = ANY($2::uuid[])', [p.leadIds]]
  const byStudent = ["data->>'studentId' = ANY($2::text[])", [p.studentIds]]
  return [
    // a call that never got a contact holds nothing but the number
    ['calls', 'crm_calls', `(${crm} OR (contact_id IS NULL AND right(phone, 9) = ANY($4::text[])))`, [...both, p.phones]],
    ['lines', 'crm_activities', `type = 'call' AND ${crm}`, both],
    ['history', 'crm_activities', crm, both],
    ['tasks', 'crm_tasks', `(${crm} OR (contact_id IS NULL AND starts_with(system_key, 'missed:') AND right(split_part(system_key, ':', 2), 9) = ANY($4::text[])))`, [...both, p.phones]],
    ['files', 'crm_files', `(${crm} OR message_id IN (SELECT m.id FROM crm_messages m JOIN crm_conversations v ON v.id = m.conversation_id WHERE v.contact_id = ANY($3::uuid[])))`, both],
    ['service', 'crm_channel_events', `EXISTS (SELECT 1 FROM crm_conversations v WHERE v.contact_id = ANY($2::uuid[]) AND v.tenant_id = $1 AND payload::text LIKE '%' || v.external_id || '%')`, [p.contactIds]],
    ['chats', 'crm_conversations', 'contact_id = ANY($2::uuid[])', [p.contactIds]], // with their messages
    ['lessons', 'crm_lesson_bookings', ...byLead],
    ['service', 'crm_notices', ...byLead],
    ['service', 'crm_stage_moves', ...byLead],
    ['service', 'crm_lead_transfers', ...byLead],
    ['service', 'crm_transfer_items', `(${crm} OR student_id = ANY($4::text[]) OR amo_lead::text = ANY($5::text[]) OR amo_contact::text = ANY($6::text[]))`,
      [...both, p.studentIds, p.amoLeads, p.amoContacts]],
    ['plans', 'payment_plans', 'student_id = ANY($2::text[])', [p.studentIds]],
    ['deals', 'crm_leads', 'id = ANY($2::uuid[])', [p.leadIds]],
    ['contacts', 'crm_contacts', 'id = ANY($2::uuid[])', [p.contactIds]],
    ['learning', 'lms_submissions', ...byStudent],
    ['learning', 'lms_progress', ...byStudent],
    ['learning', 'lms_video_progress', ...byStudent],
    ['learning', 'student_game_data', 'id = ANY($2::text[])', [p.studentIds]],
    ['messages', 'messages', ...byStudent],
    ['service', 'outbox_events', 'entity_id = ANY($2::text[])', [[...p.studentIds, ...p.leadIds, ...p.contactIds]]],
    ['accounts', 'employees', 'id = ANY($2::text[])', [p.accountIds]],
    ['students', 'students', 'id = ANY($2::text[])', [p.students.map(s => s.id)]],
    ['requests', 'leads', 'id = ANY($2::text[])', [p.requestIds]],
    ['conversations', 'ai_agent_conversations',
      `(data->>'leadId' = ANY($2::text[]) OR data->>'contactId' = ANY($3::text[]) OR ${hasPhone('data::text', '$4', '$5')})`,
      [p.amoLeads, p.amoContacts, ...p.patterns]],
    ['amoCopy', 'amo_mirror',
      `((CASE WHEN kind = 'lead' THEN id ELSE data->>'entity_id' END) = ANY($2::text[]) OR ${hasPhone('data::text', '$3', '$4')})`,
      [p.amoLeads, ...p.patterns]],
  ]
}

const LOGGED = (p) => [[...p.studentIds, ...p.leadIds, ...p.contactIds, ...p.accountIds, ...p.requestIds]]
const LOG_WHERE = `tenant_id = $1 AND data->>'documentId' = ANY($2::text[]) AND data->>'collection' <> 'payments'`

async function view(db, tenantId, p) {
  const one = async (sql, params) => (await db.query(sql, [tenantId, ...params])).rows[0]
  const counts = {}
  for (const [name, table, where, params] of parts(p)) {
    const { n } = await one(`SELECT count(*)::int AS n FROM ${table} WHERE tenant_id = $1 AND ${where}`, params)
    counts[name] = (counts[name] || 0) + n
  }
  counts.history -= counts.lines
  delete counts.lines
  delete counts.service
  counts.attendance = (await one(
    `SELECT count(*)::int AS n FROM attendance a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.data->'data') = 'array' THEN a.data->'data' ELSE '[]' END) m
      WHERE a.tenant_id = $1 AND m->>'studentId' = ANY($2::text[])`, [p.studentIds])).n
  counts.log = (await one(`SELECT count(*)::int AS n FROM audit_log WHERE ${LOG_WHERE}`, LOGGED(p))).n

  const money = await one(
    `SELECT count(*)::int AS payments, count(*) FILTER (WHERE data->>'contractSigned' = 'true')::int AS contracts
       FROM payments WHERE tenant_id = $1 AND student_id = ANY($2::text[])`, [p.studentIds])

  // Somebody the school still works with is not erased in one click
  const blocked = []
  for (const l of p.leads) {
    if (l.sale_state?.kind === 'postpay' && l.sale_state.rest > 0) blocked.push({ reason: 'postpay', name: l.title })
  }
  const linked = [...new Set([...p.contacts, ...p.leads].map(r => r.student_id).filter(Boolean))]
  const { rows: near } = await db.query(
    `SELECT s.id, s.data->>'name' AS name, s.status, s.data->>'lmsAccess' = 'true' AS access, s.id = ANY($3::text[]) AS chosen,
            coalesce(safe_numeric(s.data->>'totalCoursePrice'), 0) AS price,
            (SELECT coalesce(sum(p.amount), 0) FROM payments p WHERE p.student_id = s.id AND p.tenant_id = s.tenant_id AND p.type = 'income') AS paid
       FROM students s WHERE s.tenant_id = $1 AND s.id = ANY($2::text[])`, [tenantId, [...new Set([...linked, ...p.studentIds])], p.studentIds])
  for (const s of near) if (s.access && s.paid > 0 && s.status !== 'archived') blocked.push({ reason: 'studying', name: s.name })
  const unpaid = near.reduce((sum, s) => sum + (s.chosen && s.status !== 'archived' ? Math.max(0, s.price - s.paid) : 0), 0)

  // The same phone or a link to a chosen card, but not chosen
  const related = []
  for (const kind of KINDS) {
    if (kind === 'deal') continue
    related.push(...await cards(db, tenantId, kind,
      `NOT (x.id = ANY($2::text[])) AND (EXISTS (SELECT 1 FROM unnest(x.phones) ph WHERE right(ph, 9) = ANY($3::text[])) ${
        kind === 'student' ? 'OR x.id = ANY($4::text[])' : kind === 'contact' ? 'OR x.id IN (SELECT c.id::text FROM crm_contacts c WHERE c.student_id = ANY($4::text[]))' : 'OR $4::text[] IS NULL'})`,
      [p.chosen[kind].map(c => c.id), p.phones, kind === 'student' ? linked : p.studentIds]))
  }
  return {
    chosen: KINDS.flatMap(k => p.chosen[k]), related, counts, blocked, unpaid,
    keeps: { payments: money.payments, contracts: money.contracts },
    outside: { amoLeads: p.amoLeads, amoContacts: p.amoContacts, calls: counts.calls, conversations: counts.conversations, chats: counts.chats },
  }
}

/** What would happen; changes nothing. */
export async function previewErase(db, tenantId, selection) {
  return view(db, tenantId, await resolve(db, tenantId, cleanSelection(selection), false))
}

/**
 * Erases, inside the caller's transaction. Returns what was done and the
 * files to remove from the disk once it is committed (removeFiles).
 */
export async function erase(db, tenantId, selection, user) {
  const p = await resolve(db, tenantId, cleanSelection(selection), true)
  const result = await view(db, tenantId, p)
  if (result.blocked.length) throw new HttpError(409, 'Сначала завершите обучение: есть открытый доступ к урокам или незакрытый график доплат')

  const { rows: files } = await db.query(
    `SELECT id FROM crm_files WHERE tenant_id = $1 AND (lead_id = ANY($2::uuid[]) OR contact_id = ANY($3::uuid[])
        OR message_id IN (SELECT m.id FROM crm_messages m JOIN crm_conversations v ON v.id = m.conversation_id WHERE v.contact_id = ANY($3::uuid[])))`, [tenantId, p.leadIds, p.contactIds])
  await db.query(
    `UPDATE attendance a SET data = jsonb_set(a.data, '{data}', (
        SELECT coalesce(jsonb_agg(m ORDER BY i) FILTER (WHERE m->>'studentId' IS NULL OR NOT (m->>'studentId' = ANY($2::text[]))), '[]')
          FROM jsonb_array_elements(a.data->'data') WITH ORDINALITY AS x(m, i)))
      WHERE a.tenant_id = $1 AND jsonb_typeof(a.data->'data') = 'array'
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(a.data->'data') m WHERE m->>'studentId' = ANY($2::text[]))`, [tenantId, p.studentIds])
  // «Ученики» makes a card for every payment whose student is missing; not for these
  await db.query(
    `UPDATE payments SET data = data || '{"studentErased": true}' WHERE tenant_id = $1 AND student_id = ANY($2::text[])`, [tenantId, p.studentIds])
  // Who did what and when stays in the action log; the person does not
  await db.query(
    `UPDATE audit_log SET data = data || jsonb_build_object('before', NULL, 'after', NULL, 'description', $3::text) WHERE ${LOG_WHERE}`,
    [tenantId, ...LOGGED(p), GONE])
  // the telephony still has the last calls in its history: they must not come back
  const [, , theirCalls, theirParams] = parts(p).find(x => x[1] === 'crm_calls')
  await db.query(
    `INSERT INTO erased_refs (tenant_id, kind, ref) SELECT DISTINCT tenant_id, 'call', external_id FROM crm_calls
      WHERE tenant_id = $1 AND provider <> 'amocrm' AND started_at > now() - interval '14 days' AND ${theirCalls} ON CONFLICT DO NOTHING`, [tenantId, ...theirParams])
  // recordings on the school's own telephony server: crm/pbx/own.js. A fresh call may have
  // one that we haven't been told about yet
  await db.query(
    `INSERT INTO outbox_events (tenant_id, topic, entity_id) SELECT tenant_id, 'pbx.erase', external_id FROM crm_calls
      WHERE tenant_id = $1 AND provider = 'own' AND (recording_key IS NOT NULL OR started_at > now() - interval '1 day') AND ${theirCalls}`, [tenantId, ...theirParams])
  for (const [, table, where, params] of parts(p)) {
    await db.query(`DELETE FROM ${table} WHERE tenant_id = $1 AND ${where}`, [tenantId, ...params])
  }

  const refs = [
    ...p.amoContacts.map(r => ['amo_contact', r]), ...p.amoLeads.map(r => ['amo_lead', r]),
    ...p.studentIds.map(r => ['students', r]), ...p.accountIds.map(r => ['employees', r]), ...p.requestIds.map(r => ['leads', r]),
  ]
  await db.query(
    `INSERT INTO erased_refs (tenant_id, kind, ref) SELECT $1, * FROM unnest($2::text[], $3::text[]) ON CONFLICT DO NOTHING`,
    [tenantId, refs.map(r => r[0]), refs.map(r => r[1])])
  const { contacts, deals, students, requests } = result.counts
  await audit(db, tenantId, user, {
    action: 'delete', collection: 'erased_people', after: { contacts, deals, students, requests },
    description: 'Удалены все данные человека по его запросу',
  })
  return { result, files: files.map(f => f.id) }
}

/** Files already gone are fine; the ids of those that could not be removed come back. */
export async function removeFiles(filesDir, tenantId, ids) {
  const left = []
  for (const id of ids) {
    await unlink(join(filesDir, tenantId, id)).catch(err => { if (err.code !== 'ENOENT') left.push(id) })
  }
  return left
}
