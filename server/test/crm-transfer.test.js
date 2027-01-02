// Moving from amoCRM: the check of differences, transfers that don't undo the
// work done in the CRM, doubles, the two weeks after the switch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { createLead } from '../src/crm/service.js'
import { importFromAmo } from '../src/crm/amoImport.js'
import { cancelRun, performRun, reviveRuns } from '../src/crm/transfer/runs.js'
import { createAmoReader } from '../src/crm/transfer/amoReader.js'
import { configureAmoFetch } from '../src/vercel/_lib/amoFetch.js'
import { toCsv } from '../src/lib/csv.js'

const launched = []
const ctx = setup({ launchTransfer: (run) => launched.push(run.id) })
const T = 'school-a'
const owner = () => ctx.as('owner')
const q = async (sql, params) => (await ctx.pool.query(sql, params)).rows
const one = async (sql, params) => (await q(sql, params))[0]
const sec = (iso) => Math.floor(Date.parse(iso) / 1000)
const NOW = Math.floor(Date.now() / 1000)
const T0 = sec('2026-09-01T09:00:00Z')

const phone = (n) => [{ field_code: 'PHONE', values: [{ value: n }] }]
const contact = (id, name, tel, user = 555) => ({ id, name, responsible_user_id: user, created_at: T0, custom_fields_values: tel ? phone(tel) : null })
const lead = (id, name, status, contactId, extra = {}) => ({
  id, name, price: 0, pipeline_id: 10, status_id: status, responsible_user_id: 555, created_at: T0, updated_at: T0 + 60,
  _embedded: { contacts: contactId ? [{ id: contactId, is_main: true }] : [], ...extra._embedded }, ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== '_embedded')),
})
const world = {
  users: [{ id: 555, name: 'Гулнора' }, { id: 999, name: 'Ушедший' }],
  pipelines: [
    { id: 10, name: 'Продажи', sort: 1, is_main: true, _embedded: { statuses: [
      { id: 100, name: 'Неразобранное', sort: 10, type: 1 }, { id: 101, name: 'Взяли в работу', sort: 20 }, { id: 102, name: 'Пробный урок', sort: 30 },
      { id: 142, name: 'Успешно реализовано', sort: 10000 }, { id: 143, name: 'Закрыто и не реализовано', sort: 11000 }] } },
    { id: 20, name: 'Контроль постоплат', sort: 2, _embedded: { statuses: [{ id: 200, name: 'Должник', sort: 10 }, { id: 142, name: 'Успешно', sort: 10000 }, { id: 143, name: 'Закрыто', sort: 11000 }] } },
  ],
  contacts: [contact(1, 'Камила', '+998 91 222 33 44'), contact(2, 'Рустам', '901234567'), contact(3, 'Без телефона', null), contact(4, 'Должник Первый', '935550001'), contact(5, 'Никто', '935559999')],
  leads: [
    lead(50, 'Камила', 101, 1), lead(51, 'Рустам', 102, 2), lead(52, 'Без телефона', 100, 3, { responsible_user_id: 999 }),
    lead(53, 'Отказ', 143, 2, { closed_at: T0 + 60, _embedded: { loss_reason: [{ name: 'Слишком дорого' }] } }),
    lead(60, 'Доплата', 200, 4, { pipeline_id: 20, price: 3000000 }), lead(61, 'Доплата чужая', 200, 5, { pipeline_id: 20, price: 100 }),
  ],
  tasks: [{ id: 70, entity_type: 'leads', entity_id: 50, responsible_user_id: 555, text: 'Перезвонить', complete_till: NOW + 86400, created_at: T0, updated_at: T0 }],
}
const asked = []
const amo = {
  async get(path) {
    asked.push(path)
    const [p, query] = path.split('?')
    const from = Number(/filter\[updated_at\]\[from\]=(\d+)/.exec(query || '')?.[1]) || 0
    const list = (key, rows) => ({ _embedded: { [key]: rows.filter(r => (r.updated_at || NOW) >= from) } })
    if (p === '/api/v4/users') return list('users', world.users)
    if (p === '/api/v4/leads/pipelines') return { _embedded: { pipelines: world.pipelines } }
    if (p === '/api/v4/contacts') return list('contacts', world.contacts)
    if (p === '/api/v4/leads') return list('leads', world.leads)
    if (p === '/api/v4/tasks') return list('tasks', query.includes('is_completed') ? world.tasks.filter(t => !t.is_completed) : world.tasks)
    return { _embedded: { events: [], notes: [] } }
  },
}
const importAll = (extra = {}) => importFromAmo({ pool: ctx.pool, tenantId: T, amo, ...extra })
const byAmo = (id) => one('SELECT * FROM crm_leads WHERE tenant_id = $1 AND amo_id = $2', [T, id])
const stageId = async (name) => (await one('SELECT id FROM crm_stages WHERE tenant_id = $1 AND name = $2', [T, name])).id
const connect = () => ctx.pool.query(
  `INSERT INTO tenant_integrations (id, tenant_id, data) VALUES ($1, $1, $2) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`, [T, { amocrm: { subdomain: 'test-school', accessToken: 'x' } }])
