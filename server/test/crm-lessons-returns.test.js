// Open lessons (section 5.2) and «Возврат лидов» (section 7) of docs/ТЗ_CRM.md.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { suggestedPlan } from './mapping.js'
import { tx } from '../src/db.js'
import { loadRules } from '../src/crm/rules.js'
import { createLead } from '../src/crm/service.js'
import { remindLessons, remindUnmarked, agentLessons, agentBook } from '../src/crm/lessons.js'
import { queueReturns, wakePostponed } from '../src/crm/returns.js'
import { runRules } from '../src/crm/watch.js'

const ctx = setup()
const T = 'school-a'
const owner = () => ctx.as('owner')
const sales = () => ctx.as('sales')
const q = async (sql, params = []) => (await ctx.pool.query(sql, params)).rows
const rules = () => loadRules(ctx.pool, T)
const ok = (r, code = 200) => { assert.equal(r.statusCode, code, r.body); return r.json() }
const HOUR = 3_600_000
const DAY = 24 * HOUR
const today = new Date(Date.now() + 5 * HOUR).toISOString().slice(0, 10)
/** hh:mm Tashkent, n days from now */
const at = (time, n = 0) => new Date(new Date(`${today}T${time}:00+05:00`).getTime() + n * DAY)

let funnels, reasons, phone = 0
const stage = (code, funnel = 'sales') => funnels.find(p => p.code === funnel).stages.find(s => s.code === code)
const reason = (code) => reasons.find(r => r.code === code).id
const rule = async (key, enabled, params) => ok(await owner().patch(`/api/crm/settings/rules/${key}`, { enabled, params }))
const deal = ({ phone: n, name, telegramId, ...extra } = {}) => tx(ctx.pool, db => createLead(db, T, {
  source: 'instagram', responsibleId: 'e-sales', contact: { name: name || `Клиент ${++phone}`, phone: n || `+9989080${String(++phone).padStart(5, '0')}`, telegramId }, ...extra }))
const lead = async (id) => (await q('SELECT l.*, s.code AS stage, s.kind FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id WHERE l.id = $1', [id]))[0]
const tasks = (id) => q('SELECT * FROM crm_tasks WHERE lead_id = $1 AND done_at IS NULL ORDER BY created_at', [id])
const lesson = async (startsAt, extra = {}) => ok(await owner().post('/api/crm/lessons', { branchId: 'tashkent', courseId: 'k1', language: 'uz', startsAt: startsAt.toISOString(), seats: 2, ...extra }), 201)
const book = (lessonId, leadId, who = sales()) => who.post(`/api/crm/lessons/${lessonId}/bookings`, { leadId })
const mark = async (id, status) => ok(await sales().patch(`/api/crm/bookings/${id}`, { status }))
const startedAgo = (id, hours) => q('UPDATE crm_open_lessons SET starts_at = $2 WHERE id = $1', [id, new Date(Date.now() - hours * HOUR)])

test('set-up', async () => {
  ok(await owner().post('/api/crm/mapping', await suggestedPlan(owner())))
  funnels = ok(await owner().get('/api/crm/pipelines'))
  reasons = ok(await owner().get('/api/crm/loss-reasons'))
  await q('INSERT INTO branches (id, tenant_id, data) VALUES ($1, $2, $3)', ['tashkent', T, { name: 'Ташкент', address: 'Чиланзар, 5' }])
  await q('INSERT INTO courses (id, tenant_id, data) VALUES ($1, $2, $3)', ['k1', T, { name: 'Дизайн интерьера' }])
  const settings = (await q(`SELECT 1 FROM crm_rules WHERE enabled`))
  assert.equal(settings.length, 0)
  await rule('lessons', true)
})

