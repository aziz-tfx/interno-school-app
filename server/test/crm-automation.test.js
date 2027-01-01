// Automation rules (docs/ТЗ_CRM.md, stage 4): one test or more per rule, with
// requests outside working hours and two rules meeting on one deal.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { suggestedPlan } from './mapping.js'
import { tx } from '../src/db.js'
import { drainOutbox } from '../src/crm/outbox.js'
import { loadRules } from '../src/crm/rules.js'
import { addActivity, createLead } from '../src/crm/service.js'
import { closeLine, distributeWaiting, passOnSilent } from '../src/crm/distribution.js'
import { findStuck, runRules } from '../src/crm/watch.js'
import { storeCalls as store } from '../src/crm/telephony.js'
import { fromHistory } from '../src/crm/pbx/onlinepbx.js'

const storeCalls = (pool, tenantId, raw) => store(pool, tenantId, 'onlinepbx', raw.map(fromHistory).filter(Boolean))
import { recordAccess } from '../src/routes/timeclock.js'

const ctx = setup()
const T = 'school-a'
const owner = () => ctx.as('owner')
const sales = () => ctx.as('sales')
const q = async (sql, params = []) => (await ctx.pool.query(sql, params)).rows
const settle = () => drainOutbox(ctx.pool, { error: (e) => { throw e.err } })
const rules = () => loadRules(ctx.pool, T)
const ok = (r, code = 200) => { assert.equal(r.statusCode, code, r.body); return r.json() }
const HOUR = 3_600_000

// A Monday well ahead, so that nothing depends on the day the tests run on
const monday = (() => { const d = new Date(Date.UTC(new Date().getUTCFullYear() + 1, 5, 1)); while (d.getUTCDay() !== 1) d.setUTCDate(d.getUTCDate() + 1); return d.toISOString().slice(0, 10) })()
const at = (time, plusDays = 0) => { const d = new Date(`${monday}T${time}:00+05:00`); d.setUTCDate(d.getUTCDate() + plusDays); return d }

let funnels
const stage = (code, funnel = 'sales') => funnels.find(p => p.code === funnel).stages.find(s => s.code === code)
const rule = async (key, enabled, params) => ok(await owner().patch(`/api/crm/settings/rules/${key}`, { enabled, params }))
const line = async (id, online = true) => ok(await owner().post('/api/crm/line', { employeeId: id, online }))
let phone = 0
/** A request from a channel (the landing form itself is limited to 5 a minute). */
const request = ({ phone: number, ...extra } = {}) => tx(ctx.pool, db => createLead(db, T, {
  source: 'landing', contact: { name: `Клиент ${++phone}`, phone: number || `+9989070${String(phone).padStart(5, '0')}` }, ...extra }))
const lead = async (id) => (await q('SELECT l.*, s.code AS stage FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id WHERE l.id = $1', [id]))[0]
const history = async (id) => (await q(`SELECT body FROM crm_activities WHERE lead_id = $1 AND type = 'system' ORDER BY created_at, id`, [id])).map(a => a.body)
const notices = (id, type) => q('SELECT * FROM crm_notices WHERE employee_id = $1 AND type = $2', [id, type])
const sentAt = (id, when) => q('UPDATE crm_leads SET created_at = $2, assigned_at = CASE WHEN responsible_id IS NULL THEN NULL ELSE $2::timestamptz END WHERE id = $1', [id, when])