async function check() {
  const res = await owner().post('/api/crm/transfer/runs', { kind: 'check' })
  assert.equal(res.statusCode, 201, res.body)
  const result = await performRun(ctx.pool, res.json().id, { amo })
  const items = async (kind) => (await owner().get(`/api/crm/transfer/runs/${res.json().id}/items?kind=${kind}`)).json().items
  return { id: res.json().id, result, items }
}

test('only the owner and administrators; nothing starts without amoCRM', async () => {
  for (const who of ['sales', 'teacher', 'student']) assert.equal((await ctx.as(who).get('/api/crm/transfer')).statusCode, 403)
  assert.equal((await owner().post('/api/crm/transfer/runs', { kind: 'check' })).statusCode, 409)
  await connect()
  const page = (await owner().get('/api/crm/transfer')).json()
  assert.deepEqual([page.mode, page.connected, page.subdomain, page.active, page.lastImportAt], ['amo', true, 'test-school', null, null])
  assert.ok(!JSON.stringify(page).includes('accessToken'))
})

test('the check before any transfer: everything is missing, and nothing was written', async () => {
  const before = await q('SELECT count(*)::int AS n FROM crm_leads UNION ALL SELECT count(*)::int FROM crm_contacts UNION ALL SELECT count(*)::int FROM crm_stages')
  const { result, items } = await check()
  assert.deepEqual(await q('SELECT count(*)::int AS n FROM crm_leads UNION ALL SELECT count(*)::int FROM crm_contacts UNION ALL SELECT count(*)::int FROM crm_stages'), before)
  assert.deepEqual(result.totals, { leads: [6, 0], open: [5, 0], contacts: [5, 0], tasks: [1, 0] })
  assert.deepEqual([result.counts.lead_missing, result.counts.contact_missing, result.counts.task_missing, result.counts.lead_no_phone, result.counts.user_unknown], [6, 5, 1, 1, 1])
  assert.deepEqual(result.reasons, [{ name: 'Слишком дорого', n: 1, ours: 'Дорого' }])
  assert.equal((await items('user_unknown'))[0].name, 'Ушедший')
  assert.ok(!JSON.stringify(result).includes('Камила'), 'the figures name no clients')
  assert.ok(asked.length && launched.length === 1)
})

