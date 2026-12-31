// Who sees what in the CRM (docs/ТЗ_CRM.md, section 12), and one open deal
// per client and funnel.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { suggestedPlan } from './mapping.js'
import { createLead } from '../src/crm/service.js'
import { tx } from '../src/db.js'

const ctx = setup()
const owner = () => ctx.as('owner')
const STAFF = {
  gul: ['sales', 'tashkent'], bek: ['sales', 'tashkent'], sam: ['sales', 'samarkand'],
  rop: ['rop', 'branch-doc-1'], // the same Tashkent, by its document id
  desk: ['branch_admin', 'tashkent'], smm: ['smm', 'tashkent'], fin: ['financier', 'all'], dir: ['branch_director', 'samarkand'],
}
const as = (who) => ctx.as(who)
const ids = async (who, path = '/api/crm/leads?limit=500') => (await as(who).get(path)).json().items.map(l => l.title).sort()
const L = {}
let pipeline, fileId, callId

test('a school with two branches, heads, managers and other staff', async () => {
  await ctx.pool.query(`INSERT INTO branches (id, tenant_id, data) VALUES ('branch-doc-1', 'school-a', '{"name":"Ташкент"}'), ('samarkand', 'school-a', '{"name":"Самарканд"}')`)
  for (const [who, [role, branch]] of Object.entries(STAFF)) {
    await ctx.pool.query('INSERT INTO employees (id, tenant_id, data) VALUES ($1, $2, $3)', [`e-${who}`, 'school-a', { name: who, role, branch, status: 'active' }])
    ctx.tokens[who] = ctx.app.jwt.sign({ sub: `e-${who}`, tid: 'school-a', v: (await ctx.pool.query('SELECT token_version AS v FROM employees WHERE id = $1', [`e-${who}`])).rows[0].v })
  }
  pipeline = (await owner().get('/api/crm/pipelines')).json()[0]
  const make = async (key, body) => { L[key] = (await owner().post('/api/crm/leads', { title: key, amount: 5000000, contact: { name: key, phone: body.phone }, ...body })).json() }
  await make('gul-own', { phone: '901000001', responsibleId: 'e-gul', branchId: 'tashkent' })
  await make('bek-own', { phone: '901000002', responsibleId: 'e-bek' })
  await make('sam-own', { phone: '901000003', responsibleId: 'e-sam', branchId: 'samarkand' })
  await make('free-tash', { phone: '901000004', branchId: 'branch-doc-1' })
  await make('free-sam', { phone: '901000005', branchId: 'samarkand' })
  await make('nobody', { phone: '901000006' })
  const up = await ctx.app.inject({
    method: 'POST', url: `/api/crm/leads/${L['bek-own'].id}/files?name=passport.pdf`, payload: Buffer.from('x'),
    headers: { authorization: `Bearer ${ctx.tokens.owner}`, 'content-type': 'application/octet-stream' },
  })
  fileId = up.json().id
  callId = (await ctx.phoneCall(L['bek-own'].id, { authorId: 'e-bek', meta: { link: 'https://rec.example/1.mp3', phone: '998901000002' } })).id
  await owner().post('/api/crm/tasks', { leadId: L['bek-own'].id, text: 'Задача Бека', dueAt: '2020-01-01', assigneeId: 'e-bek' })
  await owner().post('/api/crm/tasks', { leadId: L['bek-own'].id, text: 'Помоги Беку', dueAt: '2020-01-01', assigneeId: 'e-gul' })
})

test('off by default: everyone in the CRM works with every deal, finance has no access', async () => {
  assert.equal((await ids('gul')).length, 6)
  assert.equal((await as('fin').get('/api/crm/leads')).statusCode, 403)
  assert.equal((await owner().patch('/api/crm/settings', { access: true })).json().access, true)
})

test('who sees which deals', async () => {
  // Tashkent staff also work with Samarkand (EXTRA_BRANCH_ACCESS), not the other way round
  assert.deepEqual(await ids('gul'), ['free-sam', 'free-tash', 'gul-own', 'nobody'])
  assert.deepEqual(await ids('sam'), ['free-sam', 'nobody', 'sam-own'])
  assert.deepEqual(await ids('rop'), ['bek-own', 'free-sam', 'free-tash', 'gul-own', 'nobody', 'sam-own'])
  assert.deepEqual(await ids('dir'), ['free-sam', 'nobody', 'sam-own'])
  assert.deepEqual(await ids('desk'), ['bek-own', 'free-tash', 'gul-own', 'nobody'])
  assert.equal((await ids('owner')).length, 6)
  assert.equal((await ids('smm')).length, 6)
})

