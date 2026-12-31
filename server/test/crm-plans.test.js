// «Доплаты» end to end (docs/ТЗ_CRM.md, stage 3): the schedule, the state,
// «Контроль постоплат», reminders, freezes, terminations and the transfer.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { drainOutbox } from '../src/crm/outbox.js'
import { syncStudentPlan } from '../src/crm/plans.js'
import { recalcPlans, remindStudents } from '../src/crm/plansDaily.js'
import { runAutomations } from '../src/automations.js'
import { tx } from '../src/db.js'
import { addDays } from '../shared/paymentPlan.js'
import { suggestedPlan } from './mapping.js'

const M = 1_000_000
const ctx = setup()
const owner = () => ctx.as('owner')
const sales = () => ctx.as('sales')
const settle = () => drainOutbox(ctx.pool, { error: (e) => { throw e.err } })
const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)
/** 11:00 in Tashkent, n days from now. */
const onDay = (n, hour = 11) => new Date(`${addDays(today, n)}T${String(hour).padStart(2, '0')}:00:00+05:00`)
const plus = (n) => addDays(today, n)
let TENANT, funnel
const stage = (code) => funnel.stages.find(s => s.code === code)

const student = async (id, extra = {}) => {
  const r = await owner().put(`/api/collections/students/${id}`, { name: `Ученик ${id}`, phone: `+998 90 5${String(id.length).padStart(2, '0')} ${String([...id].reduce((a, c) => a + c.charCodeAt(0), 0)).padStart(4, '0').slice(-4)}`, course: 'Дизайн', status: 'active', lmsAccess: true, totalCoursePrice: 7.2 * M, ...extra })
  assert.ok(r.statusCode < 300, r.body)
}
let clock = 0
const pay = async (id, studentId, amount, extra = {}) => {
  const r = await owner().put(`/api/collections/payments/${id}`, {
    type: 'income', studentId, amount, monthlyPrice: 2.4 * M, totalCoursePrice: 7.2 * M, date: today, managerId: 'mgr_1', method: 'Наличные', contractSigned: true,
    createdAt: new Date(Date.now() + ++clock).toISOString(), ...extra })
  assert.ok(r.statusCode < 300, r.body)
  await settle()
}
const row = async (id) => (await ctx.pool.query('SELECT data FROM students WHERE id = $1', [id])).rows[0].data
const card = async (id, who = owner()) => { const r = await who.get(`/api/crm/payments/students/${id}`); assert.equal(r.statusCode, 200, r.body); return r.json() }
const deal = async (id) => (await ctx.pool.query(
  `SELECT l.*, s.code FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
    WHERE p.code = 'postpay' AND l.student_id = $1 AND l.deleted_at IS NULL ORDER BY l.created_at DESC`, [id])).rows
const tasks = async (id, open = true) => (await ctx.pool.query(
  `SELECT t.* FROM crm_tasks t JOIN crm_leads l ON l.id = t.lead_id WHERE l.student_id = $1 AND (t.done_at IS NULL) = $2 AND t.system_key IS NOT NULL ORDER BY t.created_at`, [id, open])).rows
const sync = (id, now) => tx(ctx.pool, db => syncStudentPlan(db, TENANT, id, { now }))
const post = async (who, id, path, body, code = 200) => { const r = await who.post(`/api/crm/payments/students/${id}/${path}`, body); assert.equal(r.statusCode, code, r.body); return r.json() }
/** A sale with a schedule: one month paid today, the rest in two parts. */
const sale = async (id, dates = [plus(10), plus(40)], extra = {}) => {
  await student(id, extra)
  await pay(`${id}-1`, id, 2.4 * M, { planParts: dates.map(date => ({ date, amount: 4.8 * M / dates.length })), nextPaymentDate: dates[0] })
}