test('one run at a time; a broken one starts again, then gives up; a cancelled one stops', async () => {
  const run = (await owner().post('/api/crm/transfer/runs', { kind: 'import' })).json()
  assert.equal((await owner().post('/api/crm/transfer/runs', { kind: 'check' })).statusCode, 409)
  const again = []
  assert.equal(await reviveRuns(ctx.pool, r => again.push(r.id)), 0)
  await ctx.pool.query(`UPDATE crm_transfer_runs SET status = 'running', attempts = 1, beat_at = now() - interval '5 minutes' WHERE id = $1`, [run.id])
  await reviveRuns(ctx.pool, r => again.push(r.id), {})
  assert.deepEqual(again, [run.id])
  await ctx.pool.query(`UPDATE crm_transfer_runs SET status = 'running', attempts = 3, beat_at = now() - interval '5 minutes' WHERE id = $1`, [run.id])
  await reviveRuns(ctx.pool, r => again.push(r.id), {})
  const page = (await owner().get('/api/crm/transfer')).json()
  assert.deepEqual([page.active, page.import.status, again.length], [null, 'error', 1])

  const second = (await owner().post('/api/crm/transfer/runs', { kind: 'import' })).json()
  assert.deepEqual((await owner().post(`/api/crm/transfer/runs/${second.id}/cancel`)).json(), { ok: true })
  assert.equal(await performRun(ctx.pool, second.id, { amo }), null)
  assert.equal(await cancelRun(ctx.pool, 'school-b', run.id), false)
  assert.equal(await byAmo(50), undefined)
})

test('a failure of amoCRM is told in words, without addresses or keys', async () => {
  const run = (await owner().post('/api/crm/transfer/runs', { kind: 'check' })).json()
  await performRun(ctx.pool, run.id, { amo: { get: async () => { throw new Error('getaddrinfo ENOTFOUND secret-host') } } })
  const { check: c, checked } = (await owner().get('/api/crm/transfer')).json()
  assert.equal(c.status, 'error')
  assert.doesNotMatch(c.error, /secret-host/)
  assert.equal(checked.status, 'done') // the last good one is still there
})

test('the transfer, then a clean check; a repeat changes no rows', async () => {
  // the person is in the CRM already, from a request on the site: one card, one deal
  const site = await createLead(ctx.pool, T, { source: 'landing', contact: { name: 'Рустам с сайта', phone: '+998901234567' }, title: 'Заявка с сайта' })
  await ctx.pool.query('UPDATE crm_leads SET created_at = $2 WHERE id = $1', [site.id, new Date((T0 + 120) * 1000)])
  const run = (await owner().post('/api/crm/transfer/runs', { kind: 'import' })).json()
  const stats = await performRun(ctx.pool, run.id, { amo })
  assert.deepEqual([stats.newLeads, stats.newContacts, stats.tasks], [5, 4, 1])
  const rustam = await q(`SELECT name, phones, amo_id FROM crm_contacts WHERE tenant_id = $1 AND '998901234567' = ANY(phones)`, [T])
  assert.deepEqual(rustam, [{ name: 'Рустам с сайта', phones: ['998901234567'], amo_id: 2 }])
  assert.equal((await q('SELECT 1 FROM crm_leads WHERE contact_id = (SELECT id FROM crm_contacts WHERE tenant_id = $1 AND amo_id = 2)', [T])).length, 2) // 51 + the refusal 53

  const page = (await owner().get('/api/crm/transfer')).json()
  assert.equal(page.import.status, 'done')
  assert.ok(Date.parse(page.lastImportAt))

  const stamp = () => q('SELECT id, updated_at FROM crm_leads WHERE tenant_id = $1 UNION ALL SELECT id, updated_at FROM crm_contacts WHERE tenant_id = $1 UNION ALL SELECT id, updated_at FROM crm_tasks WHERE tenant_id = $1 ORDER BY 1', [T])
  const before = await stamp()
  const repeat = await importAll()
  assert.deepEqual([repeat.leads, repeat.newLeads, repeat.newContacts], [6, 0, 0])
  // the card that came from the site keeps its name; the next run doesn't know it did, and brings amo's
  const after = await stamp()
  assert.ok(before.filter((r, i) => +r.updated_at !== +after[i].updated_at).length <= 1)

  const { result } = await check()
  for (const k of ['lead_missing', 'lead_stage', 'lead_owner', 'lead_gone', 'contact_missing', 'task_missing', 'task_differs', 'task_closed']) assert.equal(result.counts[k], 0, k)
  assert.deepEqual(result.totals.open, [5, 5])
  for (const s of result.stages) assert.equal(s.amo, s.crm, s.stage)
})

