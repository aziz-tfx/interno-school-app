import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { setup } from './helpers.js'
import { createChecker, signed } from '../src/crm/pbx/sign.js'
import { callPbx, initOwnPbx, ownPbx, queueOf } from '../src/crm/pbx/own.js'
import { patchPbxConfig } from '../shared/pbxConfig.js'
import { drainErasures } from '../src/crm/outbox.js'
import { erase } from '../src/crm/erase.js'
import { tx } from '../src/db.js'
import { suggestedPlan } from './mapping.js'
import { closeLine, distribute, lineState } from '../src/crm/distribution.js'
import { loadRules } from '../src/crm/rules.js'

const ctx = setup({ env: { API_DOMAIN: 'api.test' } })
const T = 'school-a'
const owner = () => ctx.as('owner'), sales = () => ctx.as('sales')
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// The telephony server: answers only to good signatures, as pbx/bridge does
const pbx = { secret: null, asked: [], answers: {} }
const server = createServer(async (req, res) => {
  const parts = []
  for await (const p of req) parts.push(p)
  const body = Buffer.concat(parts)
  const ok = check(pbx.secret, { method: req.method, path: req.url, headers: req.headers, body })
  pbx.asked.push({ what: `${req.method} ${req.url}`, body, ok })
  const [status, answer] = !ok ? [403, { error: 'нет' }] : pbx.answers[`${req.method} ${req.url}`] || [200, { ok: true }]
  res.writeHead(status).end(Buffer.isBuffer(answer) ? answer : JSON.stringify(answer))
})
const check = createChecker()
let url, code
before(async () => { await new Promise(r => server.listen(0, '127.0.0.1', r)); url = `http://127.0.0.1:${server.address().port}` })
after(() => { server.closeAllConnections(); server.close() })

/** A request the telephony sends us. */
const tell = (method, path, data, secret = code.secret, more = {}) => {
  const full = `/api/pbx/own/${T}${path}`
  const payload = data === undefined ? '' : JSON.stringify(data)
  return ctx.app.inject({ method, url: full, payload, headers: { ...signed(secret, method, full, payload), ...(payload && { 'content-type': 'application/json' }), ...more } })
}
const now = Date.now()
const iso = (ms) => new Date(now + ms).toISOString()
const event = (o) => ({ type: 'call', id: randomUUID(), direction: 'in', status: 'answered', phone: '998901110001', ext: '201', employeeId: 'e-sales', number: '998711234567', lang: 'uz',
  startedAt: iso(-60_000), answeredAt: iso(-50_000), endedAt: iso(-10_000), waitSec: 10, talkSec: 40, recordingKey: null, ...o })
const events = async (...list) => { const r = await tell('POST', '/events', { events: list }); assert.equal(r.statusCode, 200); return r }
const row = async (id) => (await ctx.pool.query(`SELECT * FROM crm_calls WHERE provider = 'own' AND external_id = $1`, [id])).rows[0]
const rule = (key, body) => owner().patch(`/api/crm/settings/rules/${key}`, body)

test('both sides have the same way to sign', async () => {
  const [a, b] = await Promise.all(['../src/crm/pbx/sign.js', '../../pbx/bridge/src/sign.js'].map(f => readFile(new URL(f, import.meta.url), 'utf8')))
  assert.equal(a, b)
  const once = createChecker(), headers = signed('s', 'POST', '/x?a=1', '{}')
  const req = { method: 'POST', path: '/x?a=1', headers, body: '{}' }
  assert.equal(once('s', { ...req, body: '{"a":1}' }), false)
  assert.equal(once('s', { ...req, path: '/x?a=2' }), false)
  assert.equal(once('other', req), false)
  assert.equal(once('s', req, Date.now() + 6 * 60_000), false)
  assert.equal(once('s', req), true)
  assert.equal(once('s', req), false) // once
})

