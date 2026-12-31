// Deals follow the money (docs/ТЗ_CRM.md, stage 1): «Бронь» and «Успешно» are
// set from the payments by the rule shared with «Финансы».

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { drainOutbox } from '../src/crm/outbox.js'
import { computeCountedSaleIds } from '../shared/countedSales.js'
import { suggestedPlan } from './mapping.js'

const ctx = setup()
const sales = () => ctx.as('sales')
const owner = () => ctx.as('owner')
const settle = async () => {
  await drainOutbox(ctx.pool, { error: (e) => { throw e.err } })
}
let funnel
const stage = (code) => funnel.stages.find(s => s.code === code)
const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)

const student = (id, phone) => owner().put(`/api/collections/students/${id}`, { name: id, phone })
const pay = (id, studentId, amount, extra = {}) => owner().put(`/api/collections/payments/${id}`, {
  type: 'income', studentId, amount, monthlyPrice: 2400000, totalCoursePrice: 7200000, date: today, createdAt: new Date().toISOString(), ...extra,
})
const deal = async (name, phone) => {
  const l = (await sales().post('/api/crm/leads', { contact: { name, phone }, responsibleId: 'e-sales' })).json()
  await sales().patch(`/api/crm/leads/${l.id}`, { stageId: stage('terms').id })
  return l.id
}
const read = async (id) => (await sales().get(`/api/crm/leads/${id}`)).json()

test('nothing happens to payments until the owner turns it on; the stages come first', async () => {
  assert.equal((await sales().get('/api/crm/pipelines')).statusCode, 200)
  assert.equal((await sales().patch('/api/crm/settings', { autoStages: true })).statusCode, 403)
  const early = await owner().patch('/api/crm/settings', { autoStages: true })
  assert.equal(early.statusCode, 400, 'without the mapping there is no «Бронь»')

  await student('st-old', '+998 90 000 00 01')
  await pay('p-old', 'st-old', 2400000, { contractSigned: true })
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM outbox_events')).rows[0].n, 0)

  const plan = await suggestedPlan(owner())
  assert.equal((await owner().post('/api/crm/mapping', plan)).statusCode, 200)
  funnel = (await sales().get('/api/crm/pipelines')).json().find(p => p.code === 'sales')
  assert.equal((await owner().patch('/api/crm/settings', { autoStages: true })).json().autoStages, true)
})

let main
test('prepayment below a month → «Бронь», no sale', async () => {
  await student('st-main', '+998 90 111 00 01')
  main = await deal('Малика', '901110001')
  await pay('p1', 'st-main', 200000)
  await settle()
  const l = await read(main)
  assert.equal(l.stageId, stage('booking').id)
  assert.equal(l.closedAt, null)
  assert.equal(l.studentId, 'st-main', 'found by phone and linked')
  assert.deepEqual([l.saleState.paid, l.saleState.remaining, l.saleState.signed, l.saleState.saleId], [200000, 2200000, false, null])
})

test('topped up to a month without a signature → still «Бронь», the contract is what is missing', async () => {
  await pay('p2', 'st-main', 2200000)
  await settle()
  const l = await read(main)
  assert.equal(l.stageId, stage('booking').id)
  assert.deepEqual([l.saleState.remaining, l.saleState.signed], [0, false])
})

test('nobody moves such a deal by hand', async () => {
  const move = (code, who = sales()) => who.patch(`/api/crm/leads/${main}`, { stageId: stage(code).id })
  assert.equal((await move('won')).statusCode, 400)
  assert.equal((await move('won', owner())).statusCode, 400, 'the owner neither')
  assert.equal((await move('terms')).statusCode, 400)
  assert.equal((await owner().post('/api/crm/leads/bulk', { ids: [main], action: 'stage', value: stage('won').id })).statusCode, 400)
  assert.equal((await sales().post('/api/crm/leads', { stageId: stage('won').id, contact: { name: 'Х' } })).statusCode, 400)
})