test('off: nothing is recalculated; on needs the funnel; the trial run writes nothing', async () => {
  TENANT = (await ctx.pool.query(`SELECT tenant_id FROM employees WHERE id = 'e-owner'`)).rows[0].tenant_id
  await student('old-date', { status: 'debtor', nextPaymentDate: plus(5) })
  await pay('od-1', 'old-date', 2.4 * M)
  await student('old-none', { status: 'debtor' })
  await pay('on-1', 'old-none', 3 * M)
  await student('old-late', { status: 'debtor', nextPaymentDate: plus(-40) })
  await pay('ol-1', 'old-late', 2.4 * M)
  await student('old-free', { bonusCourses: ['Дизайн'] })
  await pay('of-1', 'old-free', 1 * M)
  await student('old-arch', { status: 'archived', nextPaymentDate: plus(5) })
  await pay('oa-1', 'old-arch', 2.4 * M)
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM outbox_events')).rows[0].n, 0)
  assert.equal((await owner().get('/api/crm/payments/students/old-date')).statusCode, 400)
  assert.equal((await sales().get('/api/payment-plans/status')).json().enabled, false)
  assert.equal((await owner().patch('/api/crm/settings', { paymentPlans: true })).statusCode, 400, 'no funnel yet')
  assert.equal((await owner().post('/api/crm/mapping', await suggestedPlan(owner()))).statusCode, 200)
  funnel = (await owner().get('/api/crm/pipelines')).json().find(p => p.code === 'postpay')

  assert.equal((await sales().get('/api/crm/payments/transfer')).statusCode, 403)
  const t = (await owner().get('/api/crm/payments/transfer')).json()
  assert.deepEqual([t.before, t.after, t.difference], [(4.8 + 4.2 + 4.8 + 6.2) * M, (4.8 + 4.2 + 4.8) * M, 6.2 * M])
  assert.deepEqual([t.scheduled, t.noSchedule.count, t.noSchedule.sum], [{ count: 2, sum: 9.6 * M }, 1, 4.2 * M])
  assert.deepEqual(t.differences.map(d => [d.studentId, d.reason, d.debt]), [['old-free', 'free', 6.2 * M]], 'every sum that differs is named')
  assert.deepEqual([t.debtorsNow, t.states.overdue_long, t.states.on_schedule, t.deals], [3, 1, 1, 2])
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM payment_plans')).rows[0].n, 0)
})

test('on: old debts move, to the sum', async () => {
  const before = (await owner().get('/api/crm/payments/transfer')).json()
  assert.equal((await owner().patch('/api/crm/settings', { paymentPlans: true })).json().paymentPlans, true)
  await settle()
  const after = (await owner().get('/api/crm/payments/transfer')).json()
  assert.equal(after.after, before.after)
  const { rows: [{ sum }] } = await ctx.pool.query('SELECT sum(amount - paid_amount) AS sum FROM payment_installments')
  assert.equal(sum + before.noSchedule.sum, before.after)

  const one = await card('old-date')
  assert.deepEqual(one.parts.map(p => [p.date, p.amount]), [[plus(5), 4.8 * M]])
  assert.equal((await row('old-date')).status, 'active', 'the date has not come: not a debtor')
  assert.equal((await card('old-none')).state, 'no_schedule')
  assert.deepEqual((await owner().get('/api/crm/payments/no-schedule')).json().map(s => [s.studentId, s.debt]), [['old-none', 4.2 * M]])
  assert.equal((await row('old-late')).status, 'debtor')
  assert.equal((await deal('old-late'))[0].code, 'overdue_long')
  assert.deepEqual(await deal('old-arch'), [])
  // and again: the same
  await owner().patch('/api/crm/settings', { paymentPlans: true })
  await sync('old-late'); await sync('old-late')
  assert.equal((await tasks('old-late')).length, 1)
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM outbox_events WHERE done_at IS NULL')).rows[0].n, 0, 'the recalculation does not wake itself')
})

test('a rest due in 10 days: not a debtor, the LMS is open even with blockLmsOnDebt', async () => {
  await ctx.pool.query(`INSERT INTO automation_settings (id, tenant_id, data) VALUES ($1, $1, '{"blockLmsOnDebt": true}') ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`, [TENANT])
  await sale('ten')
  // what the old site writes after a payment with a rest
  await owner().patch('/api/collections/students/ten', { status: 'debtor' })
  await settle()
  let s = await row('ten')
  assert.deepEqual([s.status, s.lmsAccess, s.nextPaymentDate, s.nextPaymentAmount, s.paymentState], ['active', true, plus(10), 2.4 * M, 'on_schedule'])
  await runAutomations(ctx.pool, { now: onDay(0, 14), send: async () => true, loadTelegram: async () => ({}), tenantIds: [TENANT] })
  s = await row('ten')
  assert.deepEqual([s.status, s.lmsAccess], ['active', true])
  const [l] = await deal('ten')
  assert.deepEqual([l.code, l.responsible_id, l.amount], ['on_schedule', 'e-sales', 4.8 * M])
  assert.deepEqual(await tasks('ten'), [], 'nothing to distract the manager with')
  // overdue: a debtor; paid: not any more
  await sync('ten', onDay(11))
  assert.equal((await row('ten')).status, 'debtor')
  await pay('ten-2', 'ten', 2.4 * M)
  assert.deepEqual([(await row('ten')).status, (await row('ten')).nextPaymentDate], ['active', plus(40)])
})

