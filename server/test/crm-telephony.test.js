import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import pg from 'pg'
import { setup } from './helpers.js'
import { storeCalls as store, syncCalls, syncTenantCalls, eventToken, createCallCatcher } from '../src/crm/telephony.js'
import { clientPhone, logAmoCall, adoptCalls } from '../src/crm/calls.js'
import { erase } from '../src/crm/erase.js'
import { tx } from '../src/db.js'
import { fromHistory, event } from '../src/crm/pbx/onlinepbx.js'
import { schoolPbx } from '../src/crm/pbx/index.js'

const ctx = setup({ env: { API_DOMAIN: 'api.test' } })
const sales = () => ctx.as('sales')
const owner = () => ctx.as('owner')
const T0 = Math.floor(Date.parse('2026-10-27T06:00:00Z') / 1000)
const NOW = () => Math.floor(Date.now() / 1000)
const T = 'school-a'
let lead

const call = (o) => ({
  uuid: o.uuid, start_stamp: o.at ?? T0, accountcode: o.dir === 'out' ? 'outbound' : 'inbound',
  caller_id_number: o.dir === 'out' ? o.ext : o.phone, destination_number: o.dir === 'out' ? o.phone : o.ext,
  duration: o.talk ? o.talk + 5 : 20, user_talk_time: o.talk || 0, events: [],
})
const storeCalls = (pool, tenantId, raw, opts) => store(pool, tenantId, 'onlinepbx', raw.map(fromHistory).filter(Boolean), opts)
const rule = (key, body) => owner().patch(`/api/crm/settings/rules/${key}`, body)
const row = async (uuid) => (await ctx.pool.query('SELECT * FROM crm_calls WHERE external_id = $1', [uuid])).rows[0]

// OnlinePBX and the place where it keeps recordings
const pbx = { asked: [], history: [], dialOk: true }
const realFetch = globalThis.fetch
before(() => {
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url)
    if (u.includes('127.0.0.1') || u.includes('localhost')) return realFetch(url, init)
    const body = Object.fromEntries(new URLSearchParams(String(init.body || '')))
    pbx.asked.push({ url: u, body })
    const json = (x) => new Response(JSON.stringify(x), { status: 200 })
    if (u.endsWith('/auth.json')) return json({ status: '1', data: { key_id: 'i', key: 'k' } })
    if (u.endsWith('/call/now.json')) return json(pbx.dialOk ? { status: '1', data: { uuid: 'x' } } : { status: '0', comment: 'занято' })
    if (body.download) return json({ status: '1', data: pbx.recordUrl || 'https://8.8.8.8/rec.mp3' })
    if (u.includes('/mongo_history/')) return json({ status: '1', data: pbx.history })
    return new Response('SOUND', { status: 200, headers: { 'content-type': 'audio/mpeg' } })
  }
})
after(() => { globalThis.fetch = realFetch })

test('client number of a call', () => {
  assert.equal(clientPhone('+998 90 777 66 55'), '998907776655')
  assert.equal(clientPhone('907776655'), '998907776655')
  assert.equal(clientPhone('101'), null) // internal
  assert.equal(fromHistory({ accountcode: 'local', caller_id_number: '101', destination_number: '102' }), null)
  const c = fromHistory(call({ uuid: 'x', phone: '998907776655', ext: '101', talk: 95 }))
  assert.deepEqual([c.direction, c.status, c.waitSec, c.talkSec, c.recordingKey, c.endedAt.getTime() - c.startedAt.getTime()], ['in', 'answered', 5, 95, 'x', 100_000])
})