test('settings are checked', () => {
  const c = patchPbxConfig({}, { numbers: [{ number: '+998 71 123-45-67', branchId: 'b1' }], people: { a: { ext: '201', mobile: '901234567' } }, allow: ['+7 9*', '+7 9*'] })
  assert.deepEqual([c.numbers[0].number, c.main, c.people.a.mobile, c.allow], ['998711234567', '998711234567', '998901234567', ['79*']])
  for (const bad of [{ numbers: [{ number: '12' }] }, { numbers: [{ number: '711234567' }, { number: '998711234567' }] }, { people: { a: { ext: '101' } } },
    { people: { a: { ext: '201' }, b: { ext: '201' } } }, { holidays: ['8 марта'] }, { allow: ['*'] }, { limits: { minutes: -1 } }, { limits: { cost: 1000 } }, { firstSec: 1 },
    { numbers: [{ number: '711234567', hours: { days: { 1: { start: '18:00', end: '09:00' } } } }] }]) assert.throws(() => patchPbxConfig({}, bad), Error, JSON.stringify(bad))
})

test('only the owner connects the server; the rule needs «Звонки» and a server', async () => {
  assert.equal((await sales().post('/api/crm/phone/setup/connect', { url })).statusCode, 403)
  assert.equal((await sales().get('/api/crm/phone/setup')).statusCode, 403)
  assert.match((await rule('own_pbx', { enabled: true })).json().error, /Звонки/)
  await rule('calls', { enabled: true })
  assert.match((await rule('own_pbx', { enabled: true })).json().error, /подключите/)
  assert.deepEqual((await sales().get('/api/crm/phone')).json(), { enabled: false, ext: null, people: [] })

  const made = (await owner().post('/api/crm/phone/setup/connect', { url })).json()
  code = JSON.parse(Buffer.from(made.code, 'base64url').toString())
  assert.deepEqual([code.url, code.school], ['https://api.test', T])
  pbx.secret = code.secret
  // the secret is nowhere in the clear
  const { rows: [stored] } = await ctx.pool.query('SELECT secret FROM crm_pbx')
  assert.ok(!stored.secret.includes(code.secret))
  assert.ok(!JSON.stringify((await owner().get('/api/crm/phone/setup')).json()).includes(code.secret))
  assert.equal((await ctx.pool.query(`SELECT count(*)::int AS n FROM audit_log WHERE data::text LIKE $1`, [`%${code.secret}%`])).rows[0].n, 0)

  const saved = await owner().patch('/api/crm/phone/setup', {
    numbers: [{ number: '711234567', branchId: 'samarkand' }, { number: '712000000', branchId: null }],
    people: { 'e-sales': { ext: '201', mobile: '901234567' }, 'e-owner': { ext: '300' }, stranger: { ext: '400' } }, duty: { all: 'e-sales' }, limits: { minutes: 100 },
  })
  assert.deepEqual(Object.keys(saved.json().config.people), ['e-sales', 'e-owner'])
  assert.equal((await rule('own_pbx', { enabled: true })).json().enabled, true)
})

test('the telephony is let in by its signature only', async () => {
  assert.equal((await tell('GET', '/config')).statusCode, 200)
  assert.equal((await tell('GET', '/config', undefined, 'wrong')).statusCode, 403)
  assert.equal((await ctx.app.inject({ method: 'GET', url: `/api/pbx/own/${T}/config` })).statusCode, 403)
  // the secret of one school doesn't open another
  const other = '/api/pbx/own/school-b/config'
  assert.equal((await ctx.app.inject({ method: 'GET', url: other, headers: signed(code.secret, 'GET', other) })).statusCode, 403)
  // the same request twice
  const path = `/api/pbx/own/${T}/config`, headers = signed(code.secret, 'GET', path)
  assert.deepEqual([(await ctx.app.inject({ url: path, headers })).statusCode, (await ctx.app.inject({ url: path, headers })).statusCode], [200, 403])
})