test('everything is off at first; a rule needs the new stages; only the owner turns rules on', async () => {
  const s = ok(await sales().get('/api/crm/settings'))
  assert.ok(Object.values(s.automation).every(r => r.enabled === false))
  assert.equal(s.automation.no_answer.params.minutes, 15)
  const free = await request()
  assert.equal(free.responsible_id, null)
  assert.equal(ok(await sales().get('/api/crm/line')).enabled, false)
  assert.equal((await sales().post('/api/crm/line', { online: true })).statusCode, 400)
  assert.equal((await sales().get('/api/crm/lessons?from=2027-01-01&to=2027-01-02')).statusCode, 400)
  assert.equal((await owner().patch('/api/crm/settings/rules/distribution', { enabled: true })).statusCode, 400, 'stages are not mapped yet')
  ok(await owner().post('/api/crm/mapping', await suggestedPlan(owner())))
  funnels = ok(await owner().get('/api/crm/pipelines'))
  assert.equal((await sales().patch('/api/crm/settings/rules/distribution', { enabled: true })).statusCode, 403)
  assert.equal((await owner().patch('/api/crm/settings/rules/no_answer', { params: { minutes: 5 } })).statusCode, 400)
  assert.equal((await owner().patch('/api/crm/settings/rules/nothing', { enabled: true })).statusCode, 404)
  assert.deepEqual(await runRules(ctx.pool, T), {}, 'nothing to do while off')
  await q('UPDATE crm_leads SET deleted_at = now()')

  for (const [id, name, role, branch] of [['m1', 'Мария', 'sales', 'tashkent'], ['m2', 'Малика', 'sales', 'tashkent'], ['m3', 'Мурад', 'sales', 'tashkent'], ['m4', 'Миша', 'sales', 'tashkent'],
    ['m5', 'Анвар', 'sales', 'samarkand'], ['rop', 'Равшан', 'rop', 'tashkent'], ['adm', 'Админ', 'branch_admin', 'samarkand']]) {
    await q('INSERT INTO employees (id, tenant_id, data) VALUES ($1, $2, $3)', [id, T, { name, role, branch, status: 'active', login: id }])
  }
  for (const [id, name] of [['b1', 'Ташкент'], ['b2', 'Самарканд']]) await q('INSERT INTO branches (id, tenant_id, data) VALUES ($1, $2, $3)', [id, T, { name, slug: id === 'b1' ? 'tashkent' : 'samarkand' }])
  await q('INSERT INTO courses (id, tenant_id, data) VALUES ($1, $2, $3)', ['k1', T, { name: 'Дизайн' }])
})

test('А1: 10 requests to 3 managers on the line — 4/3/3; who is off the line gets none', async () => {
  await rule('distribution', true)
  for (const id of ['m1', 'm2', 'm3', 'm5']) await line(id)
  // all at once, as an advertisement brings them
  await Promise.all(Array.from({ length: 10 }, () => request({ branchId: 'tashkent' })))
  const by = Object.fromEntries((await q(`SELECT responsible_id AS id, count(*)::int AS n FROM crm_leads WHERE deleted_at IS NULL GROUP BY 1`)).map(r => [r.id, r.n]))
  assert.deepEqual(Object.values(by).sort(), [3, 3, 4])
  assert.deepEqual(Object.keys(by).sort(), ['m1', 'm2', 'm3'], 'm4 is off the line, m5 works in another branch')
  const [one] = await q('SELECT id FROM crm_leads WHERE deleted_at IS NULL LIMIT 1')
  assert.equal((await lead(one.id)).stage, 'new')
  assert.match((await history(one.id))[0], /^Заявка распределена: .+ — по очереди/)
  await q('UPDATE crm_leads SET deleted_at = now()')
})

test('А1: shares, the limit of unanswered requests, and the settings of the head of sales', async () => {
  await line('m3', false)
  await rule('distribution', true, { people: { m1: { on: true, share: 2 } }, maxNew: 4 })
  await q('UPDATE crm_agent_status SET turn = 0')
  const got = []
  for (let i = 0; i < 9; i++) got.push((await request({ branchId: 'b1' })).responsible_id)
  assert.equal(got.slice(0, 6).filter(x => x === 'm1').length, 4)
  assert.equal(got.slice(0, 6).filter(x => x === 'm2').length, 2)
  assert.equal(got.filter(x => x === 'm1').length, 4, 'no more than 4 unanswered')
  assert.equal(got.at(-1), null)
  assert.equal((await notices('rop', 'line_full')).length, 1)
  // an answer frees a place, the waiting request goes out by itself
  const [mine] = await q(`SELECT id FROM crm_leads WHERE responsible_id = 'm1' AND deleted_at IS NULL LIMIT 1`)
  await ctx.phoneCall(mine.id, { authorId: 'm1' })
  assert.equal(await tx(ctx.pool, async db => distributeWaiting(db, T, await rules())), 1)
  await q('UPDATE crm_leads SET deleted_at = now()')
  await rule('distribution', true, { people: {}, maxNew: 200 })
})

