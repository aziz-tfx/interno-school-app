// Erasing a person on their request, and passwords that are not kept in clear.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setup } from './helpers.js'
import { createLead, createTask, addActivity } from '../src/crm/service.js'
import { importFromFirestore } from '../src/firestoreImport.js'
import { importFromAmo } from '../src/crm/amoImport.js'

const filesDir = await mkdtemp(join(tmpdir(), 'erase-'))
const ctx = setup({ env: { FILES_DIR: filesDir } })
const T = 'school-a'
const owner = () => ctx.as('owner')
const doc = (table, id, data) => ctx.pool.query(`INSERT INTO ${table} (id, tenant_id, data) VALUES ($1, $2, $3)`, [id, T, { ...data, tenantId: T }])
const count = async (sql, params) => (await ctx.pool.query(`SELECT count(*)::int AS n FROM ${sql}`, params)).rows[0].n
/** Every table of the database where the text still occurs. */
async function traces(text) {
  const { rows } = await ctx.pool.query(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'`)
  const found = []
  for (const { t } of rows) if (await count(`"${t}" x WHERE x::text LIKE $1`, [`%${text}%`])) found.push(t)
  return found.sort()
}

// Two people on one family phone: Дильшод asks to be erased, сестра Нигора studies on
let dil, file
test('a family: one phone, two students', async () => {
  await doc('students', 'st-dil', { name: 'Дильшод Исчезов', phone: '+998 77 123 45 67', course: 'Дизайн', status: 'active', lmsAccess: true, lmsLogin: '998771234567', totalCoursePrice: 8000000 })
  await doc('students', 'st-nig', { name: 'Нигора Остаётся', phone: '+998 77 123 45 67', status: 'active', lmsAccess: true })
  await doc('employees', 'e-dil', { name: 'Дильшод Исчезов', login: '998771234567', phone: '+998771234567', role: 'student', studentId: 'st-dil', status: 'active' })
  await doc('payments', 'p-dil', { type: 'income', studentId: 'st-dil', student: 'Дильшод Исчезов', amount: 2000000, date: '2026-10-01', contractSigned: true })
  await doc('messages', 'm-1', { studentId: 'st-dil', text: 'от Дильшод Исчезов' })
  await doc('messages', 'm-2', { studentId: 'st-nig', text: 'от Нигоры' })
  await doc('lms_progress', 'pr-1', { studentId: 'st-dil', lessonId: 'l1' })
  await doc('lms_video_progress', 'st-dil_l1', { studentId: 'st-dil', percent: 50 })
  await doc('student_game_data', 'st-dil', { xp: 5 })
  await doc('attendance', `_meta_${T}`, { data: [
    { date: '2026-10-02', studentId: 'st-dil', status: 'present' }, { date: '2026-10-02', studentId: 'st-nig', status: 'late' }] })
  await doc('audit_log', 'a-1', { action: 'update', collection: 'students', documentId: 'st-dil', userName: 'Гулнора', before: { name: 'Дильшод Исчезов' }, after: {}, description: 'Обновлён студент "Дильшод Исчезов"' })
  await doc('audit_log', 'a-2', { action: 'create', collection: 'payments', documentId: 'p-dil', after: { student: 'Дильшод Исчезов' }, description: 'Оплата' })
  await doc('leads', 'r-dil', { name: 'Дильшод Исчезов', phone: '+998 (77) 123-45-67', courseName: 'Дизайн' })

  const lead = await createLead(ctx.pool, T, { title: 'Дильшод Исчезов — Дизайн', contact: { name: 'Дильшод Исчезов', phone: '+998771234567', studentId: 'st-dil' }, source: 'manual' }, 'e-sales')
  dil = { lead: lead.id, contact: lead.contact_id }
  await ctx.pool.query('UPDATE crm_leads SET amo_id = 501 WHERE id = $1', [dil.lead])
  await ctx.pool.query('UPDATE crm_contacts SET amo_id = 601 WHERE id = $1', [dil.contact])
  await ctx.phoneCall(dil.lead)
  await addActivity(ctx.pool, T, { leadId: dil.lead, contactId: dil.contact, type: 'note', body: 'Дильшод Исчезов перезвонит', authorId: 'e-sales' })
  await createTask(ctx.pool, T, { leadId: dil.lead, text: 'Набрать: Дильшод Исчезов', dueAt: new Date() }, 'e-sales')
  const up = await ctx.app.inject({ method: 'POST', url: `/api/crm/leads/${dil.lead}/files?name=passport.pdf&type=application/pdf`,
    headers: { authorization: `Bearer ${ctx.tokens.sales}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from('%PDF') })
  file = join(filesDir, T, up.json().id)
  await access(file)
  // hidden, as «Удалить» leaves it today
  await ctx.pool.query('UPDATE crm_leads SET deleted_at = now() WHERE id = $1', [dil.lead])
  await ctx.pool.query('UPDATE crm_contacts SET deleted_at = now() WHERE id = $1', [dil.contact])

  const mirror = (kind, id, data) => ctx.pool.query('INSERT INTO amo_mirror (tenant_id, kind, id, created_at, updated_at, data) VALUES ($1, $2, $3, 1, 1, $4)', [T, kind, id, data])
  await mirror('lead', '501', { id: 501, name: 'Сделка' })
  await mirror('note', '9', { id: 9, entity_id: 501, params: { text: 'x' } })
  await mirror('event', 'e9', { id: 'e9', entity_id: 777, phone: '+998771234567' })
  // the phone is inside this timestamp; the deal is somebody else's
  await mirror('lead', '502', { id: 502, name: 'Чужая', created_at: 1771234567 })
  await doc('ai_agent_conversations', `${T}__lead_501`, { leadId: '501', contactName: 'Дильшод Исчезов' })
  await doc('ai_agent_conversations', `${T}__lead_502`, { leadId: '502', contactName: 'Чужой' })
})

test('only the owner and the administrator can search and erase', async () => {
  for (const who of ['sales', 'teacher', 'student']) {
    assert.equal((await ctx.as(who).get('/api/crm/erase/search?q=Дильшод')).statusCode, 403)
    assert.equal((await ctx.as(who).post('/api/crm/erase', { confirm: true, cards: [{ kind: 'student', id: 'st-dil' }] })).statusCode, 403)
  }
  assert.equal((await ctx.as('otherOwner').get('/api/crm/erase/search?q=Дильшод')).json().items.length, 0)
  assert.equal((await ctx.as('otherOwner').post('/api/crm/erase', { confirm: true, cards: [{ kind: 'student', id: 'st-dil' }] })).statusCode, 409)
})

test('search finds hidden cards, by phone in any spelling and by name', async () => {
  const key = (r) => r.json().items.map(i => `${i.kind}:${i.name.split(' ')[0]}`).sort()
  assert.equal((await owner().get('/api/crm/erase/search?q=77')).statusCode, 400)
  assert.deepEqual(key(await owner().get(`/api/crm/erase/search?q=${encodeURIComponent('+998 77 123-45-67')}`)),
    ['contact:Дильшод', 'request:Дильшод', 'student:Дильшод', 'student:Нигора'])
  const byName = await owner().get(`/api/crm/erase/search?q=${encodeURIComponent('исчезов')}`)
  assert.deepEqual(key(byName), ['contact:Дильшод', 'request:Дильшод', 'student:Дильшод'])
  assert.equal(byName.json().items.find(i => i.kind === 'contact').hidden, true)
})

const cards = () => [{ kind: 'contact', id: dil.contact }, { kind: 'student', id: 'st-dil' }, { kind: 'request', id: 'r-dil' }]

test('preview counts everything, names the family member and changes nothing', async () => {
  const before = await traces('Исчезов')
  const r = await owner().post('/api/crm/erase/preview', { cards: cards() })
  assert.equal(r.statusCode, 200, r.body)
  const p = r.json()
  assert.deepEqual(p.related.map(c => c.name), ['Нигора Остаётся'])
  assert.deepEqual(p.counts, {
    calls: 1, history: p.counts.history, tasks: 1, files: 1, lessons: 0, plans: 0, deals: 1, contacts: 1, learning: 3, messages: 1,
    accounts: 1, students: 1, requests: 1, conversations: 1, amoCopy: 3, chats: 0, attendance: 1, log: 1,
  })
  assert.ok(p.counts.history >= 2)
  assert.deepEqual(p.keeps, { payments: 1, contracts: 1 })
  assert.deepEqual(p.outside.amoLeads, ['501'])
  assert.deepEqual(p.outside.amoContacts, ['601'])
  assert.equal(p.unpaid, 6000000)
  assert.deepEqual(p.blocked, [{ reason: 'studying', name: 'Дильшод Исчезов' }])
  assert.deepEqual(await traces('Исчезов'), before)
})

test('somebody who still studies is not erased; an unclosed schedule stops it too', async () => {
  const refuse = async () => {
    assert.equal((await owner().post('/api/crm/erase', { confirm: true, cards: cards() })).statusCode, 409)
    assert.equal(await count(`students WHERE id = 'st-dil'`), 1)
  }
  await refuse()
  await owner().patch('/api/collections/students/st-dil', { lmsAccess: false })
  await ctx.pool.query(`UPDATE crm_leads SET sale_state = '{"kind": "postpay", "rest": 100}' WHERE id = $1`, [dil.lead])
  await refuse()
  await ctx.pool.query('UPDATE crm_leads SET sale_state = NULL WHERE id = $1', [dil.lead])
  assert.equal((await owner().post('/api/crm/erase', { cards: cards() })).statusCode, 400, 'needs the confirmation')
})

test('erase: nothing is left but the payments; the sister is untouched', async () => {
  const r = await owner().post('/api/crm/erase', { confirm: true, cards: cards() })
  assert.equal(r.statusCode, 200, r.body)
  assert.equal(r.json().filesLeft, 0)
  await assert.rejects(access(file))

  assert.deepEqual(await traces('Исчезов'), ['audit_log', 'payments'])
  assert.equal(await count(`audit_log WHERE data::text LIKE '%Исчезов%' AND data->>'collection' <> 'payments'`), 0)
  assert.deepEqual((await traces('771234567')), ['amo_mirror', 'students']) // the timestamp of a stranger and the sister's card
  const { rows: [log] } = await ctx.pool.query(`SELECT data FROM audit_log WHERE id = 'a-1'`)
  assert.equal(log.data.userName, 'Гулнора')
  assert.equal(log.data.before, null)
  const { rows: [entry] } = await ctx.pool.query(`SELECT data FROM audit_log WHERE data->>'collection' = 'erased_people'`)
  assert.equal(entry.data.userName, 'Азиз')

  // otherwise «Ученики» would make the card again from the payment
  assert.equal(await count(`payments WHERE id = 'p-dil' AND data->>'studentErased' = 'true'`), 1)
  assert.equal(await count(`students WHERE id = 'st-nig'`), 1)
  assert.equal(await count(`messages`), 1)
  assert.equal(await count(`ai_agent_conversations`), 1)
  const { rows: [att] } = await ctx.pool.query('SELECT data FROM attendance')
  assert.deepEqual(att.data.data.map(m => m.studentId), ['st-nig'])
  // open tabs hear about the deletion and drop their copies
  assert.equal(await count(`doc_tombstones WHERE tbl = 'students' AND id = 'st-dil'`), 1)
  assert.equal((await owner().post('/api/crm/erase', { confirm: true, cards: cards() })).statusCode, 409)
})

test('a student deleted earlier: the account, lessons and messages left behind can be erased', async () => {
  await doc('employees', 'e-old', { name: 'Старый Ученик', login: '998935550011', phone: '+998935550011', role: 'student', studentId: 'st-old', status: 'active' })
  await doc('messages', 'm-old', { studentId: 'st-old', text: 'Старый Ученик' })
  const { items } = (await owner().get('/api/crm/erase/search?q=935550011')).json()
  assert.deepEqual(items.map(i => i.kind), ['account'])
  assert.equal((await owner().post('/api/crm/erase', { confirm: true, cards: items })).statusCode, 200)
  assert.deepEqual(await traces('Старый Ученик'), [])
  assert.equal(await count(`employees WHERE id = 'e-sales'`), 1)
})

test('a staff account can never be picked', async () => {
  assert.equal((await owner().post('/api/crm/erase', { confirm: true, cards: [{ kind: 'account', id: 'e-sales' }] })).statusCode, 409)
  assert.equal(await count(`employees WHERE id = 'e-sales'`), 1)
})

test('imports do not bring an erased person back', async () => {
  const docs = { students: [{ id: 'st-dil', data: { name: 'Дильшод Исчезов', tenantId: T } }, { id: 'st-new', data: { name: 'Новый', lmsPassword: '123456', tenantId: T } }] }
  await importFromFirestore({ pool: ctx.pool, only: ['students'], source: { async * docs(name) { yield * docs[name] } } })
  assert.equal(await count(`students WHERE id = 'st-dil'`), 0)
  assert.equal(await count(`students WHERE id = 'st-new' AND NOT data ? 'lmsPassword'`), 1)

  const pages = {
    '/api/v4/leads/pipelines': { pipelines: [{ id: 1, name: 'Продажи', sort: 1, _embedded: { statuses: [{ id: 10, name: 'Новая', sort: 1, type: 0 }] } }] },
    '/api/v4/contacts': { contacts: [{ id: 601, name: 'Дильшод Исчезов' }, { id: 602, name: 'Другой' }] },
    '/api/v4/leads': { leads: [501, 503, 504].map((id, i) => ({ id, name: `Сделка ${id}`, pipeline_id: 1, status_id: 10, _embedded: { contacts: [{ id: [601, 601, 602][i], is_main: true }] } })) },
    '/api/v4/tasks': { tasks: [{ id: 1, entity_type: 'leads', entity_id: 501, text: 'Дильшод Исчезов' }] },
  }
  const amo = { get: async (path) => (pages[path.split('?')[0]] ? { _embedded: pages[path.split('?')[0]] } : null) }
  await importFromAmo({ pool: ctx.pool, tenantId: T, amo })
  assert.deepEqual(await traces('Исчезов'), ['audit_log', 'payments'])
  assert.deepEqual((await ctx.pool.query(`SELECT amo_id FROM crm_leads WHERE amo_id > 500`)).rows, [{ amo_id: 504 }])
})

// ─── Passwords ───────────────────────────────────────────────────────────

test('a student card and the action log never keep a readable password', async () => {
  // as a page opened before the update still does
  let r = await ctx.as('sales').post('/api/collections/students', { name: 'Ученик', lmsLogin: '998901', lmsPassword: 'secret-1' })
  assert.equal(r.json().data.lmsPassword, undefined)
  r = await ctx.as('sales').patch(`/api/collections/students/${r.json().id}`, { lmsPassword: 'secret-2' })
  assert.equal(r.json().data.lmsPassword, undefined)
  await ctx.as('sales').post('/api/collections/auditLog', { collection: 'students', before: { lmsPassword: 'secret-1' }, after: { lmsPassword: 'secret-2', name: 'Ученик' } })
  assert.deepEqual(await traces('secret-'), [])
})

test('migration 014 removes the passwords stored before', async () => {
  await doc('students', 'st-mig', { name: 'А', lmsPassword: 'secret-3' })
  await doc('audit_log', 'a-mig', { before: { lmsPassword: 'secret-3', name: 'А' }, after: null })
  await doc('audit_log', 'a-mig2', { before: null, after: { password: 'secret-3', name: 'Б' } })
  const sql = readFileSync(new URL('../migrations/014_erase_and_passwords.sql', import.meta.url), 'utf8')
  await ctx.pool.query(sql.slice(0, sql.indexOf('CREATE TABLE')))
  assert.deepEqual(await traces('secret-'), [])
  const { rows } = await ctx.pool.query(`SELECT data FROM audit_log WHERE id LIKE 'a-mig%' ORDER BY id`)
  assert.equal(rows[0].data.before.name, 'А')
  assert.equal(rows[0].data.after, null)
  assert.equal(rows[1].data.after.name, 'Б')
})