test('what the telephony works by: people on the line, queues of branches', async () => {
  await ctx.pool.query(`INSERT INTO branches (id, tenant_id, data) VALUES ('b-rand', $1, '{"name": "Самарканд", "slug": "samarkand"}'), ('b-two', $1, '{"name": "Юнусабад", "slug": "bukhara"}')`, [T])
  await ctx.pool.query(`UPDATE employees SET data = data || '{"branch": "b-rand"}' WHERE id = 'e-sales'`)
  let c = (await tell('GET', '/config')).json()
  const q = queueOf('samarkand')
  assert.equal(c.numbers[0].queue, q)
  assert.equal(c.numbers[1].queue, 'all')
  const person = () => c.people.find(p => p.id === 'e-sales')
  assert.deepEqual([person().ext, person().online, person().queues], ['201', false, [q]])
  assert.deepEqual(c.duty, { all: { employeeId: 'e-sales', phone: '998901234567' } })
  assert.equal(c.keepDays, 183)

  // the line works for whoever has a phone, though the distribution is off; a change is told at once
  await sleep(250); pbx.asked.length = 0
  let me = (await sales().post('/api/crm/line', { online: true })).json()
  assert.deepEqual([me.online, me.pause], [true, null])
  await sleep(400)
  assert.ok(pbx.asked.some(a => a.what === 'POST /api/sync' && a.ok))
  c = (await tell('GET', '/config')).json(); assert.equal(person().online, true)
  me = (await sales().post('/api/crm/line', { online: true, pause: 'dnd' })).json()
  c = (await tell('GET', '/config')).json(); assert.deepEqual([me.online, me.pause, person().online], [true, 'dnd', false])
  me = (await sales().post('/api/crm/line', { online: true, pause: 'break' })).json()
  assert.deepEqual([me.online, me.pause], [false, 'break'])
  // the working day is over: the break with it
  await ctx.pool.query(`UPDATE crm_agent_status SET since = now() - interval '9 days' WHERE id = 'e-sales'`)
  await closeLine(ctx.pool, T, await loadRules(ctx.pool, T))
  assert.deepEqual((await lineState(ctx.pool, T, await loadRules(ctx.pool, T))).filter(p => p.id === 'e-sales').map(p => [p.online, p.pause]), [[false, null]])
  // dismissed — no phone
  await ctx.pool.query(`UPDATE employees SET status = 'fired', data = data || '{"status": "fired"}' WHERE id = 'e-sales'`).catch(() => ctx.pool.query(`UPDATE employees SET data = data || '{"status": "fired"}' WHERE id = 'e-sales'`))
  c = (await tell('GET', '/config')).json(); assert.equal(person(), undefined)
  await ctx.pool.query(`UPDATE employees SET data = data || '{"status": "active"}' WHERE id = 'e-sales'`)
})

test('«Не беспокоить» still gets requests, a break does not', async () => {
  await owner().get('/api/crm/pipelines')
  assert.equal((await owner().post('/api/crm/mapping', await suggestedPlan(owner()))).statusCode, 200)
  assert.equal((await rule('distribution', { enabled: true })).statusCode, 200)
  const lead = async (n) => {
    const l = (await owner().post('/api/crm/leads', { contact: { name: `Заявка ${n}`, phone: `99890555000${n}` } })).json()
    await ctx.pool.query(`UPDATE crm_leads SET responsible_id = NULL, stage_id = (SELECT s.id FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id WHERE p.tenant_id = $2 AND p.code = 'sales' AND s.code IN ('inbox','new') LIMIT 1) WHERE id = $1`, [l.id, T])
    return l.id
  }
  const rules = async () => loadRules(ctx.pool, T)
  await sales().post('/api/crm/line', { online: false, pause: 'break' })
  const a = await lead(1)
  assert.equal(await tx(ctx.pool, async db => distribute(db, T, a, await rules())), null)
  await sales().post('/api/crm/line', { online: true, pause: 'dnd' })
  assert.equal((await tx(ctx.pool, async db => distribute(db, T, a, await rules())))?.id, 'e-sales')
  await rule('distribution', { enabled: false })
  // the telephony still needs the line
  assert.equal((await lineState(ctx.pool, T, await rules())).find(p => p.id === 'e-sales').online, true)
  await sales().post('/api/crm/line', { online: true })
})