test('А1: nobody on the line — the request waits, the head is told once, and gets its manager when one comes', async () => {
  for (const id of ['m1', 'm2', 'm5']) await line(id, false)
  const l = await request({ branchId: 'tashkent' })
  assert.equal(l.responsible_id, null)
  assert.equal((await lead(l.id)).stage, 'inbox')
  assert.equal((await notices('rop', 'line_empty')).length, 1)
  await runRules(ctx.pool, T)
  assert.equal((await notices('rop', 'line_empty')).length, 1)
  await line('m5') // another branch
  await settle()
  assert.equal((await lead(l.id)).responsible_id, null)
  await line('m2')
  await settle()
  assert.equal((await lead(l.id)).responsible_id, 'm2')
  await line('m5', false)
})

test('А2: a returning client goes to the manager they had, while that one is on the line', async () => {
  await line('m1')
  const first = await request({ branchId: 'tashkent', phone: '+998907770001' })
  await q(`UPDATE crm_leads SET responsible_id = 'm2', stage_id = $2, closed_at = now(), loss_reason = 'Дорого' WHERE id = $1`, [first.id, stage('lost').id])
  await q('UPDATE crm_agent_status SET turn = CASE WHEN id = $1 THEN 100 ELSE 0 END', ['m2'])
  const again = await request({ branchId: 'tashkent', phone: '+998907770001' })
  assert.equal(again.responsible_id, 'm2', 'though it is not their turn')
  assert.match((await history(again.id))[0], /уже вёл этого клиента/)
  await q('UPDATE crm_leads SET stage_id = $2, closed_at = now() WHERE id = $1', [again.id, stage('lost').id])
  await line('m2', false)
  assert.equal((await request({ branchId: 'tashkent', phone: '+998907770001' })).responsible_id, 'm1')
  await q('UPDATE crm_leads SET deleted_at = now()')
})

test('«на линии»: the door switches it on in the morning, the end of the day off, the person decides in between', async () => {
  await line('m1', false)
  await q('DELETE FROM crm_agent_status')
  await q(`INSERT INTO timeclock_devices (id, tenant_id, name, push_token) VALUES ('00000000-0000-0000-0000-000000000001', $1, 'Вход', 'x')`, [T])
  await q(`INSERT INTO timeclock_staff (employee_id, tenant_id, employee_no) VALUES ('m3', $1, 33)`, [T])
  ok(await owner().put('/api/crm/settings/work-hours', { days: Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map(d => [d, { start: '00:00', end: '23:59' }])) }))
  const door = (minutes) => recordAccess(ctx.pool, { tenantId: T, deviceId: '00000000-0000-0000-0000-000000000001', employeeNo: 33, name: 'М', at: new Date(Date.now() - minutes * 60_000 + 60_000) })
  const status = async () => (await q(`SELECT * FROM crm_agent_status WHERE id = 'm3'`))[0]
  await door(0)
  assert.equal((await status()).online, true)
  assert.equal((await status()).source, 'door')
  await line('m3', false)
  await door(1)
  assert.equal((await status()).online, false, 'switched off by hand: passing the door again changes nothing')
  // the evening
  ok(await owner().put('/api/crm/settings/work-hours', { days: Object.fromEntries([1, 2, 3, 4, 5, 6].map(d => [d, { start: '09:00', end: '18:00' }])) }))
  await q(`UPDATE crm_agent_status SET online = true, since = $1 WHERE id = 'm3'`, [at('09:05')])
  assert.equal(await closeLine(ctx.pool, T, await rules(), at('17:59')), 0)
  assert.equal(await closeLine(ctx.pool, T, await rules(), at('18:00')), 1)
  await q(`UPDATE crm_agent_status SET online = true, since = $1 WHERE id = 'm3'`, [at('19:00')])
  assert.equal(await closeLine(ctx.pool, T, await rules(), at('20:00')), 0, 'stays late by choice')
  assert.equal(await closeLine(ctx.pool, T, await rules(), at('18:01', 1)), 1)
})