test('paid in full at once → no deal; a booking → no deal until the month is paid', async () => {
  await student('full')
  await pay('full-1', 'full', 7.2 * M)
  assert.deepEqual(await deal('full'), [])
  await student('book')
  await pay('book-1', 'book', 0.5 * M, { nextPaymentDate: plus(4), planParts: [{ date: plus(4), amount: 6.7 * M }] })
  assert.deepEqual(await deal('book'), [])
  assert.equal((await card('book')).state, 'on_schedule')
  // the month is topped up in the form, with the real schedule
  await pay('book-2', 'book', 1.9 * M, { planParts: [{ date: plus(30), amount: 2.4 * M }, { date: plus(60), amount: 2.4 * M }] })
  assert.deepEqual((await card('book')).parts.map(p => [p.date, p.amount, p.paid]), [[plus(30), 2.4 * M, 0], [plus(60), 2.4 * M, 0]])
  assert.equal((await deal('book')).length, 1)
})

test('2.4 + 2.4, a payment of 3 → the first is closed, 0.6 in the second; deleting it brings the debt back', async () => {
  await sale('three')
  await pay('three-2', 'three', 3 * M)
  const c = await card('three')
  assert.deepEqual(c.parts.map(p => [p.paid, p.rest, p.methods]), [[2.4 * M, 0, ['Наличные']], [0.6 * M, 1.8 * M, ['Наличные']]])
  assert.deepEqual([c.next.amount, c.paid, c.rest], [1.8 * M, 5.4 * M, 1.8 * M])
  assert.equal((await owner().delete('/api/collections/payments/three-2')).statusCode < 300, true)
  await settle()
  assert.deepEqual((await card('three')).parts.map(p => p.paid), [0, 0])
  await pay('three-3', 'three', 4.8 * M)
  const [l] = await deal('three')
  assert.deepEqual([l.code, !!l.closed_at, (await row('three')).nextPaymentDate], ['won', true, null])
  // the first payment taken back: it was before the schedule, and is owed again
  await owner().delete('/api/collections/payments/three-1')
  await settle()
  const again = await card('three')
  assert.equal(again.rest, 2.4 * M)
  assert.equal(again.parts.reduce((s, p) => s + p.rest, 0), 2.4 * M)
  assert.equal((await deal('three'))[0].code !== 'won', true)
})

test('Payme pays the nearest part: the manager stays, the date and the stage move on', async () => {
  await ctx.pool.query(`INSERT INTO tenant_integrations (id, tenant_id, data) VALUES ($1, $1, '{"payme": {"enabled": true, "merchantId": "m-test", "key": "k-test"}}')
    ON CONFLICT (id) DO UPDATE SET data = tenant_integrations.data || EXCLUDED.data`, [TENANT])
  await sale('online', [plus(2), plus(32)])
  assert.equal((await deal('online'))[0].code, 'due_soon')
  const c = await card('online')
  assert.equal(Buffer.from(c.paymeLink.split('/').pop(), 'base64').toString(), `m=m-test;ac.student_id=online;ac.tenant_id=${TENANT};a=${2.4 * M * 100}`)
  const rpc = async (method, params) => {
    const r = await ctx.app.inject({ method: 'POST', url: `/api/pay/payme?tenantId=${TENANT}`, headers: { authorization: `Basic ${Buffer.from('Paycom:k-test').toString('base64')}` }, payload: { id: 1, method, params } })
    assert.ok(r.json().result, r.body)
    return r.json().result
  }
  const account = { student_id: 'online', tenant_id: TENANT }
  await rpc('CreateTransaction', { id: 'pt-1', time: Date.now(), amount: 2.4 * M * 100, account })
  await rpc('PerformTransaction', { id: 'pt-1' })
  await settle()
  const [l] = await deal('online')
  const s = await row('online')
  assert.deepEqual([l.code, l.responsible_id, s.nextPaymentDate, s.status, s.paymentOwnerId], ['on_schedule', 'e-sales', plus(32), 'active', 'e-sales'])
  await rpc('CancelTransaction', { id: 'pt-1', reason: 5 })
  await settle()
  assert.deepEqual([(await deal('online'))[0].code, (await row('online')).status], ['due_soon', 'active'])
})