test('contract signed → «Успешно», one sale, dated by the payment', async () => {
  // the payment was made on another day than the signature
  await owner().patch('/api/collections/payments/p2', { date: '2026-12-25' })
  await owner().patch('/api/collections/payments/p1', { date: '2026-12-24', contractSigned: true, signedAt: new Date().toISOString() })
  await settle()
  const l = await read(main)
  assert.equal(l.stageId, stage('won').id)
  assert.equal(l.paymentId, 'p2')
  assert.equal(new Date(Date.parse(l.closedAt) + 5 * 3600_000).toISOString().slice(0, 10), '2026-12-25')

  const log = (await sales().get(`/api/crm/leads/${main}/activities`)).json()
  assert.equal(log.filter(a => a.type === 'sale').length, 1)
  // a repeat changes nothing
  await ctx.pool.query(`INSERT INTO outbox_events (tenant_id, topic, entity_id) VALUES ('school-a', 'student.money', 'st-main')`)
  await settle()
  assert.equal((await read(main)).updatedAt, l.updatedAt)
  assert.equal((await sales().get(`/api/crm/leads/${main}/activities`)).json().length, log.length)

  await pay('p3', 'st-main', 2400000) // a доплата is not a second sale
  await settle()
  assert.equal((await read(main)).paymentId, 'p2')
  const r = (await owner().get(`/api/crm/analytics/insights?pipelineId=${funnel.id}&from=${today}&to=${today}`)).json()
  assert.equal(r.activity.find(a => a.employeeId === 'e-sales').wins, 1, 'credited to the manager of the deal')
})

test('payments cancelled → the deal goes back to where it stood, no sale', async () => {
  for (const id of ['p2', 'p3']) await owner().patch(`/api/collections/payments/${id}`, { cancelled: true })
  await settle()
  let l = await read(main)
  assert.equal(l.stageId, stage('booking').id, 'the prepayment is still there')
  assert.equal(l.closedAt, null)
  await owner().delete('/api/collections/payments/p1')
  await settle()
  l = await read(main)
  assert.deepEqual([l.stageId, l.stageBySystem, l.saleState, l.paymentId], [stage('terms').id, false, null, null])
  const f = (await owner().get(`/api/crm/analytics/funnel?pipelineId=${funnel.id}&from=${today}&to=${today}`)).json()
  assert.equal(f.totals.won, 0)
  assert.equal(f.stages.find(s => s.kind === 'won').reached, 0)
  // …and may be moved by hand again
  assert.equal((await sales().patch(`/api/crm/leads/${main}`, { stageId: stage('qualified').id })).statusCode, 200)
})

test('a booking may be lost, with a reason; money paid later brings it back', async () => {
  await student('st-lost', '+998 90 111 00 02')
  const id = await deal('Отабек', '901110002')
  await pay('l1', 'st-lost', 300000)
  await settle()
  assert.equal((await sales().patch(`/api/crm/leads/${id}`, { stageId: stage('lost').id })).statusCode, 400, 'a reason is required')
  const reasons = (await sales().get('/api/crm/loss-reasons')).json()
  const other = reasons.find(r => r.needsComment)
  assert.equal((await sales().patch(`/api/crm/leads/${id}`, { stageId: stage('lost').id, lossReasonId: other.id })).statusCode, 400)
  const dear = reasons.find(r => r.nameRu === 'Дорого')
  const lost = (await sales().patch(`/api/crm/leads/${id}`, { stageId: stage('lost').id, lossReasonId: dear.id })).json()
  assert.deepEqual([lost.lossReason, lost.lossReasonId], ['Дорого', dear.id])

  await owner().patch('/api/collections/payments/l1', { comment: 'правка' }) // not a new payment
  await settle()
  assert.equal((await read(id)).stageId, stage('lost').id)
  await pay('l2', 'st-lost', 2400000, { contractSigned: true })
  await settle()
  const l = await read(id)
  assert.deepEqual([l.stageId, l.lossReasonId], [stage('won').id, null])
})