test('calls land in the client\'s deal; the manager comes from the extension', async () => {
  await ctx.pool.query(`UPDATE employees SET data = data || '{"pbxExt": "101"}' WHERE id = 'e-sales'`)
  lead = (await sales().post('/api/crm/leads', { contact: { name: 'Мадина', phone: '+998 90 777 66 55' } })).json()

  const stats = await storeCalls(ctx.pool, T, [
    call({ uuid: 'c1', phone: '998907776655', ext: '101', talk: 95 }),
    call({ uuid: 'c2', dir: 'out', phone: '907776655', ext: '101', talk: 0, at: T0 + 600 }),
    call({ uuid: 'c3', phone: '998935550000', ext: '101', talk: 30 }), // unknown number, auto leads off
    call({ uuid: 'c4', phone: '102', ext: '101' }),                     // internal
  ])
  assert.deepEqual(stats, { calls: 4, stored: 2, skipped: 2, leadsCreated: 0 })

  const acts = (await sales().get(`/api/crm/leads/${lead.id}/activities`)).json().filter(a => a.type === 'call')
  const inbound = acts.find(a => a.meta.uuid === 'c1')
  assert.deepEqual([inbound.direction, inbound.authorId, inbound.meta.duration, inbound.meta.answered, inbound.body], ['in', 'e-sales', 95, true, null])
  const outbound = acts.find(a => a.meta.answered === false)
  assert.deepEqual([outbound.direction, outbound.body, outbound.createdAt], ['out', 'Не дозвонились', new Date((T0 + 600) * 1000).toISOString()])
  // an outgoing touch by the manager counts as the first response
  assert.equal((await sales().get(`/api/crm/leads/${lead.id}`)).json().firstResponseAt, new Date((T0 + 600) * 1000).toISOString())
  // in the log: the call, its line in the timeline; the rule is off — nobody's number is not kept
  const k = await row('c1')
  assert.deepEqual([k.status, k.phone, k.employee_id, k.lead_id, k.talk_sec, k.activity_id], ['answered', '998907776655', 'e-sales', lead.id, 95, inbound.id])
  assert.equal(await row('c3'), undefined)

  // the same calls again: nothing doubles
  const again = await storeCalls(ctx.pool, T, [call({ uuid: 'c1', phone: '998907776655', ext: '101', talk: 95 })])
  assert.equal(again.stored, 0)
})

test('an unknown incoming number becomes a deal in «Неразобранное» when the school wants it', async () => {
  const stats = await storeCalls(ctx.pool, T, [call({ uuid: 'c5', phone: '998935550000', ext: '101', talk: 0 })], { autoLeads: true })
  assert.equal(stats.leadsCreated, 1)
  const { items } = (await sales().get('/api/crm/leads?source=call')).json()
  assert.equal(items.length, 1)
  assert.equal(items[0].title, 'Звонок +998935550000')
  assert.equal(items[0].responsibleId, 'e-sales')
  const pipeline = (await sales().get('/api/crm/pipelines')).json()[0]
  assert.equal(items[0].stageId, pipeline.stages.find(s => s.isInbox).id)
  const missed = (await sales().get(`/api/crm/leads/${items[0].id}/activities`)).json().filter(a => a.type === 'call')
  assert.deepEqual(missed.map(a => a.body), ['Пропущенный'])
  assert.equal((await row('c5')).lead_id, items[0].id)
})

test('sync windows: first the last day, then from the previous sync with an overlap', async () => {
  const windows = []
  const pbx = { name: 'onlinepbx', cfg: {}, history: async (cfg, from, to) => { windows.push([from, to]); return [] } }
  const now = new Date('2026-10-27T10:00:00Z')
  await syncCalls(ctx.pool, T, { pbx, now })
  await syncCalls(ctx.pool, T, { pbx, now: new Date('2026-10-27T10:05:00Z') })
  const nowTs = now.getTime() / 1000
  assert.deepEqual(windows[0], [nowTs - 86400 - 3 * 3600, nowTs])
  assert.deepEqual(windows[1], [nowTs - 600 - 3 * 3600, nowTs + 300])
})