test('А3: no answer for 15 working minutes → the next manager, at most twice; the head sees it', async () => {
  await rule('no_answer', true)
  for (const id of ['m1', 'm2', 'm3', 'm4']) await line(id)
  const l = await request({ branchId: 'tashkent' })
  await sentAt(l.id, at('10:00'))
  const pass = async (now) => passOnSilent(ctx.pool, T, await rules(), now)
  assert.equal(await pass(at('10:14')), 0)
  assert.equal(await pass(at('10:15')), 1)
  const second = await lead(l.id)
  assert.notEqual(second.responsible_id, l.responsible_id)
  assert.equal((await notices('rop', 'no_answer')).length, 1)
  assert.equal((await notices(l.responsible_id, 'lead_passed')).length, 1)
  assert.equal(await pass(at('10:20')), 0, 'the next one has their own 15 minutes')
  assert.equal(await pass(at('10:30')), 1)
  const third = await lead(l.id)
  assert.equal(new Set([l.responsible_id, second.responsible_id, third.responsible_id]).size, 3)
  assert.equal(await pass(at('10:45')), 0, 'not a third time')
  assert.equal(await pass(at('10:50')), 0)
  assert.equal((await lead(l.id)).responsible_id, third.responsible_id)
  assert.equal((await notices('rop', 'no_answer_stop')).length, 1)
  assert.match((await history(l.id)).at(-1), /уже передавали 2 раза/)
  await q('UPDATE crm_leads SET deleted_at = now()')
})

test('А3: a request at 23:00 is not late before the morning', async () => {
  const l = await request({ branchId: 'tashkent' })
  await sentAt(l.id, at('23:00'))
  const pass = async (now) => passOnSilent(ctx.pool, T, await rules(), now)
  assert.equal(await pass(at('23:40')), 0)
  assert.equal(await pass(at('09:14', 1)), 0)
  assert.equal((await lead(l.id)).responsible_id, l.responsible_id)
  assert.equal(await pass(at('09:15', 1)), 1)
  await q('UPDATE crm_leads SET deleted_at = now()')
})

test('the first answer: a note is not one, a call nobody picked up is; minutes are working ones', async () => {
  const old = await request({ branchId: 'tashkent' })
  await rule('no_answer', false)
  ok(await owner().post(`/api/crm/leads/${old.id}/notes`, { body: 'x' }), 201)
  assert.ok((await lead(old.id)).first_response_at, 'as before while both rules are off')
  await rule('response_time', true)
  const l = await request({ branchId: 'tashkent' })
  ok(await owner().post(`/api/crm/leads/${l.id}/notes`, { body: 'Думаю, что ответить' }), 201)
  assert.equal((await lead(l.id)).first_response_at, null)
  await addActivity(ctx.pool, T, { leadId: l.id, contactId: l.contact_id, type: 'message', direction: 'out', body: 'Ответ ИИ', meta: { ai: true } })
  assert.equal((await lead(l.id)).first_response_at, null, 'the AI agent is not a person')
  await sentAt(l.id, at('23:00'))
  await addActivity(ctx.pool, T, { leadId: l.id, contactId: l.contact_id, type: 'call', direction: 'out', authorId: 'm1', meta: { answered: false }, createdAt: at('09:04', 1) })
  assert.equal((await lead(l.id)).first_response_min, 4)
  const day = new Date(at('23:00').getTime() + 5 * HOUR).toISOString().slice(0, 10)
  const report = ok(await owner().get(`/api/crm/analytics/funnel?pipelineId=${stage('new').pipelineId}&from=${day}&to=${day}`))
  assert.equal(JSON.stringify(report).match(/"medianResponseMin":4\b/)?.length, 1, JSON.stringify(report).slice(0, 600))
  await q('UPDATE crm_leads SET deleted_at = now()')
})