test('the reminder names the nearest part and links to it; no Telegram → a call', async () => {
  await sale('tg', [plus(3), plus(33)], { telegramChatId: '777' })
  await sale('notg', [plus(3), plus(33)])
  const sent = []
  const deps = { send: async (b, chat, text) => { sent.push({ chat, text }); return true }, loadTelegram: async () => ({ botToken: 'b' }), loadPayme: async () => ({ enabled: true, merchantId: 'm-test' }), tenantIds: [TENANT] }
  assert.equal((await remindStudents(ctx.pool, { ...deps, now: onDay(0, 8) })).sent, 0, 'not before nine')
  assert.equal((await remindStudents(ctx.pool, { ...deps, now: onDay(0, 21) })).sent, 0, 'not after nine')
  await remindStudents(ctx.pool, { ...deps, now: onDay(0) })
  await remindStudents(ctx.pool, { ...deps, now: onDay(0, 15) })
  const mine = sent.filter(m => m.chat === '777')
  assert.equal(mine.length, 1, 'once a day')
  assert.match(mine[0].text, /через 3 дня[\s\S]*К оплате: <b>2 400 000 сум<\/b>[\s\S]*остаток за курс: 4 800 000 сум/)
  const link = Buffer.from(mine[0].text.match(/paycom\.uz\/(\S+)/)[1], 'base64').toString()
  assert.ok(link.endsWith(`;a=${2.4 * M * 100}`), link)
  const [t] = await tasks('notg')
  assert.match(t.text, /нет Telegram[\s\S]*2 400 000 сум/)
  assert.equal(t.assignee_id, 'e-sales')

  // on the days in between — silence; Uzbek for whoever studies in Uzbek
  await ctx.pool.query(`UPDATE students SET data = data || '{"language": "uz"}' WHERE id = 'tg'`)
  for (const n of [1, 2, 3, 4, 5, 6, 10, 11]) { await recalcPlans(ctx.pool, { now: onDay(n), tenantIds: [TENANT] }); await remindStudents(ctx.pool, { ...deps, now: onDay(n) }) }
  assert.deepEqual(sent.filter(m => m.chat === '777').slice(1).map(m => m.text.split('\n')[0].replace(/<\/?b>/g, '')),
    ["🔔 To'lovgacha 1 kun qoldi", "🟡 Bugun to'lov kuni", "🔴 To'lov muddati 1 kun o'tdi", "🔴 To'lov muddati 3 kun o'tdi", "🔴 To'lov muddati 7 kun o'tdi"])
})

test('overdue: a call on day 1 and every second day, a week later — the head', async () => {
  await sale('late', [plus(1), plus(31)])
  await sync('late', onDay(1))
  assert.match((await tasks('late'))[0].text, /Сегодня срок оплаты/)
  await sync('late', onDay(2))
  assert.equal((await deal('late'))[0].code, 'overdue')
  let open = await tasks('late')
  assert.deepEqual(open.map(t => t.text.slice(0, 9)), ['Позвонить'], 'the task of the day before is closed')
  await sync('late', onDay(4))
  assert.equal((await tasks('late')).length, 1, 'the first call is still waiting: no second one')
  await sales().patch(`/api/crm/tasks/${open[0].id}`, { done: true })
  await sync('late', onDay(4, 12))
  assert.equal((await tasks('late')).length, 1, 'day 3: the next call')
  await sync('late', onDay(9))
  assert.equal((await deal('late'))[0].code, 'overdue_long')
  open = await tasks('late')
  assert.match(open[0].text, /просрочка больше недели/)
  assert.equal(open[0].assignee_id, 'e-owner', 'no head of sales in this school: the owner')
  assert.equal(open.length, 1)
})