test('a manager matched later: the next transfer brings their old deals too', async () => {
  const before = (await byAmo(52)).responsible_id
  assert.notEqual(before, 'e-sales')
  const go = async () => performRun(ctx.pool, (await owner().post('/api/crm/transfer/runs', { kind: 'import' })).json().id, { amo })
  assert.ok((await go()).since)
  await ctx.pool.query(`UPDATE employees SET data = data || '{"amoUserName":"Ушедший"}' WHERE id = 'e-sales'`)
  assert.equal((await go()).since, null)
  assert.equal((await byAmo(52)).responsible_id, 'e-sales')
  assert.ok((await go()).since)
  await ctx.pool.query(`UPDATE employees SET data = data - 'amoUserName' WHERE id = 'e-sales'`)
  await go()
})

test('the check tells who was changed later, and what amo no longer has', async () => {
  const [l50, l51] = [await byAmo(50), await byAmo(51)]
  const moved = await owner().patch(`/api/crm/leads/${l50.id}`, { stageId: await stageId('Пробный урок'), responsibleId: 'e-owner' })
  assert.equal(moved.statusCode, 200, moved.body)
  world.leads.find(l => l.id === 51).status_id = 101
  world.tasks[0].complete_till += 3600
  const gone = world.leads.splice(world.leads.findIndex(l => l.id === 53), 1)
  const { id, result, items } = await check()
  assert.deepEqual((await items('lead_stage')).map(i => [i.amoLead, i.side, i.leadId]).sort(), [[50, 'crm', l50.id], [51, 'amo', l51.id]])
  assert.deepEqual((await items('lead_owner')).map(i => [i.inAmo, i.inCrm]), [['Гулнора', 'Азиз']])
  assert.deepEqual([result.counts.lead_gone, result.counts.task_differs], [1, 1])
  world.leads.push(...gone)
  const file = await owner().get(`/api/crm/transfer/runs/${id}/export`)
  assert.match(file.body, /Разный этап;Камила;/)
  assert.match(file.body, /https:\/\/test-school\.amocrm\.ru\/leads\/detail\/50/)
  assert.equal((await ctx.as('sales').get(`/api/crm/transfer/runs/${id}/export`)).statusCode, 403)
  assert.equal((await ctx.as('otherOwner').get(`/api/crm/transfer/runs/${id}/items?kind=lead_stage`)).statusCode, 404)
})

test('debts: amo’s deals against the payments', async () => {
  const student = (id, tel, price, paid) => Promise.all([
    ctx.pool.query('INSERT INTO students (id, tenant_id, data) VALUES ($1, $2, $3)', [id, T, { name: id, phone: tel, status: 'active', totalCoursePrice: price, tenantId: T }]),
    paid && ctx.pool.query('INSERT INTO payments (id, tenant_id, data) VALUES ($1, $2, $3)', [`p-${id}`, T, { type: 'income', studentId: id, amount: paid, date: '2026-10-01', tenantId: T }])])
  await student('st-debt', '+998 93 555 00 01', 5000000, 2000000)
  let { result } = await check()
  assert.equal(result.counts.pay_sum, 0)
  assert.deepEqual([result.postpay.found, result.postpay.deals, result.postpay.matched, result.postpay.sumPayments, result.counts.pay_no_student], [true, 2, 1, 3000000, 1])
  await student('st-lost', '+998 97 000 00 00', 1000000, 400000)
  await student('st-twin', '+998 93 555 00 01', 900000, 100000)
  ;({ result } = await check())
  assert.deepEqual([result.counts.pay_several, result.counts.pay_no_deal, result.postpay.debtors], [1, 1, 3])
  await ctx.pool.query(`DELETE FROM payments WHERE id = 'p-st-twin'`)
  await ctx.pool.query(`UPDATE payments SET data = data || '{"amount": 2500000}' WHERE id = 'p-st-debt'`)
  const c = await check()
  assert.match((await c.items('pay_sum'))[0].inCrm, /2 500 000/)
})

