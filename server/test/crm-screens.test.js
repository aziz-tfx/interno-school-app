// What the CRM screens stand on: the «Сегодня» queue, next task on cards,
// branch filter, and the «next task» / «stage fields» switches.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { suggestedPlan } from './mapping.js'
import { createLead, addActivity } from '../src/crm/service.js'

const ctx = setup()
const owner = () => ctx.as('owner'), sales = () => ctx.as('sales')
const inHours = (h) => new Date(Date.now() + h * 3600_000).toISOString()
const names = (list) => list.items.map(i => i.lead.contact.name).sort()
let pipeline, st
const made = {}
const make = async (name, extra = {}) => (made[name] = await createLead(ctx.pool, 'school-a', {
  contact: { name, phone: `90${String(1000000 + Object.keys(made).length)}` }, source: 'instagram', responsibleId: 'e-sales', ...extra,
}))

test('set up: standard funnels, deals of two branches', async () => {
  assert.equal((await owner().post('/api/crm/mapping', await suggestedPlan(owner()))).statusCode, 200)
  pipeline = (await owner().get('/api/crm/pipelines')).json().find(p => p.code === 'sales')
  st = Object.fromEntries(pipeline.stages.map(s => [s.code, s.id]))
  await ctx.pool.query(`UPDATE employees SET data = data || '{"branch":"tashkent"}' WHERE id = 'e-sales'`)
  await make('Новый')
  await make('Свободный', { responsibleId: null, branchId: 'samarkand' })
  await make('Без плана', { createdAt: inHours(-24 * 20) })
  await make('Просрочен', { branchId: 'branch-doc' })
  await make('Пропущенный звонок')
  await make('Закрыт', { stageId: st.lost })
  for (const n of ['Просрочен', 'Пропущенный звонок']) await ctx.phoneCall(made[n].id)
  await owner().post('/api/crm/tasks', { leadId: made['Просрочен'].id, text: 'Позже', dueAt: inHours(48), assigneeId: 'e-sales' })
  await owner().post('/api/crm/tasks', { leadId: made['Просрочен'].id, text: 'Перезвонить', dueAt: inHours(-3), assigneeId: 'e-sales' })
  await addActivity(ctx.pool, 'school-a', { leadId: made['Пропущенный звонок'].id, contactId: made['Пропущенный звонок'].contact_id, type: 'call', direction: 'in', meta: { answered: false } })
})

test('«Сегодня»: each kind of work in its own list, once', async () => {
  const q = (await sales().get('/api/crm/today')).json()
  assert.deepEqual(names(q.missed), ['Пропущенный звонок'])
  assert.deepEqual(names(q.leads), ['Новый', 'Свободный'])
  assert.equal(q.leads.items[0].takeStageId, st.new)
  assert.deepEqual([q.canWrite, q.nextTaskRequired], [true, false])
  assert.deepEqual(q.overdue.items.map(t => [t.text, t.lead.contact.name, t.needsNext]), [['Перезвонить', 'Просрочен', false]])
  assert.deepEqual(names(q.idle), ['Без плана', 'Пропущенный звонок'])
  assert.equal(q.team, null) // a manager's queue has no team

  // calling back takes the client off the list; so does planning to
  await ctx.phoneCall(made['Пропущенный звонок'].id)
  assert.equal((await sales().get('/api/crm/today')).json().missed.total, 0)
  const plan = (await sales().post('/api/crm/tasks', { leadId: made['Новый'].id, text: 'Написать вечером', dueAt: inHours(1) })).json()
  assert.deepEqual(names((await sales().get('/api/crm/today')).json().leads), ['Свободный'])
  await ctx.pool.query('DELETE FROM crm_tasks WHERE id = $1', [plan.id])
})

test('the head sees the team; other schools and teachers see nothing', async () => {
  const q = (await owner().get('/api/crm/today?assigneeId=all')).json()
  assert.deepEqual(q.team.find(r => r.responsibleId === 'e-sales'), { responsibleId: 'e-sales', open: 4, unanswered: 1, noTask: 3, overdue: 1 })
  assert.equal(q.team.find(r => r.responsibleId === null).unanswered, 1)
  assert.equal((await owner().get('/api/crm/today')).json().overdue.total, 0) // nothing of my own
  assert.equal((await ctx.as('teacher').get('/api/crm/today')).statusCode, 403)
  const other = (await ctx.as('otherOwner').get('/api/crm/today?assigneeId=all')).json()
  assert.deepEqual([other.leads.total, other.overdue.total, other.idle.total, other.team], [0, 0, 0, []])
})

test('the board: next task, how many deals have an amount, open deals per funnel', async () => {
  await owner().patch(`/api/crm/leads/${made['Новый'].id}`, { amount: 5000000 })
  const b = (await sales().get(`/api/crm/board?pipelineId=${pipeline.id}`)).json()
  const inbox = b.stages.find(s => s.code === 'inbox')
  assert.deepEqual([inbox.count, inbox.withAmount, inbox.amount], [5, 1, 5000000])
  assert.equal(b.openCounts[pipeline.id], 5)
  assert.equal(inbox.leads[0].id, made['Новый'].id) // last changed first
  assert.equal(inbox.leads.find(l => l.id === made['Просрочен'].id).nextTaskText, 'Перезвонить')
  assert.equal(inbox.leads.find(l => l.id === made['Без плана'].id).nextTaskAt, null)
  const { items } = (await sales().get('/api/crm/leads?tasks=overdue')).json()
  assert.deepEqual(items.map(l => l.nextTaskText), ['Перезвонить'])
})