test('sales from before the switch stay as they are; the check report shows them', async () => {
  const old = await deal('Старый', '900000001')
  await owner().patch('/api/collections/payments/p-old', { comment: 'правка' })
  await settle()
  assert.equal((await read(old)).stageId, stage('terms').id)
  await sales().patch(`/api/crm/leads/${old}`, { studentId: 'st-old' })
  await settle()
  assert.equal((await read(old)).stageId, stage('terms').id)
  assert.equal((await sales().get(`/api/crm/reports/sales-check?from=${today}&to=${today}`)).statusCode, 403)
  const r = (await owner().get(`/api/crm/reports/sales-check?from=${today}&to=${today}`)).json()
  assert.deepEqual(r.items.map(i => [i.type, i.leadId]), [['not_won', old]])
})

test('no guessing: two open deals on one phone, or a deal opened after the payment', async () => {
  await student('st-two', '+998 90 111 00 03')
  const a = await deal('Мама', '901110003')
  const b = await deal('Мама', '901110003')
  await pay('t1', 'st-two', 300000)
  await settle()
  assert.deepEqual([(await read(a)).stageId, (await read(b)).stageId], [stage('terms').id, stage('terms').id])
  // the payment form links the deal explicitly
  await sales().patch(`/api/crm/leads/${b}`, { studentId: 'st-two', paymentId: 't1' })
  await settle()
  assert.deepEqual([(await read(a)).stageId, (await read(b)).stageId], [stage('terms').id, stage('booking').id])
})

test('CRM sales equal «Финансы» for deals linked to a student, month by month', async () => {
  const months = ['2027-01-10', '2027-01-31', '2027-02-01', '2027-02-14']
  for (const [i, date] of months.entries()) {
    await student(`st-m${i}`, `+998 90 222 00 0${i}`)
    await deal(`М${i}`, `90222000${i}`)
    await pay(`m${i}`, `st-m${i}`, i === 3 ? 100000 : 2400000, { date, contractSigned: i !== 2 })
  }
  await settle()
  const pays = (await ctx.pool.query(`SELECT id, data FROM payments WHERE tenant_id = 'school-a'`)).rows.map(r => ({ ...r.data, id: r.id }))
  const counted = computeCountedSaleIds(pays)
  for (const [from, to, expected] of [['2027-01-01', '2027-01-31', 2], ['2027-02-01', '2027-02-28', 0]]) {
    const finance = pays.filter(p => counted.has(p.id) && p.date >= from && p.date <= to).length
    const r = (await owner().get(`/api/crm/reports/sales-check?from=${from}&to=${to}`)).json()
    assert.deepEqual([finance, r.financeSales, r.crmSales, r.matched, r.items.length], [expected, expected, expected, expected, 0])
  }
})

test('a failing event is retried later and does not block the rest', async () => {
  await ctx.pool.query(`INSERT INTO outbox_events (tenant_id, topic, entity_id) VALUES ('school-a', 'nope', 'x')`)
  await pay('m9', 'st-m3', 2400000, { date: '2027-02-15', contractSigned: true })
  const errors = []
  await drainOutbox(ctx.pool, { error: (e) => errors.push(e) })
  assert.equal(errors.length, 1)
  const { rows } = await ctx.pool.query('SELECT topic, attempts, next_attempt_at > now() AS later FROM outbox_events WHERE done_at IS NULL')
  assert.deepEqual(rows, [{ topic: 'nope', attempts: 1, later: true }])
})

test('turned off: payments move nothing, people move deals as before', async () => {
  await owner().patch('/api/crm/settings', { autoStages: false })
  await student('st-off', '+998 90 333 00 01')
  const id = await deal('Без автоматики', '903330001')
  await pay('off1', 'st-off', 2400000, { contractSigned: true })
  await settle()
  assert.equal((await read(id)).stageId, stage('terms').id)
  assert.equal((await sales().patch(`/api/crm/leads/${id}`, { stageId: stage('won').id })).statusCode, 200)
})