test('a colleague’s deal is not reachable by link, search, file, recording, task, contact or bulk', async () => {
  const id = L['bek-own'].id
  const g = as('gul')
  for (const url of [`/api/crm/leads/${id}`, `/api/crm/leads/${id}/activities`, `/api/crm/leads/${id}/files`, `/api/crm/files/${fileId}`,
    `/api/crm/activities/${callId}/record`, `/api/crm/contacts/${L['bek-own'].contactId}`, `/api/crm/contacts/${L['bek-own'].contactId}/activities`]) {
    assert.equal((await g.get(url)).statusCode, 404, url)
  }
  assert.equal((await g.patch(`/api/crm/leads/${id}`, { title: 'x' })).statusCode, 404)
  assert.equal((await g.post(`/api/crm/leads/${id}/notes`, { body: 'x' })).statusCode, 404)
  assert.equal((await g.delete(`/api/crm/files/${fileId}`)).statusCode, 404)
  assert.equal((await g.post('/api/crm/tasks', { leadId: id, text: 'x', dueAt: '2030-01-01' })).statusCode, 404)
  assert.equal((await g.patch(`/api/crm/contacts/${L['bek-own'].contactId}`, { name: 'x' })).statusCode, 404)
  assert.equal((await g.post(`/api/crm/contacts/${L['gul-own'].contactId}/merge`, { ids: [L['bek-own'].contactId] })).statusCode, 404)
  assert.equal((await g.post('/api/crm/leads/bulk', { ids: [id], action: 'addTags', value: ['x'] })).json().updated, 0)

  for (const q of ['901000002', 'bek-own']) {
    assert.deepEqual(await ids('gul', `/api/crm/leads?q=${q}`), [])
    assert.equal((await g.get(`/api/crm/contacts?q=${q}`)).json().total, 0)
    assert.equal((await g.get(`/api/crm/leads/ids?q=${q}`)).json().length, 0)
    const board = (await g.get(`/api/crm/board?pipelineId=${pipeline.id}&q=${q}`)).json()
    assert.equal(board.stages.reduce((n, s) => n + s.count + s.leads.length, 0), 0)
  }
  // a task given to me on that deal: the text, without the deal
  const tasks = (await g.get('/api/crm/tasks?assigneeId=all')).json()
  assert.deepEqual(tasks.map(t => [t.text, t.leadId, t.leadTitle]), [['Помоги Беку', null, null]])
  const bell = (await g.get('/api/notifications')).json().items
  assert.ok(!JSON.stringify(bell).includes('bek-own'))
  assert.deepEqual(bell.filter(i => i.type === 'lead_new').map(i => i.title).sort(), ['free-sam', 'free-tash', 'gul-own', 'nobody'])

  // the manager of the deal and the head do have all that
  assert.deepEqual((await as('bek').get(`/api/crm/activities/${callId}/record`)).json(), { url: 'https://rec.example/1.mp3' })
  assert.equal((await as('rop').get(`/api/crm/files/${fileId}`)).statusCode, 200)
  assert.equal((await as('desk').get(`/api/crm/activities/${callId}/record`)).statusCode, 404, 'no recordings for the front desk')
})

test('reports count only what the person sees', async () => {
  const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)
  const q = `pipelineId=${pipeline.id}&from=${today}&to=${today}`
  assert.equal((await as('gul').get(`/api/crm/analytics/funnel?${q}`)).json().totals.created, 4)
  const i = (await as('gul').get(`/api/crm/analytics/insights?${q}`)).json()
  assert.equal(i.now.openLeads, 4)
  assert.ok(!i.activity.some(a => a.employeeId === 'e-bek'))
  const desk = (await as('desk').get(`/api/crm/analytics/funnel?${q}`)).json()
  assert.deepEqual([desk.totals.created, desk.totals.wonAmount], [4, null])
})