test('with the rule off: the old link to a recording works, the log is closed, nothing is new', async () => {
  const { rows: [a] } = await ctx.pool.query(
    `INSERT INTO crm_activities (tenant_id, lead_id, type, direction, meta) VALUES ('school-a', $1, 'call', 'in', '{"link": "https://rec.example/1.mp3"}') RETURNING id`, [lead.id]
  )
  assert.deepEqual((await sales().get(`/api/crm/activities/${a.id}/record`)).json(), { url: 'https://rec.example/1.mp3' })
  const { rows: [b] } = await ctx.pool.query(
    `INSERT INTO crm_activities (tenant_id, lead_id, type, direction, meta) VALUES ('school-a', $1, 'call', 'in', '{}') RETURNING id`, [lead.id]
  )
  assert.equal((await sales().get(`/api/crm/activities/${b.id}/record`)).statusCode, 404)
  assert.equal((await ctx.as('otherOwner').get(`/api/crm/activities/${a.id}/record`)).statusCode, 404)
  assert.equal((await sales().post('/api/crm/calls/sync', {})).statusCode, 403)
  assert.equal((await owner().post('/api/crm/calls/sync', {})).statusCode, 400) // not configured
  for (const path of ['calls', 'calls/counts', 'calls/live', 'calls/summary', `activities/${a.id}/recording`]) assert.equal((await owner().get(`/api/crm/${path}`)).statusCode, 403, path)
  assert.equal((await owner().get('/api/crm/calls/setup')).json().connected, false)
  await ctx.pool.query(`INSERT INTO tenant_integrations (id, tenant_id, data) VALUES ('school-a', 'school-a', $1)`, [{ onpbx: { domain: 'pbx1.onpbx.ru', apiKey: 'key' } }])
})

test('turned on: unknown numbers of the last week are fetched, missed ones set a task for the number', async () => {
  await rule('missed_calls', { enabled: true })
  await ctx.pool.query(`UPDATE crm_rules SET params = params || '{"since": "2026-01-01T00:00:00Z"}' WHERE key = 'missed_calls'`)
  await rule('calls', { enabled: true })
  await ctx.pool.query(`UPDATE scheduled_runs SET last_date = $1 WHERE name = 'onpbx-sync:school-a'`, [new Date(Date.now() - 60_000).toISOString()])
  pbx.asked = []
  pbx.history = [call({ uuid: 'n1', phone: '998971112233', ext: '101', at: NOW() - 3000 }), call({ uuid: 'n2', phone: '998971112233', ext: '101', at: NOW() - 2000 })]
  const stats = (await owner().post('/api/crm/calls/sync', {})).json()
  assert.equal(stats.stored, 2)
  const asked = pbx.asked.filter(a => a.url.includes('mongo_history'))
  assert.ok(Math.abs(Number(asked[0].body.start_stamp_from) - (NOW() - 7 * 86400)) < 5)

  const tasks = async () => (await ctx.pool.query(`SELECT * FROM crm_tasks WHERE system_key LIKE 'missed:%' ORDER BY created_at DESC`)).rows
  let [task] = await tasks()
  assert.deepEqual([task.text, task.contact_id, task.assignee_id, (await tasks()).length], ['Перезвонить: пропущенный звонок с номера +998971112233 (2)', null, 'e-owner', 1])

  // one line per number, with how many times they called
  const todo = (await sales().get('/api/crm/calls?tab=todo')).json().items
  assert.deepEqual(todo.map(c => [c.phone, c.times, c.contact]), [['998971112233', 2, null]])
  assert.deepEqual((await sales().get('/api/crm/calls/counts')).json(), { todo: 1 })

  // a deal made for the number takes its calls and the task along
  const deal = (await sales().post('/api/crm/leads', { contact: { name: 'Дилшод', phone: '971112233' }, source: 'call' })).json()
  const lines = (await sales().get(`/api/crm/leads/${deal.id}/activities`)).json().filter(a => a.type === 'call')
  assert.equal(lines.length, 2)
  ;[task] = await tasks()
  assert.deepEqual([task.contact_id, task.lead_id, (await row('n1')).lead_id], [deal.contactId, deal.id, deal.id])

  // they called back and talked: the task is closed, the number leaves the list
  await storeCalls(ctx.pool, T, [call({ uuid: 'n3', dir: 'out', phone: '998971112233', ext: '101', talk: 40, at: NOW() - 1500 })])
  ;[task] = await tasks()
  assert.ok(task.done_at)
  assert.deepEqual((await sales().get('/api/crm/calls/counts')).json(), { todo: 0 })
  const missed = (await sales().get('/api/crm/calls?tab=missed&q=97111')).json().items
  assert.deepEqual(missed.map(c => [c.back.reached, c.back.byClient, c.back.employeeId]), [[true, false, 'e-sales'], [true, false, 'e-sales']])
})