test('a pilot branch: new deals come, the ones worked on here stay', async () => {
  await ctx.pool.query(`INSERT INTO branches (id, tenant_id, data) VALUES ('br-1', $1, '{"name":"Пилотный"}'), ('br-2', $1, '{"name":"Другой"}')`, [T])
  await ctx.pool.query(`UPDATE employees SET data = data || '{"branch":"br-1"}' WHERE id = 'e-sales'`)
  const mode = (b) => owner().put('/api/crm/transfer/mode', b)
  assert.equal((await mode({ mode: 'pilot' })).statusCode, 400)
  assert.equal((await mode({ mode: 'pilot', branches: ['nope'] })).statusCode, 400)
  assert.equal((await ctx.as('sales').put('/api/crm/transfer/mode', { mode: 'crm' })).statusCode, 403)
  const set = await mode({ mode: 'pilot', branches: ['br-1'] })
  assert.deepEqual([set.statusCode, set.json().mode, set.json().branches], [200, 'pilot', ['br-1']])

  await ctx.pool.query(`UPDATE crm_leads SET responsible_id = 'e-sales' WHERE tenant_id = $1 AND amo_id = 50`, [T])
  await ctx.pool.query(`UPDATE crm_tasks SET done_at = now() WHERE tenant_id = $1 AND amo_id = 70`, [T])
  const was = await byAmo(50)
  world.leads.push(lead(54, 'Новая у пилота', 101, 1))
  const stats = await importAll()
  assert.ok(stats.kept >= 1)
  const now = await byAmo(50)
  assert.equal(now.stage_id, was.stage_id) // amo still has the old stage
  assert.ok((await one('SELECT done_at FROM crm_tasks WHERE tenant_id = $1 AND amo_id = 70', [T])).done_at)
  assert.ok(await byAmo(54))
  const { result } = await check()
  assert.equal(result.counts.lead_stage, 0)

  // all branches: a deal without a branch and a manager is the CRM's as well
  await mode({ mode: 'pilot', branches: ['br-1', 'br-2'] })
  await ctx.pool.query(`UPDATE crm_leads SET responsible_id = NULL, branch_id = NULL WHERE tenant_id = $1 AND amo_id = 50`, [T])
  await importAll()
  assert.equal((await byAmo(50)).stage_id, was.stage_id)
  assert.equal((await mode({ mode: 'amo' })).json().since, null)
  await importAll()
  assert.notEqual((await byAmo(50)).stage_id, was.stage_id) // amo is the main one again
})