test('taking a free deal is allowed, handing deals out is not', async () => {
  const g = as('gul')
  assert.equal((await g.patch(`/api/crm/leads/${L['free-tash'].id}`, { responsibleId: 'e-bek' })).statusCode, 403)
  assert.equal((await g.patch(`/api/crm/leads/${L['gul-own'].id}`, { responsibleId: 'e-bek' })).statusCode, 403)
  assert.equal((await g.patch(`/api/crm/leads/${L['free-tash'].id}`, { responsibleId: 'e-gul' })).statusCode, 200)
  assert.equal((await as('bek').get(`/api/crm/leads/${L['free-tash'].id}`)).statusCode, 404, 'gone for the others')
  assert.equal((await as('rop').patch(`/api/crm/leads/${L['free-tash'].id}`, { responsibleId: 'e-bek' })).statusCode, 200)
  const { rows } = await ctx.pool.query(`SELECT data->>'userName' AS who FROM audit_log WHERE data->>'collection' = 'crm_leads' ORDER BY created_at`)
  assert.deepEqual(rows.map(r => r.who), ['gul', 'rop'])
})

test('front desk sees no sums, smm neither sums nor phones and only looks', async () => {
  const d = (await as('desk').get(`/api/crm/leads/${L['gul-own'].id}`)).json()
  assert.deepEqual([d.amount, d.contact.phones], [null, ['998901000001']])
  assert.equal((await as('desk').patch(`/api/crm/leads/${L['gul-own'].id}`, { amount: 1 })).statusCode, 403)
  assert.equal((await as('desk').patch(`/api/crm/leads/${L['gul-own'].id}`, { responsibleId: 'e-bek' })).statusCode, 200)
  await owner().patch(`/api/crm/leads/${L['gul-own'].id}`, { responsibleId: 'e-gul' })

  await as('gul').post(`/api/crm/leads/${L['gul-own'].id}/notes`, { body: 'Второй номер +998 90 123-45-67' })
  for (const url of [`/api/crm/leads/${L['gul-own'].id}`, '/api/crm/leads', `/api/crm/board?pipelineId=${pipeline.id}`, `/api/crm/leads/${L['gul-own'].id}/activities`,
    `/api/crm/leads/${L['bek-own'].id}/activities`, '/api/crm/contacts', `/api/crm/contacts/${L['gul-own'].contactId}`, `/api/crm/contacts/${L['bek-own'].contactId}/activities`]) {
    const { body, statusCode } = await as('smm').get(url)
    assert.equal(statusCode, 200, url)
    assert.ok(!/90100000|123-45-67|5000000/.test(body), `${url}: ${body.slice(0, 300)}`)
  }
  assert.deepEqual(await ids('smm', '/api/crm/leads?q=901000001'), [], 'nor guess a number by search')
  assert.equal((await as('smm').patch(`/api/crm/leads/${L['nobody'].id}`, { title: 'x' })).statusCode, 403)
  assert.equal((await as('smm').post(`/api/crm/leads/${L['nobody'].id}/notes`, { body: 'x' })).statusCode, 403)
})

test('settings and export by role; export is logged', async () => {
  const code = async (who, method, url, body) => (await as(who)[method](url, body)).statusCode
  assert.equal(await code('rop', 'post', '/api/crm/fields', { entity: 'lead', label: 'A', type: 'text' }), 403)
  assert.equal(await code('dir', 'post', `/api/crm/pipelines/${pipeline.id}/stages`, { name: 'A' }), 403)
  assert.equal(await code('rop', 'post', '/api/crm/loss-reasons', { nameRu: 'Своя причина' }), 201)
  assert.equal(await code('dir', 'post', '/api/crm/loss-reasons', { nameRu: 'Ещё' }), 403)
  for (const who of ['gul', 'desk', 'smm']) assert.equal(await code(who, 'get', '/api/crm/leads/export'), 403)
  const csv = (await as('dir').get('/api/crm/leads/export')).body
  assert.ok(csv.includes('sam-own') && !csv.includes('gul-own'))
  const { rows: [log] } = await ctx.pool.query(`SELECT data FROM audit_log WHERE data->>'description' LIKE 'Выгрузка%'`)
  assert.equal(log.data.userName, 'dir')
})

test('finance looks at «Контроль постоплат» only', async () => {
  await owner().post('/api/crm/mapping', await suggestedPlan(owner()))
  const all = (await owner().get('/api/crm/pipelines')).json()
  const postpay = all.find(p => p.code === 'postpay')
  await owner().post('/api/crm/leads', { title: 'долг', pipelineId: postpay.id, contact: { name: 'Должник', phone: '901000009' } })
  assert.deepEqual((await as('fin').get('/api/crm/pipelines')).json().map(p => p.code), ['postpay'])
  assert.deepEqual(await ids('fin'), ['долг'])
  assert.equal((await as('fin').get(`/api/crm/leads/${L['gul-own'].id}`)).statusCode, 404)
  assert.equal((await as('fin').patch(`/api/crm/leads/${L['gul-own'].id}`, { title: 'x' })).statusCode, 403)
  assert.equal((await as('teacher').get('/api/crm/leads')).statusCode, 403)
})