let lead
test('a client comes to their manager and calls go from the number of their branch', async () => {
  lead = (await sales().post('/api/crm/leads', { contact: { name: 'Мадина', phone: '998901110001' }, branchId: 'b-rand' })).json()
  await ctx.pool.query(`UPDATE crm_leads SET responsible_id = 'e-sales' WHERE id = $1`, [lead.id])
  const route = async (q) => (await tell('POST', '/route', q)).json()
  assert.deepEqual(await route({ direction: 'in', phone: '901110001' }), { employeeId: 'e-sales' })
  assert.deepEqual(await route({ direction: 'in', phone: '998909999999' }), { employeeId: null })
  assert.deepEqual(await route({ direction: 'out', phone: '998901110001', employeeId: 'e-owner' }), { number: '998711234567' })
  assert.deepEqual(await route({ direction: 'out', phone: '998909999999', employeeId: 'e-sales' }), { number: '998711234567' })
  assert.deepEqual(await route({ direction: 'out', phone: '998909999999', employeeId: 'e-owner' }), { number: null })
  assert.deepEqual(await route({}), {})
})

test('a call grows in the log and comes only once, in any order', async () => {
  const id = randomUUID()
  await events(event({ id, status: 'ringing', employeeId: null, ext: null, answeredAt: null, endedAt: null, talkSec: undefined }))
  assert.equal((await row(id)).status, 'ringing')
  await events(event({ id, status: 'talking', endedAt: null }))
  const live = (await owner().get('/api/crm/calls/live')).json()
  assert.deepEqual(live.map(c => [c.status, c.employeeId, c.own, c.number, c.contact.name]), [['talking', 'e-sales', true, '998711234567', 'Мадина']])
  await events(event({ id, recordingKey: id }), event({ id, recordingKey: id }), event({ id, status: 'ringing' }))
  const k = await row(id)
  assert.deepEqual([k.status, k.talk_sec, k.wait_sec, k.lang, k.lead_id, k.employee_id, k.recording_key], ['answered', 40, 10, 'uz', lead.id, 'e-sales', id])
  const acts = (await sales().get(`/api/crm/leads/${lead.id}/activities`)).json().filter(a => a.type === 'call')
  assert.deepEqual(acts.map(a => [a.channel, a.meta.duration, a.meta.hasRecord, a.meta.uuid]), [['own', 40, true, undefined]])
})

test('a bad event does not stop the others; bad data never answers with an error', async () => {
  const id = randomUUID()
  await events(null, { type: 'nobody' }, { type: 'call' }, event({ startedAt: 'вчера' }), event({ id: 'x; drop' }), event({ phone: 'anonymous' }), event({ talkSec: 'много', waitSec: -5, lang: 'de', id }), { type: 'problem', kind: 'x' }, { type: 'expired' })
  assert.deepEqual([(await row(id)).talk_sec, (await row(id)).wait_sec, (await row(id)).lang], [0, 0, null])
  assert.equal((await tell('POST', '/events', { events: 'x' })).statusCode, 200)
})

test('a missed call with a message; an unknown number becomes a deal once', async () => {
  const id = randomUUID(), phone = '998907770001'
  const missed = event({ id, phone, status: 'unanswered', ext: null, employeeId: null, answeredAt: null, talkSec: 0, voicemail: true, recordingKey: id })
  await events(missed, missed)
  const k = await row(id)
  assert.equal(k.voicemail, true)
  const { rows } = await ctx.pool.query('SELECT source FROM crm_leads WHERE contact_id = $1', [k.contact_id])
  assert.deepEqual(rows, [{ source: 'call' }])
  const item = (await owner().get('/api/crm/calls?tab=todo')).json().items.find(c => c.phone === phone)
  assert.deepEqual([item.voicemail, item.hasRecord], [true, true])
})

