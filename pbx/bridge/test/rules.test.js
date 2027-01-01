// Who may be called, when the school is open, how numbers look.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { forTrunk, normal } from '../src/phone.js'
import { isOpen } from '../src/time.js'
import { createLimits } from '../src/limits.js'
import { createPlan } from '../src/plan.js'
import { config, log } from './helpers.js'

const limits = async (settings, onLimit = () => {}) => { const l = createLimits({ cfg: await config(), log, onLimit }); await l.start(); l.set(settings); return l }

test('numbers come in any look', () => {
  for (const raw of ['+998 (90) 123-45-67', '901234567', '8901234567', '00998901234567', '810998901234567', 'sip:+998901234567@op.test;user=phone']) assert.equal(normal(raw), '998901234567', raw)
  assert.equal(normal('74951234567'), '74951234567')
  assert.deepEqual(['998', '+998', '9'].map(f => forTrunk('998901234567', f)), ['998901234567', '+998901234567', '901234567'])
  assert.equal(forTrunk('103', '+998'), '103')
})

test('only Uzbekistan, emergency numbers and what the owner allowed', async () => {
  const l = await limits({ allow: ['77272*', '74951234567'] })
  for (const n of ['998901234567', '103', '112', '77272555555', '74951234567']) assert.equal(l.refuse('201', n), null, n)
  for (const n of ['74951234568', '77011234567', '12025550123', '99890123456', '9989012345678', '', '*72', '8820123456789']) assert.equal(l.refuse('202', n), 'number', n)
})

test('the limit of a day stops calls, except emergency ones', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-01T08:00:00Z') })
  let told = null
  const l = await limits({ limits: { minutes: 3, cost: 1000, price: 200 } }, x => { told = x })
  l.begin('c1', 'PJSIP/trunk-1')
  assert.equal(l.maxSec(), 180)
  t.mock.timers.tick(61_000)
  assert.equal(l.maxSec(), 60) // a minute that has begun is paid in full
  l.end('c1')
  assert.deepEqual([l.usage().minutes, l.usage().cost], [2, 400])
  l.begin('c2', 'PJSIP/trunk-2'); t.mock.timers.tick(30_000); l.end('c2')
  assert.equal(l.refuse('202', '998901234567'), 'limit')
  assert.equal(told.minutes, 3)
  assert.equal(l.refuse('202', '103'), null)
  t.mock.timers.setTime(Date.parse('2026-12-01T19:00:01Z')) // midnight in Tashkent
  assert.equal(l.refuse('202', '998901234567'), null)
})

test('the limit of money counts by the price', async () => {
  const l = await limits({ limits: { cost: 1000, price: 300 } })
  assert.equal(l.maxSec(), 180)
})

test('one person: two calls at once, ten a minute', async () => {
  const l = await limits({})
  l.hold('a', '201'); l.hold('b', '201') // from the first ring, not from the answer
  assert.equal(l.refuse('201', '998901234567'), 'busy')
  l.release('a')
  assert.equal(l.refuse('201', '998901234567'), null)
  assert.equal(l.refuse('202', '998901234567'), null)
  const l2 = await limits({})
  for (let i = 0; i < 10; i++) assert.equal(l2.refuse('201', '998901234567'), null)
  assert.equal(l2.refuse('201', '998901234567'), 'busy')
})

test('hours and holidays go by Tashkent', () => {
  const hours = { days: { 1: { start: '09:00', end: '18:00' }, 7: null } }
  const at = (iso) => Date.parse(iso)
  assert.equal(isOpen(hours, [], at('2026-11-30T04:00:00Z')), true) // Monday, 09:00
  assert.equal(isOpen(hours, [], at('2026-11-30T03:59:00Z')), false)
  assert.equal(isOpen(hours, [], at('2026-11-30T13:00:00Z')), false) // 18:00
  assert.equal(isOpen(hours, [], at('2026-11-29T20:00:00Z')), false) // already Monday there, 01:00
  assert.equal(isOpen(hours, ['2026-11-30'], at('2026-11-30T05:00:00Z')), false)
  assert.equal(isOpen(null), true)
})