test('live CRM events reach CRM roles, not teachers', () => {
  const tables = (role) => [...ctx.app.realtime.allowedTables({ role }, ['crm_leads', 'amo'])]
  assert.deepEqual(tables('sales'), ['crm_leads', 'amo'])
  assert.deepEqual(tables('teacher'), ['amo'])
  assert.deepEqual(tables('student'), [])
})

test('a colleague’s client: refused without saying whose, and a hand-over can be asked for', async () => {
  const g = as('gul')
  for (const res of [
    await g.post('/api/crm/leads', { contact: { name: 'Кто-то', phone: '+998 90 100 00 02' } }),
    await g.post('/api/crm/contacts', { name: 'Кто-то', phone: '901000002' }),
    await g.patch(`/api/crm/contacts/${L['gul-own'].contactId}`, { phones: ['901000001', '901000002'] }),
  ]) {
    assert.equal(res.statusCode, 409, res.body)
    assert.deepEqual(res.json(), { error: 'Клиент уже в работе у другого менеджера' })
  }
  for (let i = 0; i < 2; i++) assert.equal((await g.post('/api/crm/leads/request-transfer', { phone: '90 100 00 02', comment: 'моя подруга' })).statusCode, 201)
  const asked = (await as('bek').get('/api/crm/tasks')).json().filter(t => t.createdBy === 'e-gul')
  assert.deepEqual(asked.map(t => [t.text, t.leadId]), [['gul просит передать клиента: моя подруга', L['bek-own'].id]])
  assert.equal((await g.post('/api/crm/leads/request-transfer', { phone: '901000001' })).statusCode, 400)
})

const publicLead = (payload) => ctx.app.inject({ method: 'POST', url: '/api/public/leads?tenantId=school-a', payload })
const dealsOf = async (phone) => (await owner().get(`/api/crm/leads?q=${phone}`)).json()

test('off by default: a repeat request makes a second deal, but never a second contact', async () => {
  const res = await Promise.all([1, 2].map(() => publicLead({ name: 'Дубль', phone: '907000001' })))
  assert.deepEqual(res.map(r => r.statusCode), [201, 201])
  const { items } = await dealsOf('907000001')
  assert.equal(items.length, 2)
  assert.equal(new Set(items.map(l => l.contactId)).size, 1)
})

test('on: simultaneous requests with one phone make one deal', async () => {
  await owner().patch('/api/crm/settings', { dedupe: true })
  await Promise.all(Array.from({ length: 6 }, (_, i) => tx(ctx.pool, c =>
    createLead(c, 'school-a', { source: 'landing', contact: { name: 'Один', phone: '907000002' }, note: `заявка ${i}` }))))
  const { items } = await dealsOf('907000002')
  assert.equal(items.length, 1)
  const log = (await owner().get(`/api/crm/leads/${items[0].id}/activities`)).json()
  assert.equal(log.filter(a => a.meta?.repeat).length, 5, 'the others are in its history')

  // typed in by hand: the open deal comes back
  const res = await owner().post('/api/crm/leads', { contact: { name: 'Один', phone: '+998 90 700 00 02' }, note: 'позвонил сам', courseId: 'c1' })
  assert.deepEqual([res.statusCode, res.json().existing, res.json().id, res.json().courseId], [200, true, items[0].id, 'c1'])

  // closed → a new request is a new deal; the closed one can't be reopened beside it
  const p = (await owner().get('/api/crm/pipelines')).json().find(x => x.code === 'sales')
  const st = (c) => p.stages.find(s => s.code === c).id
  await owner().patch(`/api/crm/leads/${items[0].id}`, { stageId: st('lost'), lossReason: 'Дорого' })
  assert.equal((await owner().post('/api/crm/leads', { contact: { name: 'Один', phone: '907000002' } })).statusCode, 201)
  assert.equal((await owner().patch(`/api/crm/leads/${items[0].id}`, { stageId: st('new') })).statusCode, 400)
})