test('lessons: places, one booking per client, the deal follows', async () => {
  assert.equal((await sales().post('/api/crm/lessons', { branchId: 'tashkent', startsAt: at('18:00', 2).toISOString(), seats: 5 })).statusCode, 403)
  assert.equal((await owner().post('/api/crm/lessons', { branchId: 'tashkent', startsAt: at('18:00', -2).toISOString(), seats: 5 })).statusCode, 400)
  const a = await lesson(at('18:00', 2))
  const b = await lesson(at('18:00', 3))
  const l = await deal()
  ok(await book(a.id, l.id), 201)
  ok(await book(a.id, l.id), 201) // a second tap
  let now = await lead(l.id)
  assert.equal(now.stage, 'lesson_booked')
  assert.deepEqual([now.branch_id, now.course_id, now.language], ['tashkent', 'k1', 'uz'], 'what the deal lacked comes from the lesson')
  // the last place goes to one of two
  const [x, y] = [await deal(), await deal()]
  const both = await Promise.all([book(a.id, x.id), book(a.id, y.id)])
  assert.deepEqual(both.map(r => r.statusCode).sort(), [201, 400])
  assert.deepEqual(ok(await sales().get('/api/crm/lessons/free')).map(f => f.id), [b.id])
  // to another day
  ok(await book(b.id, l.id), 201)
  const card = ok(await sales().get(`/api/crm/leads/${l.id}`))
  assert.deepEqual(card.bookings.map(k => k.status), ['booked', 'moved'])
  assert.equal(ok(await sales().get('/api/crm/lessons/free')).length, 2)
  assert.equal((await owner().patch(`/api/crm/lessons/${b.id}`, { seats: 0 })).statusCode, 400)
  const list = ok(await sales().get(`/api/crm/lessons?from=${today}&to=${at('12:00', 3).toISOString().slice(0, 10)}`))
  assert.equal(list.items.length, 2)
  assert.equal(list.items[1].bookings[0].leadId, l.id)
  assert.equal(list.canPlan, false)
})

test('lessons: came, missed twice, a correction, a cancelled lesson', async () => {
  const l = await deal()
  const first = await lesson(at('18:00', 2))
  const b1 = ok(await book(first.id, l.id), 201)
  assert.equal((await sales().patch(`/api/crm/bookings/${b1.id}`, { status: 'missed' })).statusCode, 400, 'not yet')
  await mark(b1.id, 'confirmed')
  await startedAgo(first.id, 1)
  assert.equal((await mark(b1.id, 'came')).status, 'came')
  assert.equal((await lead(l.id)).stage, 'lesson_visited')
  // tapped by mistake
  assert.equal((await mark(b1.id, 'missed')).misses, 1)
  assert.equal((await lead(l.id)).stage, 'qualified')
  assert.deepEqual((await tasks(l.id)).map(t => t.text), ['Перенести урок: клиент не пришёл'])
  await mark(b1.id, 'came')
  assert.equal((await lead(l.id)).stage, 'lesson_visited')
  assert.equal((await tasks(l.id)).length, 0)
  await mark(b1.id, 'missed')
  assert.equal((await tasks(l.id)).length, 1, 'the task is back')
  const second = await lesson(at('18:00', 4))
  const b2 = ok(await book(second.id, l.id), 201)
  assert.equal((await tasks(l.id)).length, 0, 'the lesson has been moved')
  await startedAgo(second.id, 1)
  assert.equal((await mark(b2.id, 'missed')).misses, 2)
  assert.match((await tasks(l.id))[0].text, /второй раз: договориться о новом или закрыть/)

  const m = await deal()
  const third = await lesson(at('18:00', 5))
  ok(await book(third.id, m.id), 201)
  ok(await owner().post(`/api/crm/lessons/${third.id}/cancel`))
  assert.equal((await lead(m.id)).stage, 'qualified')
  assert.match((await tasks(m.id))[0].text, /отменён: предупредить клиента/)
  assert.equal((await book(third.id, m.id)).statusCode, 400)
})

test('lessons: reminders the day before and 2 hours before — Telegram, else a task; once each', async () => {
  await q(`UPDATE crm_open_lessons SET cancelled_at = now()`)
  const l = await lesson(at('18:00', 5))
  const [tg, noTg] = [await deal({ telegramId: 555, language: 'uz' }), await deal()]
  for (const d of [tg, noTg]) ok(await book(l.id, d.id), 201)
  const sent = []
  const deps = { send: async (token, chat, text) => { sent.push({ chat, text }); return true }, loadTelegram: async () => ({ botToken: 'x' }) }
  const go = async (time, n) => remindLessons(ctx.pool, T, await rules(), { now: at(time, n), ...deps })
  assert.deepEqual(await go('17:00', 4), { sent: 0, tasks: 0 }, 'more than a day ahead')
  assert.deepEqual(await go('23:00', 4), { sent: 0, tasks: 0 }, 'not at night')
  assert.deepEqual(await go('18:30', 4), { sent: 1, tasks: 1 })
  assert.deepEqual(await go('18:40', 4), { sent: 0, tasks: 0 })
  assert.equal(String(sent[0].chat), '555')
  assert.match(sent[0].text, /Ochiq dars yaqinlashdi[\s\S]*Dizayn|Ochiq dars yaqinlashdi[\s\S]*Дизайн интерьера[\s\S]*Ташкент, Чиланзар, 5/)
  assert.match((await tasks(noTg.id))[0].text, /^Позвонить и подтвердить открытый урок/)
  assert.deepEqual(await go('16:05', 5), { sent: 1, tasks: 1 })
  assert.deepEqual(await go('16:10', 5), { sent: 0, tasks: 0 })
  assert.match(sent[1].text, /Ochiq dars bugun/)

  // nobody marked who came
  assert.equal(await remindUnmarked(ctx.pool, T, await rules(), at('20:00', 5)), 0)
  assert.equal(await remindUnmarked(ctx.pool, T, await rules(), at('21:00', 5)), 1)
  assert.equal(await remindUnmarked(ctx.pool, T, await rules(), at('21:30', 5)), 0)
})