// ─── What the dialplan is told ───────────────────────────────────────────

async function plan(settings = {}, { route = {}, states = {}, env } = {}) {
  const S = { numbers: [{ number: '998711112233', queue: 'chilonzor' }, { number: '998711114455', queue: 'gone' }], defaultNumber: '998711114455', queues: { chilonzor: {} }, people: [], duty: {}, holidays: [], limits: {}, allow: [], ...settings }
  const people = [{ id: 'e-1', ext: '201', online: true }, { id: 'e-2', ext: '202', online: false }]
  const calls = new Map(), asked = []
  const agents = { byId: id => people.find(p => p.id === id), person: ext => people.find(p => p.ext === ext) || null, free: ext => states[ext] === 'NOT_INUSE' }
  const api = { begin: c => { calls.set(c.uniqueid, { ...c }); return calls.get(c.uniqueid) }, note: (u, p) => Object.assign(calls.get(u), p), of: u => calls.get(u), byId: id => [...calls.values()].find(c => c.id === id) }
  const l = await limits(S)
  return { calls, asked, limits: l, plan: createPlan({ cfg: await config(env), crm: { settings: S, route: async q => { asked.push(q); return route } }, agents, calls: api, limits: l, sounds: { say: (s, lang) => `${s}-${lang || 'any'}` } }) }
}
const incoming = { uniqueid: 'u1', channel: 'PJSIP/trunk-1', callerid: '+998901234567', args: ['998711112233', ''] }

test('a client comes to their manager only if the manager is free', async () => {
  const r = await plan({}, { route: { employeeId: 'e-1' }, states: { 201: 'NOT_INUSE' } })
  const a = await r.plan.in(incoming)
  assert.deepEqual([a.FIRST, a.__QUEUE, a.CLOSED, a.__CLIENT], ['e201', 'chilonzor', 0, '998901234567'])
  for (const more of [{ route: { employeeId: 'e-1' }, states: { 201: 'INUSE' } }, { route: { employeeId: 'e-2' }, states: { 202: 'NOT_INUSE' } }, {}]) assert.equal((await (await plan({}, more)).plan.in(incoming)).FIRST, '')
})

test('an unknown number or a closed branch: everybody\'s queue; a hidden caller is not asked about', async () => {
  const r = await plan()
  assert.equal((await r.plan.in({ ...incoming, args: ['998711114455'] })).__QUEUE, 'all')
  assert.equal((await r.plan.in({ ...incoming, uniqueid: 'u2', args: ['s'] })).__QUEUE, 'all')
  r.asked.length = 0
  await r.plan.in({ ...incoming, uniqueid: 'u3', callerid: 'anonymous' })
  assert.equal(r.asked.length, 0)
})

test('out: refused abroad, without an operator, and for strangers; the number shown is the branch\'s', async () => {
  const from = { uniqueid: 'u1', channel: 'PJSIP/e201-0001' }
  const r = await plan({}, { route: { number: '998711112233' } })
  const good = await r.plan.out({ ...from, args: ['998901234567'] })
  assert.deepEqual([good.ALLOW, good.DIAL_NUMBER, good.SHOW_NUMBER], [1, '998901234567', '998711112233'])
  assert.deepEqual(await r.plan.out({ ...from, args: ['12025550123'] }), { ALLOW: 0, WHY: 28 })
  assert.deepEqual(await r.plan.out({ ...from, channel: 'PJSIP/trunk-0001', args: ['998901234567'] }), { ALLOW: 0, WHY: 21 })
  const lie = await plan({}, { route: { number: '998900000000' } })
  assert.equal((await lie.plan.out({ ...from, args: ['998901234567'] })).SHOW_NUMBER, '998711114455') // never somebody else's number
  const off = await plan({}, { env: { TRUNK_HOST: '' } })
  assert.deepEqual(await off.plan.out({ ...from, args: ['998901234567'] }), { ALLOW: 0, WHY: 34 })
})