test('the card of who is calling', async () => {
  const card = (who, phone) => ctx.as(who).get(`/api/crm/phone/card?phone=${phone}`).then(r => r.json())
  const mine = await card('sales', '998901110001')
  assert.deepEqual([mine.contact.name, mine.responsibleId, mine.lead.id], ['Мадина', 'e-sales', lead.id])
  assert.deepEqual(await card('sales', '998900000000'), { contact: null, lead: null })
  // a colleague's client is named while they are calling, the deal stays closed
  assert.equal((await owner().patch('/api/crm/settings', { access: true })).json().access, true)
  const other = (await owner().post('/api/crm/leads', { contact: { name: 'Чужой клиент', phone: '998902220002' } })).json()
  await ctx.pool.query(`UPDATE crm_leads SET responsible_id = 'e-owner' WHERE id = $1`, [other.id])
  assert.equal((await card('sales', '998902220002')).contact, null)
  const id = randomUUID()
  await events(event({ id, phone: '998902220002', status: 'ringing', employeeId: null, ext: null, answeredAt: null, endedAt: null }))
  const seen = await card('sales', '998902220002')
  assert.deepEqual([seen.contact.name, seen.contact.seen, seen.responsibleId, seen.lead], ['Чужой клиент', false, 'e-owner', null])
  await events(event({ id, phone: '998902220002', employeeId: 'e-owner', ext: '300', recordingKey: id }))
  assert.equal((await card('sales', '998902220002')).contact, null)
  // and nobody hears a colleague's recording
  const k = await row(id)
  assert.equal((await sales().get(`/api/crm/calls/${k.id}/recording`)).statusCode, 404)
  await owner().patch('/api/crm/settings', { access: false })
})

test('after the conversation: the outcome, a note and the next task', async () => {
  const id = randomUUID()
  await events(event({ id }))
  const dueAt = iso(86_400_000)
  const done = await sales().post(`/api/crm/phone/calls/${id}/outcome`, { outcome: 'callback', note: 'Думает до завтра', task: { text: 'Перезвонить', dueAt } })
  assert.deepEqual([done.statusCode, done.json().task.leadId, done.json().task.assigneeId], [200, lead.id, 'e-sales'])
  const acts = (await sales().get(`/api/crm/leads/${lead.id}/activities`)).json()
  assert.ok(acts.some(a => a.type === 'note' && a.body === 'Думает до завтра'))
  assert.ok(acts.some(a => a.type === 'call' && a.meta.outcome === 'callback'))
  // a colleague's conversation is not mine to sum up
  assert.equal((await owner().post(`/api/crm/phone/calls/${id}/outcome`, { outcome: 'reached' })).statusCode, 404)
  assert.equal((await sales().post(`/api/crm/phone/calls/${id}/outcome`, { outcome: 'x' })).statusCode, 400)
})

