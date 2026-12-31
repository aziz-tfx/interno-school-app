// Working time (shared/workTime.js): what the rules of the CRM count by.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_HOURS, addWorkMinutes, isWorkTime, lastWorkEnd, nextWorkTime, workMinutes } from '../shared/workTime.js'
import { cleanParams, defaultParams, stuckSince } from '../shared/crmRules.js'

const H = DEFAULT_HOURS // Mon–Sat 09:00–18:00
const at = (s) => new Date(`${s}:00+05:00`) // 2027-01-04 is a Monday
const same = (a, b) => assert.equal(a?.toISOString(), at(b).toISOString())

test('a request at 23:00 starts to count in the morning', () => {
  assert.equal(workMinutes(at('2027-01-04T23:00'), at('2027-01-05T09:00'), H), 0)
  assert.equal(workMinutes(at('2027-01-04T23:00'), at('2027-01-05T09:07'), H), 7)
  same(addWorkMinutes(at('2027-01-04T23:00'), 15, H), '2027-01-05T09:15')
  same(nextWorkTime(at('2027-01-04T07:30'), H), '2027-01-04T09:00')
})

test('across the evening, the weekend and the other side of midnight UTC', () => {
  same(addWorkMinutes(at('2027-01-04T17:50'), 15, H), '2027-01-05T09:05')
  same(addWorkMinutes(at('2027-01-09T17:50'), 15, H), '2027-01-11T09:05') // Saturday → Monday
  assert.equal(workMinutes(at('2027-01-09T17:00'), at('2027-01-11T10:00'), H), 120)
  assert.equal(workMinutes(at('2027-01-04T02:00'), at('2027-01-04T04:00'), H), 0)
  assert.equal(workMinutes(at('2027-01-04T12:00'), at('2027-01-04T11:00'), H), 0)
  same(addWorkMinutes(at('2027-01-04T10:00'), 9 * 60, H), '2027-01-05T10:00')
})

test('working or not, and when the day ended', () => {
  assert.equal(isWorkTime(at('2027-01-04T09:00'), H), true)
  assert.equal(isWorkTime(at('2027-01-04T18:00'), H), false)
  assert.equal(isWorkTime(at('2027-01-10T12:00'), H), false)
  same(lastWorkEnd(at('2027-01-04T10:00'), H), '2027-01-02T18:00')
  same(lastWorkEnd(at('2027-01-04T18:00'), H), '2027-01-04T18:00')
  same(addWorkMinutes(at('2027-01-04T23:00'), 15, { days: {} }), '2027-01-04T23:15') // no schedule: plain time, no endless loop
})

test('norms of the stages and limits of the parameters', () => {
  const norms = defaultParams('stuck')
  same(stuckSince('qualified', at('2027-01-04T15:00'), norms, H), '2027-01-06T15:00')
  same(stuckSince('in_work', at('2027-01-09T15:00'), norms, H), '2027-01-11T09:00') // not on a day off
  assert.equal(stuckSince('lesson_booked', at('2027-01-04T15:00'), norms, H), null)
  assert.throws(() => cleanParams('no_answer', { minutes: 5 }), /15/)
  assert.deepEqual(cleanParams('distribution', { people: { a: { share: 2 } }, hacked: 1 }), { people: { a: { on: true, share: 2 } } })
})