test('А5: «Взято в работу» after a real contact, not after a note or a missed call', async () => {
  await rule('auto_in_work', true)
  const l = await request({ branchId: 'tashkent' })
  ok(await owner().post(`/api/crm/leads/${l.id}/notes`, { body: 'x' }), 201)
  await ctx.phoneCall(l.id, { direction: 'in', authorId: null, meta: { answered: false } })
  assert.equal((await lead(l.id)).stage, 'new')
  await ctx.phoneCall(l.id, { authorId: 'm1', meta: { answered: false } })
  assert.equal((await lead(l.id)).stage, 'in_work')
  await q('UPDATE crm_leads SET stage_id = $2 WHERE id = $1', [l.id, stage('terms').id])
  await ctx.phoneCall(l.id, { authorId: 'm1' })
  assert.equal((await lead(l.id)).stage, 'terms', 'never backwards')
})

test('two rules at once: the manager calls at the very moment the request is being passed on', async () => {
  await rule('no_answer', true)
  for (let i = 0; i < 8; i++) {
    const l = await request({ branchId: 'tashkent' })
    await sentAt(l.id, at('10:00'))
    const holder = (await lead(l.id)).responsible_id
    const R = await rules()
    await Promise.all([
      passOnSilent(ctx.pool, T, R, at('10:16')),
      tx(ctx.pool, db => addActivity(db, T, { leadId: l.id, contactId: l.contact_id, type: 'call', direction: 'out', authorId: holder, meta: { answered: true } })),
    ])
    const after = await lead(l.id)
    assert.equal(after.stage, 'in_work')
    assert.ok(after.first_response_at)
    // either the call was first and the deal stayed, or it had already gone — never half of each
    const passed = (await q(`SELECT * FROM crm_lead_transfers WHERE lead_id = $1 AND kind = 'no_answer'`, [l.id]))
    assert.equal(after.responsible_id, passed.length ? passed[0].to_id : holder)
    assert.equal(await passOnSilent(ctx.pool, T, R, at('12:00')), 0, 'answered: not passed on any more')
    await q('UPDATE crm_leads SET deleted_at = now()')
  }
})

test('two servers at once pass a request on only once', async () => {
  const l = await request({ branchId: 'tashkent' })
  await sentAt(l.id, at('10:00'))
  const R = await rules()
  await Promise.all([1, 2, 3].map(() => passOnSilent(ctx.pool, T, R, at('10:16'))))
  assert.equal((await q(`SELECT 1 FROM crm_lead_transfers WHERE lead_id = $1 AND kind = 'no_answer'`, [l.id])).length, 1)
  await q('UPDATE crm_leads SET deleted_at = now()')
})

const call = (type, n, ago, { talk = 0, ext } = {}) => ({
  uuid: `c-${n}`, accountcode: type === 'in' ? 'inbound' : 'outbound', start_stamp: Math.floor(Date.now() / 1000) - ago * 60,
  caller_id_number: type === 'in' ? '998907000999' : ext || '101', destination_number: type === 'in' ? ext || '101' : '998907000999', user_talk_time: talk, duration: talk + 5,
})