test('a phone for the browser, recordings, listening, pinning', async () => {
  pbx.answers['POST /api/session'] = [200, { ws: 'wss://x', user: 'e201', password: 'p', ice: [] }]
  const session = await sales().post('/api/crm/phone/session', {})
  assert.equal(session.json().user, 'e201')
  assert.equal(session.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(pbx.asked.at(-1).body), { ext: '201' })
  assert.equal((await ctx.as('teacher').post('/api/crm/phone/session', {})).statusCode, 403)
  pbx.answers['GET /api/phones'] = [200, { phones: { 201: 'INUSE', 300: 'NOT_INUSE' }, calls: 1 }]
  assert.deepEqual((await sales().get('/api/crm/phone?states=1')).json(), { enabled: true, ext: '201', listens: false, people: [{ id: 'e-sales', name: 'Гулнора', ext: '201', state: 'busy' }, { id: 'e-owner', name: 'Азиз', ext: '300', state: 'free' }] })

  const id = randomUUID()
  await events(event({ id, status: 'talking', endedAt: null }))
  const k = await row(id)
  pbx.answers['POST /api/spy'] = [200, { dial: 'spy-1' }]
  assert.equal((await sales().post(`/api/crm/calls/${k.id}/listen`, { mode: 'listen' })).statusCode, 403)
  assert.deepEqual((await owner().post(`/api/crm/calls/${k.id}/listen`, { mode: 'whisper' })).json(), { dial: 'spy-1' })
  assert.deepEqual(JSON.parse(pbx.asked.at(-1).body), { callId: id, mode: 'whisper', ext: '300' })
  const { rows: log } = await ctx.pool.query(`SELECT data->>'description' AS d FROM audit_log WHERE data->>'documentId' = $1`, [k.id])
  assert.deepEqual(log.map(x => x.d), ['Руководитель подсказывает сотруднику'])
  await events(event({ id, recordingKey: id }))
  assert.equal((await owner().post(`/api/crm/calls/${k.id}/listen`, { mode: 'listen' })).statusCode, 409)

  pbx.answers[`GET /api/recordings/${id}`] = [409, { error: 'Запись ещё готовится' }]
  assert.deepEqual([(await sales().get(`/api/crm/calls/${k.id}/recording`)).statusCode, (await sales().get(`/api/crm/calls/${k.id}/recording`)).json().error], [409, 'Запись ещё готовится'])
  pbx.answers[`GET /api/recordings/${id}`] = [200, Buffer.from('SOUND')]
  const sound = await sales().get(`/api/crm/calls/${k.id}/recording`)
  assert.deepEqual([sound.statusCode, sound.headers['content-type'], sound.body], [200, 'audio/mpeg', 'SOUND'])
  const { activity_id: act } = await row(id)
  assert.equal((await sales().get(`/api/crm/activities/${act}/recording`)).body, 'SOUND')

  assert.equal((await sales().post(`/api/crm/calls/${k.id}/pin`, { pinned: true })).statusCode, 403)
  assert.deepEqual((await owner().post(`/api/crm/calls/${k.id}/pin`, { pinned: true })).json(), { pinned: true })
  assert.equal((await row(id)).pinned, true)
  // its time is over
  await events({ type: 'expired', ids: [id] })
  assert.equal((await row(id)).recording_key, null)
  assert.equal((await sales().get(`/api/crm/calls/${k.id}/recording`)).statusCode, 404)
})

test('the owner is told about a problem once; the server may be away', async () => {
  const limit = { type: 'problem', kind: 'limit', key: 'limit:2027-01-01', data: { minutes: 100 } }
  await events(limit, limit)
  const { items } = (await owner().get('/api/notifications')).json()
  assert.deepEqual(items.filter(i => i.type === 'pbx_limit').map(i => i.count), [100])
  pbx.secret = 'changed'
  assert.match((await sales().post('/api/crm/phone/session', {})).json().error, /подпись/)
  const health = (await owner().get('/api/crm/phone/setup/health')).json()
  assert.equal(health.ok, false)
  pbx.secret = code.secret
  assert.equal((await owner().get('/api/crm/phone/setup/health')).json().ok, true)
})

test('sounds go to the server; a wrong place is refused', async () => {
  pbx.answers['PUT /api/sounds/greeting_uz'] = [200, { greeting_uz: true }]
  const put = (slot) => ctx.app.inject({ method: 'PUT', url: `/api/crm/phone/setup/sounds/${slot}`, payload: Buffer.from('WAVE'), headers: { authorization: `Bearer ${ctx.tokens.owner}`, 'content-type': 'application/octet-stream' } })
  assert.deepEqual((await put('greeting_uz')).json(), { greeting_uz: true })
  assert.equal(pbx.asked.at(-1).body.toString(), 'WAVE')
  assert.equal((await put('..%2Fhealth')).statusCode, 404)
})

