// Existing funnels (from amo or made by hand) are put in line with the three
// standard ones without losing deals, history or the amo import.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { suggestedPlan } from './mapping.js'
import { importFromAmo } from '../src/crm/amoImport.js'

const ctx = setup()
const owner = () => ctx.as('owner')
const T = 1767225600

// A tiny amoCRM: one funnel with stages that have no pair of their own
const amoStages = [
  { id: 1, name: 'Неразобранное', sort: 10, type: 1 }, { id: 2, name: 'Первичный контакт', sort: 20 }, { id: 3, name: 'Недозвон', sort: 30 },
  { id: 4, name: 'Пробный урок', sort: 40 }, { id: 5, name: 'VIP-клиенты', sort: 50 },
  { id: 142, name: 'Успешно реализовано', sort: 10000 }, { id: 143, name: 'Закрыто и не реализовано', sort: 11000 },
]
const amoLeads = [[11, 2], [12, 3], [13, 3], [14, 4], [15, 5], [16, 142]].map(([id, status_id]) => ({
  id, name: `Сделка ${id}`, pipeline_id: 100, status_id, price: 0, created_at: T, updated_at: T, ...(status_id === 142 && { closed_at: T }),
}))
const amo = {
  async get(path) {
    if (path.startsWith('/api/v4/leads/pipelines')) {
      return { _embedded: { pipelines: [{ id: 100, name: 'Воронка amo', sort: 1, is_main: true, _embedded: { statuses: amoStages } }] } }
    }
    if (path.startsWith('/api/v4/leads?')) return { _embedded: { leads: amoLeads } }
    return null
  },
}
const runImport = () => importFromAmo({ pool: ctx.pool, tenantId: 'school-a', amo })
const pipes = async () => (await owner().get('/api/crm/pipelines')).json()
const stageOf = async (n) => (await ctx.pool.query(
  'SELECT s.name, s.code FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id WHERE l.amo_id = $1', [n])).rows[0]

test('the screen shows what there is and suggests; nothing changes before «Применить»', async () => {
  await runImport()
  const before = await pipes()
  assert.equal((await ctx.as('sales').get('/api/crm/mapping')).statusCode, 403)
  const m = (await owner().get('/api/crm/mapping')).json()
  assert.equal(m.applied, false)
  const p = m.pipelines[0]
  assert.equal(m.chosen.sales, p.id)
  assert.deepEqual([m.chosen.postpay, m.chosen.return], [null, null])
  const guess = Object.fromEntries(p.stages.map(s => [s.name, [m.suggestions.sales[p.id][s.id], s.leads]]))
  assert.deepEqual(guess, {
    'Неразобранное': ['inbox', 0], 'Первичный контакт': ['in_work', 1], 'Недозвон': ['in_work', 2], 'Пробный урок': ['lesson_booked', 1],
    'VIP-клиенты': ['keep', 1], 'Успешно реализовано': ['won', 1], 'Закрыто и не реализовано': ['lost', 0],
  })
  assert.deepEqual(await pipes(), before)
})

test('a wrong mapping is refused as a whole', async () => {
  const before = await pipes()
  const plan = await suggestedPlan(owner())
  const id = (name) => before[0].stages.find(s => s.name === name).id
  const bad = (stages) => ({ ...plan, sales: { ...plan.sales, stages: { ...plan.sales.stages, ...stages } } })
  assert.equal((await owner().post('/api/crm/mapping', bad({ [id('VIP-клиенты')]: 'won' }))).statusCode, 400)
  assert.equal((await owner().post('/api/crm/mapping', bad({ [id('Успешно реализовано')]: 'keep' }))).statusCode, 400)
  assert.equal((await owner().post('/api/crm/mapping', { ...plan, postpay: plan.sales })).statusCode, 400)
  assert.deepEqual(await pipes(), before)
})