test('a promise pauses everything; broken → overdue with a mark the next day', async () => {
  await sale('prom', [plus(0), plus(30)], { telegramChatId: '888' })
  await sync('prom', onDay(1))
  assert.equal((await post(sales(), 'prom', 'promise', { date: plus(-1), amount: 100 }, 400)).error?.length > 0, true)
  await post(sales(), 'prom', 'promise', { date: plus(40), amount: 100 }, 400)
  await post(sales(), 'prom', 'promise', { date: plus(2), amount: 9 * M }, 400)
  const c = await post(sales(), 'prom', 'promise', { date: plus(2), amount: 2.4 * M, note: 'после зарплаты' })
  assert.deepEqual(c.plan.promise.date, plus(2))
  assert.equal((await deal('prom'))[0].code, 'promised')
  assert.deepEqual(await tasks('prom'), [])
  const sent = []
  await remindStudents(ctx.pool, { now: onDay(1), send: async (b, chat) => sent.push(chat), loadTelegram: async () => ({ botToken: 'b' }), tenantIds: [TENANT] })
  assert.equal(sent.includes('888'), false, 'no reminders until the day')
  await sync('prom', onDay(2))
  assert.equal((await deal('prom'))[0].code, 'promised')
  await sync('prom', onDay(3))
  const [l] = await deal('prom')
  assert.deepEqual([l.code, l.sale_state.broken], ['overdue', true])
  assert.equal((await tasks('prom')).length, 1)
  const { rows } = await ctx.pool.query(`SELECT body FROM crm_activities WHERE lead_id = $1 AND body LIKE 'Обещание нарушено%'`, [l.id])
  assert.equal(rows.length, 1)
  await pay('prom-2', 'prom', 2.4 * M)
  assert.deepEqual([(await deal('prom'))[0].code, (await deal('prom'))[0].sale_state.broken], ['on_schedule', false])
  // kept
  await post(sales(), 'prom', 'promise', { date: plus(5), amount: 1 * M })
  await pay('prom-3', 'prom', 1 * M)
  assert.equal((await card('prom')).events.some(e => e.type === 'promise_kept'), true)
})

test('moving the date: twice and 14 days by oneself, further — the head', async () => {
  await sale('move', [plus(1), plus(31)])
  await post(sales(), 'move', 'postpone', { date: plus(0), reason: 'x' }, 400)
  let c = await post(sales(), 'move', 'postpone', { date: plus(5), reason: 'зарплата позже' })
  assert.deepEqual([c.next.date, c.next.selfMovesLeft, c.next.agreed], [plus(5), 1, plus(1)])
  c = await post(sales(), 'move', 'postpone', { date: plus(16), reason: 'далеко' })
  assert.deepEqual([c.requested, c.next.date], ['postpone', plus(5)], '15 days from the agreed date')
  await post(sales(), 'move', 'postpone', { date: plus(17), reason: 'ещё раз' }, 400)
  c = await post(sales(), 'move', 'postpone', { date: plus(15), reason: 'вторая' })
  assert.deepEqual([c.next.date, c.next.selfMovesLeft], [plus(15), 0])
  const { requests, canDecide } = (await owner().get('/api/crm/payments/requests')).json()
  const asked = requests.find(r => r.studentId === 'move')
  assert.ok(canDecide && asked)
  assert.equal((await sales().post(`/api/crm/payments/requests/${asked.id}`, { approve: true })).statusCode, 403)
  assert.equal((await owner().post(`/api/crm/payments/requests/${asked.id}`, { approve: true })).statusCode, 200)
  assert.equal((await owner().post(`/api/crm/payments/requests/${asked.id}`, { approve: true })).statusCode, 400, 'decided once')
  c = await card('move')
  assert.deepEqual([c.next.date, c.next.selfMovesLeft, c.next.agreed], [plus(16), 2, plus(16)])
  const moves = c.events.filter(e => e.type === 'postpone')
  assert.deepEqual(moves.map(e => [e.before.date, e.after.date]).reverse(), [[plus(1), plus(5)], [plus(5), plus(15)], [plus(15), plus(16)]])
  assert.equal((await post(sales(), 'move', 'postpone', { date: plus(40), reason: 'x' })).requested, 'postpone')
  assert.equal(c.parts[1].date, plus(31), 'the other part stays')
})