test('the list: filters, pages, the numbers of a period', async () => {
  await storeCalls(ctx.pool, T, Array.from({ length: 60 }, (_, i) => call({ uuid: `p${i}`, dir: i % 2 ? 'out' : 'in', phone: '998907776655', ext: '101', talk: i % 3 ? 20 : 0, at: T0 + 100_000 + i * 60 })))
  const first = (await sales().get('/api/crm/calls?from=2026-10-28&to=2026-10-28')).json()
  assert.equal(first.items.length, 50)
  const second = (await sales().get(`/api/crm/calls?from=2026-10-28&to=2026-10-28&before=${encodeURIComponent(first.next)}`)).json()
  assert.deepEqual([second.items.length, second.next], [10, null])
  assert.equal(new Set([...first.items, ...second.items].map(c => c.id)).size, 60)
  assert.equal((await sales().get('/api/crm/calls?from=2026-10-28&to=2026-10-28&direction=out')).json().items.length, 30)
  assert.ok((await sales().get(`/api/crm/calls?q=${encodeURIComponent('мади')}`)).json().items.every(c => c.contact.name === 'Мадина'))
  const sum = (await sales().get('/api/crm/calls/summary?from=2026-10-28&to=2026-10-28')).json()
  assert.deepEqual([sum.incoming, sum.missed, sum.outgoing, sum.reached, sum.calledBack, sum.inTime, sum.talkSec], [30, 10, 30, 20, 10, 10, 800])
  assert.equal((await sales().get('/api/crm/calls?before=x')).statusCode, 400)
  assert.equal((await sales().get('/api/crm/calls/summary?from=2026-01-01&to=2026-12-01')).statusCode, 400)
  assert.equal((await ctx.as('otherOwner').get('/api/crm/calls')).statusCode, 403) // the rule is off there
  assert.equal((await ctx.as('teacher').get('/api/crm/calls')).statusCode, 403)
})

test('events: an address with a secret; the call is shown while it goes on, its result comes from the history', async () => {
  const { cfg } = await schoolPbx(T)
  const setup = (await owner().get('/api/crm/calls/setup')).json()
  const path = `/api/pbx/onlinepbx/school-a/${eventToken(ctx.config, T, cfg)}`
  assert.equal(setup.eventUrl, `https://api.test${path}`)
  assert.equal((await sales().get('/api/crm/calls/setup')).statusCode, 403)
  const post = (fields, url = path) => ctx.app.inject({ method: 'POST', url, payload: new URLSearchParams({ domain: 'pbx1.onpbx.ru', ...fields }).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
  const ring = { event: 'call_start', direction: 'inbound', uuid: 'live1', caller: '998907776655', callee: '998712000000', date: String(NOW()) }

  assert.equal((await post(ring, '/api/pbx/onlinepbx/school-a/wrong')).statusCode, 403)
  assert.equal((await post(ring, path.replace('school-a', 'school-b'))).statusCode, 403)
  assert.equal((await post({ ...ring, domain: 'other.onpbx.ru' })).statusCode, 403)
  assert.equal(await row('live1'), undefined)

  assert.equal((await post(ring)).statusCode, 200)
  await post({ ...ring, event: 'call_user_start', callee: '101' })
  let [live] = (await sales().get('/api/crm/calls/live')).json()
  assert.deepEqual([live.status, live.employeeId, live.contact.name, live.lead.id], ['ringing', 'e-sales', 'Мадина', lead.id])
  await post({ ...ring, event: 'call_answered', callee: '101' })
  await post({ ...ring, event: 'call_user_start', callee: '102' }) // came late
  ;[live] = (await sales().get('/api/crm/calls/live')).json()
  assert.deepEqual([live.status, live.employeeId], ['talking', 'e-sales'])
  assert.ok(!(await sales().get('/api/crm/calls')).json().items.some(c => c.id === live.id)) // not over yet
  const before = (await sales().get(`/api/crm/leads/${lead.id}/activities?limit=200`)).json().filter(a => a.type === 'call').length

  const asked = []
  ctx.app.calls.ended = (t) => asked.push(t)
  await post({ event: 'call_end', uuid: 'live1', direction: 'inbound', call_duration: '30', dialog_duration: '25' })
  assert.deepEqual(asked, [T])
  assert.deepEqual((await sales().get('/api/crm/calls/live')).json(), [])
  pbx.history = [call({ uuid: 'live1', phone: '998907776655', ext: '101', talk: 25, at: NOW() - 30 })]
  assert.equal((await syncTenantCalls(ctx.pool, T)).stored, 1)
  const done = await row('live1')
  assert.deepEqual([done.status, done.talk_sec, done.recording_key], ['answered', 25, 'live1'])
  assert.equal((await sales().get(`/api/crm/leads/${lead.id}/activities?limit=200`)).json().filter(a => a.type === 'call').length, before + 1)
  await post(ring) // repeated by OnlinePBX
  assert.equal((await row('live1')).status, 'answered')

  // «Тест» in the cabinet; an event whose call never shows up in the history is forgotten
  assert.equal((await post({ event: 'test' })).statusCode, 200)
  assert.ok((await owner().get('/api/crm/calls/setup')).json().eventAt)
  await post({ ...ring, uuid: 'lost' })
  await ctx.pool.query(`UPDATE crm_calls SET ended_at = now() - interval '1 hour' WHERE external_id = 'lost'`)
  await syncTenantCalls(ctx.pool, T)
  assert.equal(await row('lost'), undefined)

  await rule('calls', { enabled: false })
  assert.equal((await post({ ...ring, uuid: 'off1' })).statusCode, 200)
  assert.equal(await row('off1'), undefined)
  await rule('calls', { enabled: true })
  assert.equal(event({ event: 'call_start', uuid: 'z', direction: 'local', caller: '101', callee: '102' }), null)
})

test('two events of one call at once make one row', async () => {
  const { cfg } = await schoolPbx(T)
  const url = `/api/pbx/onlinepbx/school-a/${eventToken(ctx.config, T, cfg)}`
  const post = (name) => ctx.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ domain: 'pbx1.onpbx.ru', event: name, direction: 'inbound', uuid: 'race', caller: '998907776655', callee: '101', date: String(NOW()) }).toString() })
  const codes = (await Promise.all(['call_start', 'call_user_start', 'call_answered', 'call_start', 'call_user_start'].map(post))).map(r => r.statusCode)
  assert.deepEqual(codes, [200, 200, 200, 200, 200])
  const { rows } = await ctx.pool.query(`SELECT status FROM crm_calls WHERE external_id = 'race'`)
  assert.deepEqual(rows, [{ status: 'talking' }])
  await ctx.pool.query(`DELETE FROM crm_calls WHERE external_id = 'race'`)
})