test('the mobile on duty obeys the same rules', async () => {
  const abroad = await plan({ duty: { all: { phone: '12025550123' } } })
  await abroad.plan.in(incoming)
  assert.equal((await abroad.plan.mobile(incoming)).MOBILE, '')
  const ok = await plan({ duty: { all: { phone: '901112233', employeeId: 'e-2' } } })
  await ok.plan.in(incoming)
  assert.deepEqual([(await ok.plan.mobile(incoming)).MOBILE, ok.calls.get('u1').duty], ['998901112233', 'e-2'])
})

test('listening: one pass, one person, one time', async () => {
  const r = await plan()
  const c = { id: 'c1', answeredAt: 1, agentChannel: 'PJSIP/e201-0001', uniqueid: 'u9' }
  r.calls.set('u9', c)
  assert.equal(r.plan.allowSpy({ callId: 'c1', mode: 'listen', ext: '201' }), null) // not oneself
  assert.equal(r.plan.allowSpy({ callId: 'c1', mode: 'record', ext: '202' }), null)
  const pass = r.plan.allowSpy({ callId: 'c1', mode: 'whisper', ext: '202' }).slice(4)
  assert.equal((await r.plan.spy({ channel: 'PJSIP/e203-1', args: [pass] })).SPY, '')
  const again = r.plan.allowSpy({ callId: 'c1', mode: 'whisper', ext: '202' }).slice(4)
  assert.deepEqual(await r.plan.spy({ channel: 'PJSIP/e202-1', args: [again] }), { SPY: 'PJSIP/e201-0001', SPY_MODE: 'qwES' })
  assert.equal((await r.plan.spy({ channel: 'PJSIP/e202-1', args: [again] })).SPY, '')
})

test('several calls at once don\'t overrun the limit: they are ended', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.parse('2026-12-01T08:00:00Z') })
  const ended = []
  const l = createLimits({ cfg: await config(), log, onLimit() {}, hangup: c => ended.push(c) })
  await l.start()
  l.set({ limits: { minutes: 10 } })
  for (const n of [1, 2, 3]) l.begin(`c${n}`, `PJSIP/trunk-${n}`)
  t.mock.timers.tick(3 * 60_000)
  assert.deepEqual(ended, [])
  t.mock.timers.tick(20_000)
  assert.deepEqual([...new Set(ended)], ['PJSIP/trunk-1', 'PJSIP/trunk-2', 'PJSIP/trunk-3'])
  l.stop()
})

test('the browser names only its own new call', async () => {
  const r = await plan()
  const v7 = (ms) => { const h = ms.toString(16).padStart(12, '0'); return `${h.slice(0, 8)}-${h.slice(8)}-7abc-8abc-0123456789ab` }
  const call = async (id, u) => { const a = await r.plan.out({ uniqueid: u, channel: 'PJSIP/e201-1', args: ['998901234567', id] }); r.limits.release(a.__CALLID); return a.__CALLID }
  const mine = v7(Date.now())
  assert.equal(await call(mine.toUpperCase(), 'u1'), mine)
  assert.notEqual(await call(mine, 'u2'), mine) // taken once
  const old = v7(Date.now() - 600_000)
  assert.notEqual(await call(old, 'u3'), old)
  const other = '3f2504e0-4f89-41d3-9a0c-0305e82c3301' // of a call that came in
  assert.notEqual(await call(other, 'u4'), other)
})

test('no dial follows a phone that says "moved": the way around every limit', async () => {
  const text = await readFile(new URL('../../asterisk/conf/extensions.conf', import.meta.url), 'utf8')
  const dials = text.split('\n').filter(l => !l.trim().startsWith(';')).flatMap(l => l.match(/\b(Dial|Queue)\(.*/g) || [])
  assert.equal(dials.length, 8)
  for (const d of dials) assert.match(d, /^Dial\([^,]+,[^,]+,i|^Queue\(.*,rib\(/, d)
})