test('doubles are put together and don’t come back with the next transfer', async () => {
  // the same person twice in amo, and a relative on the same number
  world.contacts.push({ ...contact(6, 'камила ', '912223344'), created_at: T0 + 3600 }, contact(7, 'Мама Камилы', '912223344'))
  world.leads.push(lead(55, 'Камила ещё раз', 102, 6, { _embedded: { tags: [{ name: 'повтор' }], contacts: [{ id: 6, is_main: true }] } }))
  await importAll()
  // three on one number, one of them named otherwise → a person decides
  let d = (await owner().get('/api/crm/transfer/doubles')).json()
  assert.deepEqual([d.contacts.total, d.contacts.same, d.contacts.groups.length], [1, 0, 1])
  world.contacts.splice(world.contacts.findIndex(c => c.id === 7), 1)
  await ctx.pool.query('UPDATE crm_contacts SET deleted_at = now() WHERE tenant_id = $1 AND amo_id = 7', [T])
  d = (await owner().get('/api/crm/transfer/doubles')).json()
  assert.equal(d.contacts.same, 1)
  assert.deepEqual((await owner().post('/api/crm/transfer/doubles', { contacts: true })).json(), { folded: 1, left: 0 })

  d = (await owner().get('/api/crm/transfer/doubles')).json()
  assert.deepEqual([d.contacts.total, d.leads.total, d.leads.auto], [0, 1, 1])
  const [main, ...rest] = d.leads.groups[0].deals
  assert.equal(main.amoId, 55) // the furthest stage
  const old = await byAmo(50)
  await owner().post(`/api/crm/leads/${old.id}/notes`, { body: 'Важная заметка' })
  assert.deepEqual((await owner().post('/api/crm/transfer/doubles', { leads: 'all' })).json(), { folded: rest.length, left: 0 })
  const kept = await byAmo(55)
  assert.ok((await q(`SELECT 1 FROM crm_activities WHERE lead_id = $1 AND body = 'Важная заметка'`, [kept.id])).length)
  assert.ok((await q('SELECT 1 FROM crm_tasks WHERE lead_id = $1 AND amo_id = 70', [kept.id])).length)
  const folded = await byAmo(50)
  assert.ok(folded.deleted_at && folded.merged_into === kept.id)
  // the folded deal keeps its own way through the stages
  assert.ok((await q(`SELECT 1 FROM crm_activities WHERE lead_id = $1 AND type = 'stage_change'`, [folded.id])).length)

  world.contacts.find(c => c.id === 6).custom_fields_values[0].values.push({ value: '998939998877' })
  await importAll()
  d = (await owner().get('/api/crm/transfer/doubles')).json()
  assert.deepEqual([d.contacts.total, d.leads.total], [0, 0])
  const main1 = await one('SELECT phones, deleted_at FROM crm_contacts WHERE tenant_id = $1 AND amo_id = 1', [T])
  assert.deepEqual([main1.phones.sort(), main1.deleted_at], [['998912223344', '998939998877'], null])
  const { result } = await check()
  assert.deepEqual([result.counts.lead_missing, result.counts.lead_gone, result.counts.lead_deleted, result.counts.contact_missing], [0, 0, 0, 0])
})

test('deals with money, or of different students, are left to a person', async () => {
  const a = await createLead(ctx.pool, T, { contact: { name: 'Двое', phone: '+998955550000' }, title: 'А' })
  const b = await createLead(ctx.pool, T, { contact: { name: 'Двое', phone: '+998955550000' }, title: 'Б' })
  const c = await createLead(ctx.pool, T, { contact: { name: 'Чужой', phone: '+998955550011' }, title: 'В' })
  await ctx.pool.query(`UPDATE crm_leads SET sale_state = '{"kind":"booking"}' WHERE id = $1`, [b.id])
  const group = async () => (await owner().get('/api/crm/transfer/doubles')).json().leads.groups.find(g => g.name === 'Двое')
  assert.deepEqual([(await group()).byHand, (await group()).deals[0].id], [false, b.id])
  const post = (id, ids) => owner().post('/api/crm/transfer/doubles', { leads: [{ id, ids }] })
  assert.equal((await post(a.id, [b.id])).statusCode, 400)
  assert.equal((await post(a.id, [c.id])).statusCode, 400)
  await ctx.pool.query(`UPDATE crm_leads SET student_id = 'st-debt' WHERE id = $1`, [a.id])
  await ctx.pool.query(`UPDATE crm_leads SET student_id = 'st-lost' WHERE id = $1`, [b.id])
  assert.equal((await group()).byHand, true)
  assert.deepEqual((await owner().post('/api/crm/transfer/doubles', { leads: 'all' })).json(), { folded: 0, left: 0 })
  await ctx.pool.query(`UPDATE crm_leads SET student_id = NULL WHERE id = $1`, [a.id])
  assert.deepEqual((await post(b.id, [a.id])).json(), { folded: 1, left: 0 })
  assert.equal((await ctx.as('otherOwner').post('/api/crm/transfer/doubles', { leads: [{ id: c.id, ids: [b.id] }] })).statusCode, 404)
})