test('the AI agent sees free places and books through the same list', async () => {
  const l = await lesson(at('12:00', 6), { seats: 1 })
  const lines = await agentLessons(ctx.pool, T)
  assert.ok(lines.some(x => x.includes(l.id) && /Дизайн интерьера · Ташкент · на узбекском · свободно мест: 1/.test(x)), lines.join('\n'))
  const b = await agentBook(ctx.pool, T, { lessonId: l.id, phone: '+998901230099', name: 'Гость', channel: 'telegram' })
  assert.equal((await lead(b.lead_id)).stage, 'lesson_booked')
  await assert.rejects(agentBook(ctx.pool, T, { lessonId: l.id, phone: '+998901230098', name: 'Второй', channel: 'telegram' }), /нет свободных мест/)
  assert.equal((await q(`SELECT 1 FROM crm_contacts WHERE phones @> ARRAY['998901230098']`)).length, 0, 'nothing is left of a failed booking')
  await rule('lessons', false)
  assert.equal(await agentLessons(ctx.pool, T), null)
})

// ─── «Возврат лидов» ─────────────────────────────────────────────────────

const refuse = async (d, code, daysAgo, extra = {}) => {
  ok(await sales().patch(`/api/crm/leads/${d.id}`, { stageId: stage('lost').id, lossReasonId: reason(code), ...(code === 'other' && { lossComment: 'x' }), ...extra }))
  await q('UPDATE crm_leads SET closed_at = $2, created_at = $3 WHERE id = $1', [d.id, new Date(Date.now() - daysAgo * DAY), new Date(Date.now() - (daysAgo + 5) * DAY)])
  return d
}
const returnOf = async (d) => (await q(`SELECT l.*, s.code AS stage, s.kind FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id WHERE parent_lead_id = $1 AND l.deleted_at IS NULL`, [d.id]))[0]
const queue = async (now = new Date()) => queueReturns(ctx.pool, T, await rules(), now)
/** A clean table; what was returned today no longer counts towards the day's limit. */
const clean = () => q(`UPDATE crm_leads SET deleted_at = now(), created_at = created_at - interval '30 days'`)

test('return: «Дорого» after 14 days, «Просил не беспокоить» never — whatever the settings and the date', async () => {
  await clean()
  const price = await refuse(await deal({ courseId: 'k1' }), 'price', 13)
  const never = await refuse(await deal(), 'never', 100)
  const spam = await refuse(await deal(), 'spam', 100)
  const branch = await refuse(await deal(), 'no_branch', 0)
  // asked not to be disturbed once, refused for another reason later
  const twice = await refuse(await deal({ phone: '+998901112299' }), 'never', 90)
  const later = await refuse(await deal({ phone: '+998901112299' }), 'price', 30)
  assert.deepEqual(await runRules(ctx.pool, T), {}, 'the rule is off')
  await rule('return_leads', true)
  assert.equal(await queue(), 1)
  assert.ok(await returnOf(branch), '«Нет филиала рядом» — at once')
  assert.equal(await returnOf(price), undefined)
  assert.equal(await queue(new Date(Date.now() + DAY + 1000)), 1)
  const back = await returnOf(price)
  assert.deepEqual([back.stage, back.responsible_id, back.origin_source, back.course_id], ['to_return', 'e-sales', 'instagram', 'k1'])
  assert.equal(await queue(new Date(Date.now() + 90 * DAY)), 0)
  for (const d of [never, spam, twice, later]) assert.equal(await returnOf(d), undefined)
  assert.equal((await owner().patch(`/api/crm/loss-reasons/${reason('never')}`, { returnable: true })).statusCode, 400)
  assert.equal((await lead(price.id)).stage, 'lost')
  // it is not a request nobody has answered
  const t = ok(await sales().get('/api/crm/today'))
  assert.equal(t.leads.total, 0)
  assert.equal(t.returns.total, 2)
  assert.equal(ok(await sales().get('/api/notifications')).items.filter(i => i.type === 'lead_new').length, 0)
})