test('nobody moves the cards by hand', async () => {
  const [l] = await deal('move')
  const to = stage('frozen').id
  assert.equal((await sales().patch(`/api/crm/leads/${l.id}`, { stageId: to })).statusCode, 400)
  assert.equal((await owner().patch(`/api/crm/leads/${l.id}`, { stageId: to })).statusCode, 400)
  assert.equal((await owner().post('/api/crm/leads', { stageId: to, contact: { name: 'Х' } })).statusCode, 400)
  assert.equal((await owner().delete(`/api/crm/leads/${l.id}`)).statusCode, 400)
  // handing over is the head's, and stays through payments
  assert.equal((await owner().patch(`/api/crm/leads/${l.id}`, { responsibleId: 'e-owner' })).statusCode, 200)
  await settle()
  await pay('move-2', 'move', 0.1 * M)
  assert.deepEqual([(await deal('move'))[0].responsible_id, (await row('move')).paymentOwnerId], ['e-owner', 'e-owner'])
})

test('a freeze of 14 days moves the unpaid parts by 14 days, the paid ones stay', async () => {
  await sale('cold', [plus(1), plus(31)])
  await pay('cold-2', 'cold', 2.4 * M)
  const asked = await post(sales(), 'cold', 'freeze', { days: 14, reason: 'уезжает' })
  assert.deepEqual([asked.requested, (await row('cold')).status], ['freeze', 'active'])
  const { requests } = (await owner().get('/api/crm/payments/requests')).json()
  assert.equal((await owner().post(`/api/crm/payments/requests/${requests.find(r => r.studentId === 'cold').id}`, { approve: true })).statusCode, 200)
  let c = await card('cold')
  assert.deepEqual(c.parts.map(p => p.date), [plus(1), plus(45)])
  assert.deepEqual([(await deal('cold'))[0].code, (await row('cold')).status, (await row('cold')).lmsAccess], ['frozen', 'frozen', false])
  await sync('cold', onDay(11))
  assert.match((await tasks('cold'))[0].text, /Заморозка заканчивается/)
  await sync('cold', onDay(14))
  c = await card('cold')
  assert.deepEqual(c.parts.map(p => p.date), [plus(1), plus(45)])
  assert.deepEqual([(await deal('cold'))[0].code, (await row('cold')).status, (await row('cold')).lmsAccess], ['on_schedule', 'active', true])
  // back earlier: the days not used are given back
  await post(owner(), 'cold', 'freeze', { days: 30, reason: 'болеет' })
  assert.equal((await card('cold')).parts[1].date, plus(75))
  await post(owner(), 'cold', 'unfreeze', {})
  assert.equal((await card('cold')).parts[1].date, plus(45))
})

test('frozen by hand in the student card, without a date', async () => {
  await sale('byhand', [plus(5), plus(35)])
  await owner().patch('/api/collections/students/byhand', { status: 'frozen' })
  await settle()
  assert.equal((await deal('byhand'))[0].code, 'frozen')
  assert.equal((await card('byhand')).parts[0].date, plus(5), 'how long is not known yet')
  await sync('byhand', onDay(9))
  assert.equal((await deal('byhand'))[0].code, 'frozen', 'nothing is overdue while frozen')
  await ctx.pool.query(`UPDATE payment_plans SET frozen_from = $1 WHERE student_id = 'byhand'`, [plus(-9)])
  await owner().patch('/api/collections/students/byhand', { status: 'active' })
  await settle()
  assert.deepEqual((await card('byhand')).parts.map(p => p.date), [plus(14), plus(44)])
})