test('after the switch: amo is not brought over the CRM any more; two weeks side by side; the way back', async () => {
  const res = await owner().put('/api/crm/transfer/mode', { mode: 'crm' })
  assert.ok(res.json().since)
  for (const kind of ['check', 'import']) assert.equal((await owner().post('/api/crm/transfer/runs', { kind })).statusCode, 409)

  const mirror = (id, name) => ctx.pool.query(
    `INSERT INTO amo_mirror (tenant_id, kind, id, created_at, updated_at, data) VALUES ($1, 'lead', $2, $3, $3, $4)`, [T, id, NOW, { id, name }])
  await ctx.pool.query(`INSERT INTO amo_mirror_state (tenant_id, stream, covered_from, cursor, ready, synced_at) VALUES ($1, 'leads', 0, $2, true, now())`, [T, NOW])
  await mirror('900', 'Потерянная заявка')
  await mirror('901', 'Заявка +998 95 555 00 22')
  await mirror('902', 'Копия с лендинга')
  const here = await createLead(ctx.pool, T, { source: 'landing', contact: { name: 'Новая', phone: '+998955550022' }, title: '=1+1' })
  const copy = await createLead(ctx.pool, T, { source: 'landing', contact: { name: 'Ещё', phone: '+998955550033' }, title: 'Копия' })
  await ctx.pool.query(`UPDATE crm_leads SET custom = custom || '{"amoCopyId": 902}' WHERE id = $1`, [copy.id])
  const daily = (await owner().get('/api/crm/transfer/daily')).json()
  assert.equal(daily.days.length, 14)
  assert.deepEqual([daily.ready, daily.days[0].amo, daily.days[0].missing], [true, 3, 1])
  assert.ok(daily.days[0].crm >= 2)
  assert.deepEqual(daily.missing.map(m => [m.amoId, m.name]), [[900, 'Потерянная заявка']])

  const back = (await owner().get('/api/crm/transfer/rollback')).body
  assert.match(back, /новая;;'=1\+1;Новая;\+998955550022/) // a formula stays text
  assert.match(back, /изменена в CRM;https:\/\/test-school\.amocrm\.ru\/leads\/detail\/902/)
  assert.ok(here.id && !back.includes('Рустам'))
  assert.equal((await ctx.as('sales').get('/api/crm/transfer/rollback')).statusCode, 403)
})

test('erasing a person takes them out of the lists of differences too', async () => {
  const before = await q(`SELECT 1 FROM crm_transfer_items WHERE tenant_id = $1 AND name ILIKE '%камила%'`, [T])
  assert.ok(before.length)
  const c = await one('SELECT id FROM crm_contacts WHERE tenant_id = $1 AND amo_id = 1', [T])
  const res = await owner().post('/api/crm/erase', { confirm: true, cards: [{ kind: 'contact', id: c.id }] })
  assert.equal(res.statusCode, 200, res.body)
  assert.equal((await q(`SELECT 1 FROM crm_transfer_items WHERE tenant_id = $1 AND name ILIKE '%камила%'`, [T])).length, 0)
  assert.equal((await q(`SELECT 1 FROM crm_contacts WHERE tenant_id = $1 AND amo_id IN (1, 6)`, [T])).length, 0) // the folded card as well
})

test('the reader only reads, waits out failures and never repeats a refused key', async () => {
  const real = globalThis.fetch
  configureAmoFetch({ minIntervalMs: 0, retryDelayMs: 1 })
  try {
    const seen = []
    const answers = [new Response('', { status: 502 }), new Response('{"ok":1}', { status: 200 }), new Response('', { status: 401 })]
    globalThis.fetch = async (url, init) => { seen.push(init.method || 'GET'); return answers.shift() }
    const reader = createAmoReader({ subdomain: 'x', accessToken: 't', tenantId: T }, { retryMs: [1] })
    assert.deepEqual(Object.keys(reader), ['get'])
    assert.deepEqual(await reader.get('/a'), { ok: 1 })
    await assert.rejects(reader.get('/b'), /не принимает ключ/)
    assert.deepEqual(seen, ['GET', 'GET', 'GET'])
  } finally { globalThis.fetch = real; configureAmoFetch() }
})

test('files for Excel: separators, quotes, formulas', () => {
  assert.equal(toCsv([['а;б', 'в"г', '=A1', '+998901112233', '-5', '@x', null, ['1', '2']]]), '\ufeff"а;б";"в""г";\'=A1;+998901112233;-5;\'@x;;1, 2')
})