test('after calls end the history is read once for all of them', async () => {
  pbx.asked = []
  const catcher = createCallCatcher({ pool: ctx.pool, log: { warn: () => {} }, delays: [20] })
  for (let i = 0; i < 5; i++) catcher.ended(T)
  await new Promise(r => setTimeout(r, 300))
  catcher.stop()
  assert.equal(pbx.asked.filter(a => a.url.includes('mongo_history')).length, 1)
})

test('recordings: the sound goes through the server, rights are checked, each listening is written down', async () => {
  const id = (await row('live1')).id
  const res = await sales().get(`/api/crm/calls/${id}/recording`)
  assert.deepEqual([res.statusCode, res.headers['content-type'], res.body], [200, 'audio/mpeg', 'SOUND'])
  const log = async () => (await ctx.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE data->>'description' = 'Прослушана запись звонка'`)).rows[0].n
  const n = await log()
  assert.ok(n >= 1)
  const line = (await row('live1')).activity_id
  assert.equal((await sales().get(`/api/crm/activities/${line}/recording`)).body, 'SOUND')
  assert.equal(await log(), n + 1)
  assert.equal((await sales().get(`/api/crm/activities/${line}/record`)).statusCode, 409) // no direct links any more
  assert.equal((await sales().get(`/api/crm/calls/${(await row('c2')).id}/recording`)).statusCode, 404) // nobody answered

  // never an address inside our own network
  pbx.recordUrl = 'https://127.0.0.1:5432/x'
  assert.equal((await sales().get(`/api/crm/calls/${id}/recording`)).statusCode, 404)
  pbx.recordUrl = null

  // somebody else's call and deal: not found by either address, and not in the list
  await ctx.pool.query(`INSERT INTO crm_rules (tenant_id, key, enabled) VALUES ('school-a', 'access', true) ON CONFLICT (tenant_id, key) DO UPDATE SET enabled = true`)
  await ctx.pool.query(`UPDATE employees SET data = data || '{"branch": "b1"}' WHERE id = 'e-sales'`)
  await ctx.pool.query(`UPDATE crm_calls SET employee_id = 'e-owner' WHERE external_id = 'live1'`)
  await ctx.pool.query(`UPDATE crm_activities SET author_id = 'e-owner' WHERE id = $1`, [line])
  await ctx.pool.query(`UPDATE crm_leads SET responsible_id = 'e-owner' WHERE id = $1`, [lead.id])
  for (const path of [`calls/${id}`, `activities/${line}`]) assert.equal((await sales().get(`/api/crm/${path}/recording`)).statusCode, 404, path)
  assert.ok(!(await sales().get('/api/crm/calls')).json().items.some(c => c.id === id))
  assert.equal((await owner().get(`/api/crm/calls/${id}/recording`)).statusCode, 200)
  // my own call of a colleague's deal: I hear it, the deal stays hidden
  const mine = (await sales().get('/api/crm/calls?q=907776655')).json().items
  assert.ok(mine.length && mine.every(c => c.employeeId === 'e-sales' && c.lead === null))
  for (const [role, code] of [['smm', 403], ['accountant', 403], ['branch_admin', 404]]) {
    await ctx.pool.query(`UPDATE employees SET data = data || $1 WHERE id = 'e-sales'`, [{ role }])
    assert.equal((await sales().get(`/api/crm/calls/${id}/recording`)).statusCode, code, role)
  }
  assert.ok((await sales().get('/api/crm/calls')).json().items.every(c => !c.hasRecord)) // branch_admin
  await ctx.pool.query(`UPDATE employees SET data = (data || '{"role": "sales"}') - 'branch' WHERE id = 'e-sales'`)
  await ctx.pool.query(`UPDATE crm_rules SET enabled = false WHERE key = 'access'`)
})

test('timelines do not say where a recording lies', async () => {
  const { rows: [a] } = await ctx.pool.query(
    `INSERT INTO crm_activities (tenant_id, lead_id, contact_id, type, direction, meta) VALUES ('school-a', $1, $2, 'call', 'in', '{"link": "https://rec.example/2.mp3", "uuid": "z", "answered": true}') RETURNING id`, [lead.id, lead.contactId])
  const line = async (path) => (await owner().get(`/api/crm/${path}/activities?limit=200`)).json().find(x => x.id === a.id).meta
  for (const path of [`leads/${lead.id}`, `contacts/${lead.contactId}`]) {
    const meta = await line(path)
    assert.deepEqual([meta.hasRecord, meta.link, meta.uuid], [true, undefined, undefined], path)
  }
  await rule('calls', { enabled: false })
  assert.equal((await line(`leads/${lead.id}`)).link, 'https://rec.example/2.mp3') // as before
  await rule('calls', { enabled: true })
  await ctx.pool.query('DELETE FROM crm_activities WHERE id = $1', [a.id])
})

test('calls of a deal without a contact stay with it, and only its people see them', async () => {
  const { rows: [l] } = await ctx.pool.query(
    `INSERT INTO crm_leads (tenant_id, pipeline_id, stage_id, title, responsible_id) SELECT tenant_id, pipeline_id, stage_id, 'Без контакта', 'e-owner' FROM crm_leads WHERE id = $1 RETURNING id`, [lead.id])
  const { rows: [a] } = await ctx.pool.query(
    `INSERT INTO crm_activities (tenant_id, lead_id, type, direction, amo_key, meta) VALUES ('school-a', $1, 'call', 'in', 'leads-note:77', '{"link": "https://rec.example/3.mp3"}') RETURNING id`, [l.id])
  await logAmoCall(ctx.pool, T, { key: 'leads-note:77', direction: 'in', phone: '998907776655', talkSec: 0, link: 'https://rec.example/3.mp3', employeeId: null, contactId: null, leadId: l.id, at: new Date('2026-05-05T10:00:00Z'), activityId: a.id })
  assert.equal(await adoptCalls(ctx.pool, T), 0)
  assert.equal((await ctx.pool.query(`SELECT count(*)::int AS n FROM crm_activities WHERE amo_key LIKE '%leads-note:77'`)).rows[0].n, 1)
  const k = await row('leads-note:77')
  assert.deepEqual([k.lead_id, k.contact_id], [l.id, null])
  await ctx.pool.query(`UPDATE crm_rules SET enabled = true WHERE key = 'access'`)
  await ctx.pool.query(`UPDATE employees SET data = data || '{"branch": "b1"}' WHERE id = 'e-sales'`)
  const sees = async () => (await sales().get('/api/crm/calls?from=2026-05-05&to=2026-05-05')).json().items.length
  assert.equal(await sees(), 0)
  await ctx.pool.query('UPDATE crm_leads SET deleted_at = now() WHERE id = $1', [l.id])
  assert.equal(await sees(), 0) // a deleted deal does not open it to everybody
  await ctx.pool.query(`UPDATE crm_rules SET enabled = false WHERE key = 'access'`)
  await ctx.pool.query(`UPDATE employees SET data = data - 'branch' WHERE id = 'e-sales'`)
})

test('a long call, a deal made during the call, a note of amoCRM about the same call', async () => {
  // started 25 minutes ago, ended a minute ago; read a few minutes ago, when it was still going on
  const long = { ...call({ uuid: 'long', phone: '998907776655', ext: '101', talk: 1440, at: NOW() - 1500 }) }
  const source = { name: 'onlinepbx', cfg: {}, history: async (cfg, from) => [long, call({ uuid: 'older', phone: '998907776655', ext: '101', talk: 5, at: NOW() - 3000 })].filter(c => c.start_stamp >= from).map(fromHistory) }
  await ctx.pool.query(`UPDATE scheduled_runs SET last_date = $1 WHERE name = 'onpbx-sync:school-a'`, [new Date(Date.now() - 300_000).toISOString()])
  await ctx.pool.query(`UPDATE crm_rules SET params = params || '{"since": "2026-01-01T00:00:00Z"}' WHERE key = 'calls'`)
  assert.equal((await syncCalls(ctx.pool, T, { pbx: source })).stored, 1)
  assert.equal((await row('long')).talk_sec, 1440)
  assert.equal(await row('older'), undefined) // it ended long before the last reading

  const contact = (await sales().post('/api/crm/contacts', { name: 'Нилуфар', phones: ['998944445566'] })).json()
  await ctx.pool.query(`INSERT INTO crm_calls (tenant_id, provider, external_id, direction, status, phone, contact_id, started_at) VALUES ('school-a', 'onlinepbx', 'mid', 'in', 'talking', '998944445566', $1, now())`, [contact.id])
  const deal = (await sales().post('/api/crm/leads', { contactId: contact.id, title: 'Во время разговора' })).json()
  await storeCalls(ctx.pool, T, [call({ uuid: 'mid', phone: '998944445566', ext: '101', talk: 60, at: NOW() - 100 })])
  assert.equal((await row('mid')).lead_id, deal.id)

  await logAmoCall(ctx.pool, T, { key: 'contacts-note:9', direction: 'in', phone: '998944445566', talkSec: 41, link: null, employeeId: null, contactId: contact.id, leadId: null, at: new Date((NOW() - 500) * 1000), activityId: null })
  await storeCalls(ctx.pool, T, [call({ uuid: 'twin', phone: '998944445566', ext: '101', talk: 40, at: NOW() - 560 })])
  assert.equal(await row('contacts-note:9'), undefined)
  assert.ok(await row('twin'))
})

test('the task to call back closes whichever number they talked by; an erased person does not return', async () => {
  await storeCalls(ctx.pool, T, [call({ uuid: 'e1', phone: '998911110001', ext: '101', at: NOW() - 300 })])
  const contact = (await sales().post('/api/crm/contacts', { name: 'Саида', phones: ['998911110001', '998911110002'] })).json()
  const open = async () => (await ctx.pool.query(`SELECT text FROM crm_tasks WHERE contact_id = $1 AND done_at IS NULL`, [contact.id])).rows.map(t => t.text)
  assert.equal((await open()).length, 1)
  await storeCalls(ctx.pool, T, [call({ uuid: 'e2', phone: '998911110002', ext: '101', at: NOW() - 200 })])
  assert.deepEqual(await open(), ['Перезвонить: пропущенный звонок (2)'])
  await storeCalls(ctx.pool, T, [call({ uuid: 'e3', dir: 'out', phone: '998911110002', ext: '101', talk: 30, at: NOW() - 100 })])
  assert.deepEqual(await open(), [])

  await tx(ctx.pool, db => erase(db, T, [{ kind: 'contact', id: contact.id }], { name: 'x', employeeId: 'e-owner' }))
  const again = await storeCalls(ctx.pool, T, ['e1', 'e2', 'e3'].map((uuid, i) => call({ uuid, phone: `99891111000${i ? 2 : 1}`, ext: '101', at: NOW() - 300 })), { autoLeads: true })
  assert.deepEqual([again.stored, again.leadsCreated], [0, 0])
  assert.equal(await row('e1'), undefined)
})

test('calling from the CRM: only when turned on, only Uzbek numbers, from my own extension', async () => {
  const dial = (phone, who = sales()) => who.post('/api/crm/calls/dial', { phone })
  assert.equal((await dial('998907776655')).statusCode, 400)
  await rule('calls', { params: { dial: true } })
  pbx.asked = []
  assert.equal((await dial('+7 911 123 45 67')).statusCode, 400)
  assert.equal((await dial('998907776655', owner())).statusCode, 400) // no extension
  assert.equal(pbx.asked.length, 0)
  assert.equal((await dial('90 777 66 55')).statusCode, 200)
  const order = pbx.asked.find(a => a.url.endsWith('/call/now.json'))
  assert.deepEqual([order.url, order.body], ['https://api2.onlinepbx.ru/pbx1.onpbx.ru/call/now.json', { from: '101', to: '998907776655' }])
  pbx.dialOk = false
  const failed = await dial('998907776655')
  assert.equal(failed.statusCode, 502)
})

test('the move of earlier calls: each one once, twins from amoCRM left out', async () => {
  const sql = await readFile(new URL('../migrations/016_calls.sql', import.meta.url), 'utf8')
  const db = new pg.Client({ connectionString: ctx.config.databaseUrl })
  await db.connect()
  await db.query('BEGIN')
  const counted = (await db.query(`SELECT count(*)::int AS n FROM crm_calls WHERE activity_id IS NOT NULL`)).rows[0].n
  const add = (key, at, meta, direction = 'in') => db.query(
    `INSERT INTO crm_activities (tenant_id, contact_id, type, direction, meta, amo_key, created_at) VALUES ('school-a', $1, 'call', $2, $3, $4, $5)`, [lead.contactId, direction, meta, key, at])
  await add('onpbx:m1', '2026-09-01T10:00:00Z', { phone: '998907776655', duration: 120, waitTime: 7, answered: true, uuid: 'm1', ext: '101' })
  await add('leads-note:1', '2026-09-01T10:02:10Z', { phone: '+998907776655', duration: 120, link: 'https://x/1.mp3' }) // the same call
  await add('leads-note:2', '2026-08-01T10:00:00Z', { phone: '90 777-66-55', duration: 30, link: 'https://x/2.mp3' })
  await add('leads-note:3', '2026-08-02T10:00:00Z', { phone: null, duration: 'мусор' }, 'out')
  await db.query('DROP TABLE crm_calls')
  await db.query(sql)
  const { rows } = await db.query(`SELECT external_id, provider, status, phone, talk_sec, wait_sec, recording_key FROM crm_calls WHERE external_id IN ('m1', 'leads-note:1', 'leads-note:2', 'leads-note:3') ORDER BY external_id`)
  assert.deepEqual(rows.map(r => Object.values(r)), [
    ['leads-note:2', 'amocrm', 'answered', '998907776655', 30, 0, 'https://x/2.mp3'],
    ['leads-note:3', 'amocrm', 'unanswered', '998907776655', 0, 0, null],
    ['m1', 'onlinepbx', 'answered', '998907776655', 120, 7, 'm1'],
  ])
  const { rows: [n] } = await db.query(`SELECT count(*)::int AS n FROM crm_calls`)
  assert.equal(n.n, counted + 3 + 2) // + the two lines this file wrote by hand
  await db.query('ROLLBACK')
  await db.end()
})