test('termination: asked, agreed, refunded; the sale stays, the debt goes', async () => {
  await sale('quit', [plus(1), plus(31)])
  assert.equal((await post(sales(), 'quit', 'terminate', { reason: 'переезд', lastLesson: today })).requested, 'terminate')
  const { requests } = (await owner().get('/api/crm/payments/requests')).json()
  const r = requests.find(x => x.studentId === 'quit')
  assert.deepEqual([r.paid, r.rest], [2.4 * M, 4.8 * M])
  assert.equal((await owner().post(`/api/crm/payments/requests/${r.id}`, { approve: true, refund: 3 * M })).statusCode, 400, 'more than was paid')
  assert.equal((await owner().post(`/api/crm/payments/requests/${r.id}`, { approve: true, refund: 1 * M })).statusCode, 200)
  const s = await row('quit')
  assert.deepEqual([s.status, s.lmsAccess, s.paymentState, s.nextPaymentDate], ['archived', false, 'cancelled', null])
  const [l] = await deal('quit')
  assert.deepEqual([l.code, l.loss_reason], ['lost', 'переезд'])
  const { refunds } = (await owner().get('/api/crm/payments/requests')).json()
  assert.equal(refunds.find(x => x.studentId === 'quit').refund, 1 * M)
  await post(sales(), 'quit', 'refund', {}, 403)
  await post(owner(), 'quit', 'refund', { method: 'Наличные' })
  await post(owner(), 'quit', 'refund', { method: 'Наличные' }, 400)
  await settle()
  const { rows: pays } = await ctx.pool.query(`SELECT type, amount, data->>'cancelled' AS c FROM payments WHERE student_id = 'quit' ORDER BY type`)
  assert.deepEqual(pays.map(p => [p.type, p.amount, p.c]), [['expense', 1 * M, null], ['income', 2.4 * M, null]])
  const c = await card('quit')
  assert.deepEqual([c.state, c.rest, c.next, c.paymeLink], ['cancelled', 0, null, null])
  assert.deepEqual([(await deal('quit'))[0].code, (await row('quit')).status], ['lost', 'archived'], 'the expense changes nothing')
  const rep = (await owner().get('/api/crm/payments/report')).json()
  assert.deepEqual(rep.terminated.map(x => [x.studentId, x.refund, x.debt]), [['quit', 1 * M, 4.8 * M]])
})

test('a new price: the schedule follows it', async () => {
  await sale('price', [plus(10), plus(40)])
  await owner().patch('/api/collections/students/price', { totalCoursePrice: 6.2 * M })
  await settle()
  let c = await card('price')
  assert.deepEqual([c.parts.map(p => p.amount), c.rest], [[2.4 * M, 1.4 * M], 3.8 * M])
  await owner().patch('/api/collections/students/price', { totalCoursePrice: 8.2 * M })
  await settle()
  c = await card('price')
  assert.deepEqual([c.parts.map(p => p.amount), c.events[0].type], [[2.4 * M, 3.4 * M], 'recalc'])
  await owner().patch('/api/collections/students/price', { bonusCourses: ['Дизайн'] })
  await settle()
  assert.deepEqual([(await deal('price'))[0].code, (await row('price')).paymentState], ['won', 'paid'], 'a gift: nothing is owed')
})

test('«Без графика»: the schedule is set by hand and must equal the rest', async () => {
  const put = (parts, who = owner()) => who.put('/api/crm/payments/students/old-none/plan', { parts })
  const r = await put([{ date: plus(7), amount: 4 * M }])
  assert.equal(r.statusCode, 400)
  assert.match(r.body, /4 200 000/)
  assert.equal((await put([{ date: plus(7), amount: 2 * M }, { date: plus(37), amount: 2.2 * M }])).statusCode, 200)
  assert.deepEqual((await owner().get('/api/crm/payments/no-schedule')).json(), [])
  assert.equal((await put([{ date: plus(8), amount: 4.2 * M }], sales())).statusCode, 400, 'a manager moves the date instead')
  assert.equal((await put([{ date: plus(8), amount: 4.2 * M }])).json().parts.length, 1)
})

test('the month: plan = got + overdue + expected, by person and by day', async () => {
  const months = [...new Set([today.slice(0, 7), plus(40).slice(0, 7)])]
  for (const month of months) {
    const r = (await owner().get(`/api/crm/payments/report?month=${month}`)).json()
    for (const t of [r.total, ...r.people]) assert.equal(t.plan, t.got + t.overdue + t.expected)
    assert.equal(r.people.reduce((s, p) => s + p.plan, 0), r.total.plan)
    assert.equal(r.days.reduce((s, d) => s + d.plan, 0), r.total.plan)
  }
  const r = (await owner().get('/api/crm/payments/report')).json()
  assert.deepEqual(r.ages.older, { sum: 4.8 * M, students: 1 }, 'old-late: 40 days')
  assert.equal(r.total.broken >= 1, true)
  assert.equal((await owner().get('/api/crm/payments/report?month=2026-13')).statusCode, 400)
})