test('А9: missed calls make one task with a counter; a talk closes it, whoever called', async () => {
  await rule('missed_calls', true)
  await q(`UPDATE crm_rules SET params = params || '{"since":"2020-01-01T00:00:00Z"}' WHERE key = 'missed_calls'`)
  const l = await request({ phone: '+998907000999', branchId: 'tashkent' })
  const tasks = () => q(`SELECT * FROM crm_tasks WHERE lead_id = $1 AND starts_with(system_key, 'missed:') ORDER BY created_at`, [l.id])
  const stats = await storeCalls(ctx.pool, T, [call('in', 1, 30), call('in', 2, 28), call('in', 3, 20)])
  assert.equal(stats.stored, 3, JSON.stringify(stats))
  let [t, ...more] = await tasks()
  assert.equal(more.length, 0)
  assert.equal(t.text, 'Перезвонить: пропущенный звонок (3)')
  assert.equal(t.assignee_id, l.responsible_id)
  assert.equal(t.done_at, null)
  await storeCalls(ctx.pool, T, [call('out', 4, 10)])
  assert.equal((await tasks())[0].done_at, null, 'nobody picked up')
  await storeCalls(ctx.pool, T, [call('out', 5, 5, { talk: 60 })])
  assert.ok((await tasks())[0].done_at)
  await storeCalls(ctx.pool, T, [call('in', 6, 15)]) // came late from the history: they have talked since
  assert.equal((await tasks()).filter(x => !x.done_at).length, 0)
  await storeCalls(ctx.pool, T, [call('in', 7, 1)])
  t = (await tasks()).find(x => !x.done_at)
  assert.equal(t.text, 'Перезвонить: пропущенный звонок')
  await rule('missed_calls', false)
})

test('А10: longer than the norm → one task, unless something is planned or it stood there before the rule', async () => {
  await rule('stuck', true)
  const l = await request({ branchId: 'tashkent' })
  await q('UPDATE crm_leads SET stage_id = $2, stage_changed_at = $3 WHERE id = $1', [l.id, stage('qualified').id, at('12:00')])
  const old = await request({ branchId: 'tashkent' })
  await q(`UPDATE crm_leads SET stage_id = $2, stage_changed_at = now() - interval '30 days' WHERE id = $1`, [old.id, stage('qualified').id])
  const find = async (now) => findStuck(ctx.pool, T, await rules(), now)
  const tasks = (id) => q(`SELECT * FROM crm_tasks WHERE lead_id = $1`, [id])
  assert.equal(await find(at('11:59', 2)), 0)
  await q(`INSERT INTO crm_tasks (tenant_id, lead_id, assignee_id, text, due_at) VALUES ($1, $2, 'm1', 'План', $3)`, [T, l.id, at('12:00', 5)])
  assert.equal(await find(at('12:00', 2)), 0, 'something is planned')
  await q('DELETE FROM crm_tasks WHERE lead_id = $1', [l.id])
  assert.equal(await find(at('12:00', 2)), 1)
  assert.equal(await find(at('13:00', 2)), 0)
  assert.match((await tasks(l.id))[0].text, /«Квалифицирован» дольше нормы \(2 дн\.\)/)
  await q('UPDATE crm_tasks SET done_at = now()')
  assert.equal(await find(at('13:00', 3)), 0, 'one task per stay')
  assert.equal((await tasks(old.id)).length, 0)
  await rule('stuck', false)
})

test('«Сегодня», the bell and the header show the line and what the rules did', async () => {
  const today = ok(await owner().get('/api/crm/today?assigneeId=all'))
  assert.ok(today.line.find(p => p.id === 'm1'))
  assert.equal(today.line.find(p => p.id === 'rop'), undefined)
  assert.equal(ok(await sales().get('/api/crm/today')).line, undefined)
  const mine = ok(await sales().get('/api/crm/line'))
  assert.equal(mine.me.online, false)
  assert.equal(mine.people, null)
  assert.equal(ok(await sales().post('/api/crm/line', { online: true })).online, true)
  assert.equal((await sales().post('/api/crm/line', { online: true, employeeId: 'm1' })).statusCode, 403)
  await q(`INSERT INTO crm_notices (tenant_id, employee_id, type, data, key) VALUES ($1, 'e-owner', 'line_empty', '{"title":"Клиент"}', 'x')`, [T])
  assert.equal(ok(await owner().get('/api/notifications')).items.filter(i => i.type === 'line_empty').length, 1)
  await rule('response_time', true)
  const { answerNorm } = ok(await sales().get('/api/crm/today'))
  assert.ok(answerNorm.minutes >= 1 && answerNorm.hours.days)
  await rule('response_time', false)
  assert.equal(ok(await sales().get('/api/crm/today')).answerNorm, undefined)
  await rule('distribution', false)
  assert.equal((await q('SELECT 1 FROM crm_agent_status WHERE online')).length, 0)
})
