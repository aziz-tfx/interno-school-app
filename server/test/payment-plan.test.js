// The arithmetic of a schedule (shared/paymentPlan.js): docs/ТЗ_CRM.md, 6.1–6.2.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addDays, addMonths, allocate, buildParts, diffDays, fitParts, isDate, partsProblem, paymeUrl, planState, studentDebt } from '../shared/paymentPlan.js'

const M = 1_000_000
const pay = (amount, date = '2026-01-10', extra = {}) => ({ id: `p${amount}${date}`, type: 'income', amount, date, createdAt: `${date}T10:00:00Z`, ...extra })
const two = [{ date: '2026-02-05', amount: 2.4 * M }, { date: '2026-03-05', amount: 2.4 * M }]

test('dates', () => {
  assert.equal(addMonths('2026-01-31', 1), '2026-02-28')
  assert.equal(addMonths('2026-12-05', 2), '2027-02-05')
  assert.equal(addDays('2026-02-27', 3), '2026-03-02')
  assert.equal(diffDays('2026-02-05', '2026-02-01'), -4)
  assert.ok(isDate('2026-02-28') && !isDate('2026-02-30') && !isDate('') && !isDate(null))
})

test('monthly: by the price of a month, the last part is what remains', () => {
  const parts = buildParts('monthly', { rest: 5.5 * M, monthly: 2.4 * M, from: '2026-01-05' })
  assert.deepEqual(parts, [
    { date: '2026-02-05', amount: 2.4 * M }, { date: '2026-03-05', amount: 2.4 * M }, { date: '2026-04-05', amount: 0.7 * M }])
  assert.equal(buildParts('monthly', { rest: 2_500_000, monthly: 2.4 * M, from: '2026-01-05' }).length, 1, 'no part of 100 000')
  assert.equal(buildParts('monthly', { rest: 5 * M, monthly: 0, from: '2026-01-05' }).length, 1, 'the month has no price')
  assert.deepEqual(buildParts('two', { rest: 1_000_001, from: '2026-01-05' }).map(p => p.amount), [500_000, 500_001])
  assert.deepEqual(buildParts('one', { rest: 7, from: '2026-01-05' }), [{ date: '2026-02-05', amount: 7 }])
  assert.deepEqual(buildParts('monthly', { rest: 0, monthly: 1, from: '2026-01-05' }), [])
  for (const mode of ['monthly', 'one', 'two']) for (const rest of [1, 999, 4_799_999, 12_345_678]) {
    assert.equal(partsProblem(buildParts(mode, { rest, monthly: 1.7 * M, from: '2026-01-31' }), rest), null, `${mode} ${rest}`)
  }
})

test('the parts must equal the rest', () => {
  assert.equal(partsProblem(two, 4.8 * M), null)
  assert.equal(partsProblem(two, 4.8 * M + 1), 'sum')
  assert.equal(partsProblem([], 1), 'empty')
  assert.equal(partsProblem([{ date: '2026-13-01', amount: 1 }], 1), 'date')
  assert.equal(partsProblem([{ date: '2026-02-01', amount: 0 }], 0), 'amount')
})

test('2.4 + 2.4 million, a payment of 3 → the first is closed, 0.6 in the second', () => {
  const parts = allocate(two, 2.4 * M, [pay(2.4 * M, '2026-01-05'), pay(3 * M, '2026-02-04')])
  assert.deepEqual(parts.map(p => [p.paid, p.rest, p.paidAt]), [[2.4 * M, 0, '2026-02-04'], [0.6 * M, 1.8 * M, null]])
  assert.equal(allocate(two, 2.4 * M, [pay(2.4 * M), pay(3 * M, '2026-02-04', { cancelled: true })])[0].paid, 0, 'a cancelled payment pays for nothing')
  assert.deepEqual(allocate([...two].reverse(), 0, [pay(1 * M)]).map(p => p.paid), [1 * M, 0], 'the earliest first')
})

test('states by the day', () => {
  const at = (day, pays = []) => planState(allocate(two, 0, pays), day)
  assert.deepEqual(['2026-01-26', '2026-02-01', '2026-02-02', '2026-02-05', '2026-02-06'].map(d => at(d).state),
    ['on_schedule', 'on_schedule', 'due_soon', 'due_soon', 'overdue'])
  const late = at('2026-03-09')
  assert.deepEqual([late.overdueDays, late.overdue, late.rest], [32, 4.8 * M, 4.8 * M])
  assert.deepEqual([at('2026-03-09', [pay(4.8 * M)]).state, at('2026-02-09', [pay(2.4 * M)]).next.date], ['paid', '2026-03-05'])
})

test('a new price changes the last parts', () => {
  assert.deepEqual(fitParts(two, 100).parts.map(p => p.amount), [2.4 * M, 2.4 * M + 100])
  assert.deepEqual(fitParts(two, -3 * M), { parts: [{ date: '2026-02-05', amount: 1.8 * M }], left: 0 })
  assert.deepEqual(fitParts(two, -5 * M), { parts: [], left: -0.2 * M })
})

test('debt and the link', () => {
  const s = { totalCoursePrice: 10, course: 'A' }
  assert.deepEqual([studentDebt(s, 4), studentDebt({ ...s, paymentState: 'cancelled' }, 4), studentDebt({ ...s, bonusCourses: ['A'] }, 4), studentDebt({ ...s, freeAccess: true }, 0), studentDebt({ ...s, freeAccess: true }, 4)], [6, 0, 0, 0, 6])
  assert.equal(paymeUrl({ merchantId: 'm1', studentId: 's', tenantId: 't', amount: 2.4 * M }, v => v), 'https://checkout.paycom.uz/m=m1;ac.student_id=s;ac.tenant_id=t;a=240000000')
})