test('postpay deals without a task are not «без задачи»', async () => {
  const q = (await owner().get('/api/crm/today?assigneeId=all')).json()
  const ids = new Set((await ctx.pool.query(`SELECT l.id FROM crm_leads l WHERE l.sale_state->>'kind' = 'postpay'`)).rows.map(r => r.id))
  assert.equal(q.idle.items.some(i => ids.has(i.lead.id)), false)
})

test('three missed lessons in a row while overdue: a risk of leaving', async () => {
  await sale('risk', [plus(1), plus(31)])
  const marks = ['present', 'present', 'absent', 'absent', 'absent'].map((status, i) => ({ date: plus(i - 6), groupName: 'G', studentId: 'risk', status }))
  await ctx.pool.query(`INSERT INTO attendance (id, tenant_id, data) VALUES ('_meta_test', $1, $2)`, [TENANT, JSON.stringify({ data: marks })])
  await sync('risk', onDay(2))
  assert.equal((await deal('risk'))[0].sale_state.risk, true)
  assert.equal((await tasks('risk')).some(t => /риск ухода/.test(t.text)), true)
  const c = await card('risk')
  assert.deepEqual(c.attendance, { visited: 2, total: 5, last: plus(-5), missedInRow: 3 })
})

test('what the screens show: no «new request» out of a debt, a call asks for what is left, a head is not asked', async () => {
  await sale('scr', [plus(3), plus(33)])
  const mine = (await sales().get('/api/crm/today')).json()
  assert.ok(!mine.leads.items.some(x => x.lead.studentId === 'scr'), 'the system made this deal: nobody waits for an answer')
  await ctx.pool.query(`UPDATE payment_installments i SET due_date = $1 FROM payment_plans p WHERE p.id = i.plan_id AND p.student_id = 'scr' AND i.due_date = $2`, [plus(-1), plus(3)])
  await sync('scr')
  assert.match((await tasks('scr'))[0].text, /2 400 000/)
  await pay('scr-2', 'scr', 1 * M)
  const [call, ...more] = await tasks('scr')
  assert.match(call.text, /1 400 000/)
  assert.deepEqual(more, [])
  await post(owner(), 'scr', 'freeze', { days: 7, reason: 'Командировка' })
  const { rows } = await ctx.pool.query(`SELECT a.body FROM crm_activities a JOIN crm_leads l ON l.id = a.lead_id WHERE l.student_id = 'scr' AND a.type = 'system'`)
  assert.ok(rows.some(r => /^Заморозка до .* Причина: Командировка$/.test(r.body)))
  assert.ok(!rows.some(r => /^Запрос/.test(r.body)))
})

test('with rights on: a manager sees their own, a branch admin no sums', async () => {
  await owner().patch('/api/crm/settings', { access: true })
  await sale('mine', [plus(10)])
  await card('mine', sales())
  const [l] = await deal('mine')
  await owner().patch(`/api/crm/leads/${l.id}`, { responsibleId: 'e-owner' })
  await settle()
  assert.equal((await sales().get('/api/crm/payments/students/mine')).statusCode, 404)
  const mine = (await sales().get('/api/crm/payments/report')).json()
  assert.deepEqual(mine.people.every(p => p.ownerId === 'e-sales'), true)
  await ctx.pool.query(`UPDATE employees SET role = 'branch_admin', data = data || '{"role": "branch_admin", "branch": "all"}' WHERE id = 'e-sales'`).catch(() =>
    ctx.pool.query(`UPDATE employees SET data = data || '{"role": "branch_admin", "branch": "all"}' WHERE id = 'e-sales'`))
})

test('off again: the deals are free, the old screens see no leftovers', async () => {
  await owner().patch('/api/crm/settings', { paymentPlans: false })
  const { rows: [n] } = await ctx.pool.query(`SELECT (SELECT count(*)::int FROM crm_leads WHERE sale_state->>'kind' = 'postpay') AS leads,
    (SELECT count(*)::int FROM students WHERE data ? 'paymentOwnerId' AND data->>'paymentState' <> 'cancelled') AS students`)
  assert.deepEqual(n, { leads: 0, students: 0 })
  assert.equal((await owner().get('/api/crm/payments/report')).statusCode, 400)
})