test('return: who has an open deal or studies already is left alone; the day limit; the date the client named', async () => {
  await clean()
  const busy = await refuse(await deal({ phone: '+998901113301' }), 'price', 20)
  await deal({ phone: '+998901113301' })
  await q(`INSERT INTO students (id, tenant_id, data) VALUES ('st-r', $1, '{"name":"У","status":"active"}')`, [T])
  const student = await refuse(await deal(), 'price', 20)
  await q(`UPDATE crm_contacts SET student_id = 'st-r' WHERE id = $1`, [student.contact_id])
  assert.equal(await queue(), 0)
  const dated = await refuse(await deal(), 'money', 1, { returnOn: at('12:00', 3).toISOString().slice(0, 10) })
  const undated = await refuse(await deal(), 'money', 40)
  assert.equal(await queue(), 1)
  assert.ok(await returnOf(undated))
  assert.equal(await returnOf(dated), undefined)
  assert.equal(await queue(at('09:00', 3)), 1)
  assert.ok(await returnOf(dated))
  assert.equal(await returnOf(busy), undefined)

  await clean()
  await rule('return_leads', true, { perDay: 3 })
  for (let i = 0; i < 5; i++) await refuse(await deal(), 'price', 20 + i)
  await refuse(await deal(), 'price', 300) // older than 6 months
  // two servers at once keep to the limit too
  const got = await Promise.all([queue(), queue()])
  assert.equal(got[0] + got[1], 3)
  assert.equal(await queue(), 0)
  assert.equal(await queue(new Date(Date.now() + DAY)), 2)
  await rule('return_leads', true, { perDay: 500 })
})

test('return: refusals from amo by the text of their reason', async () => {
  await clean()
  const [a, b, c] = [await deal(), await deal(), await deal()]
  for (const [d, text] of [[a, 'дорого для клиента'], [b, 'Просил больше не звонить'], [c, 'Спам']]) {
    await q(`UPDATE crm_leads SET stage_id = $2, loss_reason = $3, closed_at = now() - interval '20 days', amo_id = $4 WHERE id = $1`, [d.id, stage('lost').id, text, ++phone])
  }
  assert.equal(await queue(), 1)
  assert.ok(await returnOf(a))
})

test('return: a new group brings «Не подходит расписание» back early, for its course and branch only', async () => {
  await clean()
  const here = await refuse(await deal({ courseId: 'k1', branchId: 'tashkent' }), 'schedule', 3)
  const there = await refuse(await deal({ courseId: 'k1', branchId: 'samarkand' }), 'schedule', 3)
  assert.equal(await queue(), 0)
  await q(`INSERT INTO groups (id, tenant_id, data) VALUES ('g-new', $1, '{"name":"Д-20","course":"Дизайн интерьера","branch":"tashkent","status":"active"}')`, [T])
  assert.equal(await queue(new Date(Date.now() + 1000)), 1)
  assert.ok(await returnOf(here))
  assert.equal(await returnOf(there), undefined)
})

test('return: calls move it, five silent attempts end it', async () => {
  await clean()
  const [a, b] = [await refuse(await deal(), 'price', 20), await refuse(await deal(), 'price', 20)]
  await queue()
  const [ra, rb] = [await returnOf(a), await returnOf(b)]
  await ctx.phoneCall(ra.id, { meta: { answered: false } })
  assert.equal((await lead(ra.id)).stage, 'in_work')
  for (let i = 0; i < 3; i++) await ctx.phoneCall(ra.id, { meta: { answered: false } })
  assert.equal((await lead(ra.id)).stage, 'in_work')
  assert.equal(ok(await sales().get(`/api/crm/leads/${ra.id}`)).returned.attempts, 4)
  await ctx.phoneCall(ra.id, { meta: { answered: false } })
  assert.equal((await lead(ra.id)).stage, 'lost')
  await ctx.phoneCall(rb.id, { meta: { answered: true } })
  assert.equal((await lead(rb.id)).stage, 'contacted')
  assert.equal(await queue(new Date(Date.now() + 60 * DAY)), 0, 'a final refusal is final')
})