test('erasing a person erases their recordings on the telephony server, and the call never comes back', async () => {
  const phone = '998903330003', id = randomUUID()
  const gone = event({ id, phone, recordingKey: id })
  await events(gone)
  const { contact_id } = await row(id)
  await tx(ctx.pool, db => erase(db, T, [{ kind: 'contact', id: contact_id }], { employeeId: 'e-owner', tenantId: T, role: 'owner' }))
  pbx.asked.length = 0
  const erased = async () => { pbx.asked.length = 0; await drainErasures(ctx.pool, ctx.app.log); return pbx.asked.filter(a => a.what === 'POST /api/recordings/erase').map(a => JSON.parse(a.body)) }
  assert.deepEqual(await erased(), [{ ids: [id] }])
  await events(gone)
  assert.equal(await row(id), undefined)
  // asked for while they were still talking: the recording is told of afterwards
  await erased()
  const live = randomUUID(), p2 = '998903330004'
  await ctx.app.inject({ method: 'POST', url: '/api/crm/leads', payload: { title: 'Клиент', contact: { name: 'Клиент', phone: p2 } }, headers: { authorization: `Bearer ${ctx.tokens.owner}` } })
  await events(event({ id: live, phone: p2, status: 'talking', endedAt: null, talkSec: 0, recordingKey: null }))
  const talk = await row(live)
  assert.ok(talk.contact_id)
  await tx(ctx.pool, db => erase(db, T, [{ kind: 'contact', id: talk.contact_id }], { employeeId: 'e-owner', tenantId: T, role: 'owner' }))
  await erased()
  await events(event({ id: live, phone: p2, status: 'talking', endedAt: null, recordingKey: null }))
  assert.equal(await row(live), undefined)
  await events(event({ id: live, phone: p2, recordingKey: live }))
  assert.equal(await row(live), undefined)
  assert.deepEqual(await erased(), [{ ids: [live] }])
})

test('a call that no deal can be made for is kept, and the next ones are not held up', async () => {
  const [a, b] = [randomUUID(), randomUUID()]
  await events(event({ id: a, phone: '998903330005', employeeId: 'nobody-such' }), event({ id: b, phone: '998903330006' }))
  const first = await row(a)
  assert.ok(first && !first.lead_id)
  assert.ok(await row(b))
})

test('open browsers hear that the telephony is switched off', async () => {
  const c = await ctx.pool.connect(), heard = []
  c.on('notification', n => heard.push(n.payload))
  const { rows } = await c.query("SELECT pg_get_functiondef('notify_change'::regproc) AS f")
  await c.query(`LISTEN ${/pg_notify\('(\w+)'/.exec(rows[0].f)[1]}`)
  await rule('own_pbx', { enabled: false })
  await sleep(200)
  await rule('own_pbx', { enabled: true })
  c.release(true)
  assert.ok(heard.some(p => p.includes('crm_pbx')), heard.join())
})

test('never into the server\'s own network', async () => {
  initOwnPbx({ ...ctx.config, pbxAllowPrivate: false })
  const known = await ownPbx(ctx.pool, T)
  for (const address of [url, 'https://127.0.0.1', 'https://10.0.0.5', 'https://169.254.169.254', 'https://localhost']) await assert.rejects(callPbx({ ...known, url: address }, 'GET', '/api/health'), /не подходит/, address)
  initOwnPbx(ctx.config)
})

test('switched off: no phones; forgotten only after that', async () => {
  assert.equal((await owner().delete('/api/crm/phone/setup')).statusCode, 400)
  await rule('own_pbx', { enabled: false })
  assert.deepEqual((await tell('GET', '/config')).json().people, [])
  assert.equal((await sales().post('/api/crm/phone/session', {})).statusCode, 400)
  assert.equal((await owner().delete('/api/crm/phone/setup')).statusCode, 200)
  assert.equal((await tell('GET', '/config')).statusCode, 403)
})