test('applied: three funnels, deals keep their place, similar stages become one', async () => {
  const history = (await ctx.pool.query('SELECT count(*)::int AS n FROM crm_activities')).rows[0].n
  const res = await owner().post('/api/crm/mapping', await suggestedPlan(owner()))
  assert.equal(res.statusCode, 200, res.body)
  assert.deepEqual([res.json().merged, res.json().movedLeads], [1, 2])

  const all = await pipes()
  assert.deepEqual(all.map(p => p.code).sort(), ['postpay', 'return', 'sales'])
  const sales = all.find(p => p.code === 'sales')
  assert.deepEqual([sales.isDefault, sales.name], [true, 'Первичная продажа'])
  assert.deepEqual(sales.stages.map(s => s.name), [
    'Неразобранное', 'Новая заявка', 'Взято в работу', 'Квалифицирован', 'Записан на урок', 'Посетил урок', 'Условия согласованы',
    'VIP-клиенты', 'Бронь', 'Успешно реализовано', 'Закрыто и не реализовано',
  ])
  assert.deepEqual(sales.mergedStages.map(s => s.name), ['Недозвон'])
  const placed = []
  for (const n of [11, 12, 13, 14, 15, 16]) placed.push((await stageOf(n)).name)
  assert.deepEqual(placed, ['Взято в работу', 'Взято в работу', 'Взято в работу', 'Записан на урок', 'VIP-клиенты', 'Успешно реализовано'])
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM crm_activities')).rows[0].n, history, 'no invented history')
  assert.equal((await ctx.pool.query('SELECT count(*)::int AS n FROM crm_stage_moves')).rows[0].n, 2, 'the old places are kept')

  // the funnel report still knows the deals that were on the folded stage
  const f = (await owner().get(`/api/crm/analytics/funnel?pipelineId=${sales.id}&from=2025-12-31&to=2026-01-02`)).json()
  assert.equal(f.stages.find(s => s.name === 'Взято в работу').reached, 6)

  const won = sales.stages.find(s => s.code === 'won')
  assert.equal((await owner().delete(`/api/crm/stages/${sales.stages.find(s => s.code === 'booking').id}`)).statusCode, 400)
  assert.equal((await owner().patch(`/api/crm/stages/${won.id}`, { kind: 'open' })).statusCode, 400)
  assert.equal((await owner().patch(`/api/crm/stages/${won.id}`, { name: 'Продажа' })).statusCode, 200)
})

test('the amo import afterwards respects the mapping', async () => {
  const before = await pipes()
  // moved in amo onto the folded stage
  amoLeads[0].status_id = 3
  await runImport()
  assert.deepEqual(await pipes(), before)
  assert.equal((await stageOf(11)).name, 'Взято в работу')
  // a deal placed by its payments stays there
  await ctx.pool.query(`UPDATE crm_leads SET stage_by_system = true, stage_id = $1 WHERE amo_id = 14`,
    [before.find(p => p.code === 'sales').stages.find(s => s.code === 'booking').id])
  await runImport()
  assert.equal((await stageOf(14)).code, 'booking')
})

test('applying again is safe and keeps renamed stages', async () => {
  const before = await pipes()
  const m = (await owner().get('/api/crm/mapping')).json()
  assert.equal(m.applied, true)
  const again = await owner().post('/api/crm/mapping', await suggestedPlan(owner()))
  assert.equal(again.statusCode, 200, again.body)
  assert.deepEqual([again.json().created, again.json().renamed, again.json().movedLeads], [0, 0, 0])
  assert.deepEqual((await pipes()).map(p => p.stages.map(s => [s.id, s.name])), before.map(p => p.stages.map(s => [s.id, s.name])))
})

test('loss reasons: the standard list, own ones, archive', async () => {
  const list = (await ctx.as('sales').get('/api/crm/loss-reasons')).json()
  assert.equal(list.length, 12)
  assert.equal(list.find(r => r.nameRu === 'Просил не беспокоить').returnable, false)
  assert.equal((await ctx.as('sales').post('/api/crm/loss-reasons', { nameRu: 'Х' })).statusCode, 403)
  const mine = (await owner().post('/api/crm/loss-reasons', { nameRu: 'Переехал', nameUz: 'Ko‘chib ketdi', returnAfterDays: 90 })).json()
  assert.equal((await owner().post('/api/crm/loss-reasons', { nameRu: 'Переехал' })).statusCode, 409)
  assert.equal((await owner().patch(`/api/crm/loss-reasons/${mine.id}`, { returnAfterDays: null })).json().returnAfterDays, null)
  await owner().delete(`/api/crm/loss-reasons/${mine.id}`)
  assert.equal((await owner().get('/api/crm/loss-reasons')).json().length, 12)
  assert.equal((await ctx.as('otherOwner').patch(`/api/crm/loss-reasons/${mine.id}`, { nameRu: 'x' })).statusCode, 404)
})