test('return: postponed until the day the client named', async () => {
  await clean()
  const a = await refuse(await deal(), 'price', 20)
  await queue()
  const r = await returnOf(a)
  const move = (body) => sales().patch(`/api/crm/leads/${r.id}`, { stageId: stage('postponed', 'return').id, ...body })
  assert.equal((await move({})).statusCode, 400)
  ok(await move({ returnOn: at('12:00', 4).toISOString().slice(0, 10) }))
  assert.equal(await wakePostponed(ctx.pool, T, await rules(), at('09:00', 3)), 0)
  assert.equal(await wakePostponed(ctx.pool, T, await rules(), at('09:00', 4)), 1)
  assert.equal((await lead(r.id)).stage, 'in_work')
  assert.equal((await tasks(r.id)).length, 1)
})

test('return: brought back → a new deal, the first source kept, the old month of the report untouched', async () => {
  await clean()
  const old = await refuse(await deal({ courseId: 'k1', amount: 5_000_000 }), 'price', 40)
  await q(`UPDATE crm_activities SET created_at = now() - interval '45 days' WHERE lead_id = $1`, [old.id])
  const month = [new Date(Date.now() - 60 * DAY), new Date(Date.now() - 30 * DAY)].map(d => d.toISOString().slice(0, 10))
  const report = async () => JSON.stringify(ok(await owner().get(`/api/crm/analytics/funnel?pipelineId=${stage('new').pipelineId}&from=${month[0]}&to=${month[1]}`)))
  const before = await report()
  await queue()
  const r = await returnOf(old)
  const seen = ok(await sales().get(`/api/crm/leads/${r.id}`)).returned
  assert.deepEqual([seen.reason, seen.reasonCode, seen.courseId, seen.times], ['Дорого', 'price', 'k1', 0])
  ok(await sales().patch(`/api/crm/leads/${r.id}`, { stageId: stage('won', 'return').id }))
  const fresh = await returnOf(r)
  for (const [from, to] of [[old, r], [r, fresh]]) assert.equal(ok(await sales().get(`/api/crm/leads/${from.id}`)).continuedBy, to.id)
  assert.equal(ok(await sales().get(`/api/crm/leads/${fresh.id}`)).continuedBy, null)
  assert.deepEqual([fresh.stage, fresh.source, fresh.origin_source, fresh.tags, fresh.responsible_id], ['qualified', 'return', 'instagram', ['Возврат'], 'e-sales'])
  assert.equal(ok(await sales().get(`/api/crm/leads/${fresh.id}`)).returned.times, 1)
  assert.equal(await report(), before)
  assert.equal((await lead(old.id)).stage, 'lost')

  // refused again and again: no more than three returns
  let current = fresh
  for (let i = 2; i <= 3; i++) {
    await refuse(current, 'price', 20)
    assert.equal(await queue(), 1, `return ${i}`)
    const next = await returnOf(current)
    ok(await sales().patch(`/api/crm/leads/${next.id}`, { stageId: stage('won', 'return').id }))
    current = await returnOf(next)
    assert.equal(current.origin_source, 'instagram')
  }
  await refuse(current, 'price', 20)
  assert.equal(await queue(), 0, 'not a fourth time')
})

test('two rules: the client writes themselves while in «Возврат», and the distribution is on', async () => {
  await clean()
  const old = await refuse(await deal({ phone: '+998901114455' }), 'price', 20)
  await queue()
  const r = await returnOf(old)
  await rule('distribution', true)
  ok(await sales().post('/api/crm/line', { online: true }))
  const fresh = await deal({ phone: '+998901114455', responsibleId: null, source: 'telegram' })
  assert.equal((await lead(r.id)).stage, 'won')
  assert.deepEqual([fresh.responsible_id, fresh.parent_lead_id, fresh.origin_source, fresh.tags], ['e-sales', r.id, 'instagram', ['Возврат']])
  assert.equal((await lead(fresh.id)).stage, 'new')
  assert.equal(ok(await sales().get('/api/notifications')).items.filter(i => i.type === 'came_back').length, 1)
  assert.equal((await q(`SELECT 1 FROM crm_leads WHERE contact_id = $1 AND deleted_at IS NULL`, [old.contact_id])).length, 3)
})