test('branch filter takes every spelling; a deal without a branch goes with its manager', async () => {
  const by = async (b) => (await owner().get(`/api/crm/leads?branchId=${b}&status=open`)).json().items.map(l => l.title).sort()
  assert.deepEqual(await by('samarkand'), ['Свободный'])
  assert.deepEqual(await by('tashkent,branch-doc'), ['Без плана', 'Новый', 'Пропущенный звонок', 'Просрочен'])
})

test('format and language are kept; anything else is refused', async () => {
  const url = `/api/crm/leads/${made['Новый'].id}`
  const l = (await sales().patch(url, { format: 'online', language: 'uz' })).json()
  assert.deepEqual([l.format, l.language], ['online', 'uz'])
  assert.equal((await sales().patch(url, { format: 'по почте' })).statusCode, 400)
  assert.equal((await sales().patch(url, { format: null })).json().format, null)
})

test('stage fields: off — no questions; on — the stage needs course, branch and format', async () => {
  const url = `/api/crm/leads/${made['Новый'].id}`
  assert.equal((await sales().patch(url, { stageId: st.qualified })).statusCode, 200)
  await sales().patch(url, { stageId: st.new })
  assert.equal((await owner().patch('/api/crm/settings', { stageFields: true })).json().stageFields, true)
  const no = await sales().patch(url, { stageId: st.qualified, courseId: 'c1' })
  assert.equal(no.statusCode, 400)
  assert.match(no.json().error, /филиал, формат/)
  assert.equal((await sales().patch(url, { stageId: st.in_work })).statusCode, 200)
  const ok = await sales().patch(url, { stageId: st.qualified, courseId: 'c1', branchId: 'tashkent', format: 'offline' })
  assert.equal(ok.json().stageId, st.qualified)
  assert.equal((await sales().patch(`/api/crm/leads/${made['Без плана'].id}`, { stageId: st.terms })).statusCode, 400)
})

test('next task: closing the last one takes the next with it', async () => {
  const task = async (lead, text) => (await owner().post('/api/crm/tasks', { leadId: made[lead].id, text, dueAt: inHours(2), assigneeId: 'e-sales' })).json()
  const a = await task('Без плана', 'Первая')
  const listed = (await sales().get(`/api/crm/tasks?leadId=${a.leadId}`)).json()[0]
  assert.equal(listed.needsNext, true)
  // off: allowed
  assert.equal((await sales().patch(`/api/crm/tasks/${a.id}`, { done: true })).statusCode, 200)
  await sales().patch(`/api/crm/tasks/${a.id}`, { done: false })

  await owner().patch('/api/crm/settings', { nextTask: true })
  assert.equal((await sales().patch(`/api/crm/tasks/${a.id}`, { done: true })).statusCode, 400)
  const bad = await sales().patch(`/api/crm/tasks/${a.id}`, { done: true, next: { text: 'Вторая', dueAt: 'завтра' } })
  assert.equal(bad.statusCode, 400)
  assert.equal((await sales().get(`/api/crm/tasks?leadId=${a.leadId}`)).json().length, 1) // nothing half-done

  assert.ok((await sales().patch(`/api/crm/tasks/${a.id}`, { done: true, next: { text: 'Вторая', dueAt: inHours(30) } })).json().doneAt)
  const [b] = (await sales().get(`/api/crm/tasks?leadId=${a.leadId}`)).json()
  assert.deepEqual([b.text, b.assigneeId, b.needsNext], ['Вторая', 'e-sales', true])

  // a second open task, or a closed deal: nothing to ask
  const c = await task('Без плана', 'Третья')
  assert.equal((await sales().patch(`/api/crm/tasks/${c.id}`, { done: true })).statusCode, 200)
  const reason = (await owner().get('/api/crm/loss-reasons')).json().find(r => !r.needsComment)
  await sales().patch(`/api/crm/leads/${a.leadId}`, { stageId: st.lost, lossReasonId: reason.id })
  assert.equal((await sales().patch(`/api/crm/tasks/${b.id}`, { done: true })).statusCode, 200)
})

test('my task on a deal I may not see closes without planning that deal', async () => {
  await owner().patch('/api/crm/settings', { access: true })
  await make('Чужой', { responsibleId: 'e-owner', branchId: 'tashkent' })
  const t = (await owner().post('/api/crm/tasks', { leadId: made['Чужой'].id, text: 'Помоги', dueAt: inHours(-1), assigneeId: 'e-sales' })).json()
  const item = (await sales().get('/api/crm/today')).json().overdue.items.find(x => x.id === t.id)
  assert.deepEqual([item.lead, item.leadId, item.needsNext], [null, null, false])
  assert.equal((await sales().patch(`/api/crm/tasks/${t.id}`, { done: true })).statusCode, 200)
})
