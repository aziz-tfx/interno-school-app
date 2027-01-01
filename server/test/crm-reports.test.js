// «Аналитика» (docs/ТЗ_CRM.md, section 13): the numbers of the reports, the
// lists behind them, and who sees whose.

import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { suggestedPlan } from './mapping.js'
import { computeCountedSaleIds } from '../shared/countedSales.js'
import { sameBranch } from '../shared/branchMatch.js'
import { periodBefore } from '../src/crm/reports/index.js'
import { median } from '../src/crm/reports/world.js'
import { loadRules, workHours } from '../src/crm/rules.js'
import { workMinutes } from '../shared/workTime.js'
import { configureAmoFetch } from '../src/vercel/_lib/amoFetch.js'

const ctx = setup()
const T = 'school-a'
const as = (who) => ctx.as(who)
const owner = () => as('owner')
const q = async (sql, params = []) => (await ctx.pool.query(sql, params)).rows
const ok = (r, code = 200) => { assert.equal(r.statusCode, code, r.body); return r.json() }
const MONTHS = [['2026-09-01', '2026-09-30'], ['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30']]

const BRANCHES = [{ id: 'br-doc-1', name: 'Ташкент' }, { id: 'samarkand', name: 'Самарканд' }]
const STAFF = [
  { id: 'e-owner', role: 'owner', name: 'Азиз' },
  { id: 'e-sales', role: 'sales', name: 'Гулнора', managerId: 'mgr_1' }, // no branch
  { id: 'e-gul', role: 'sales', name: 'Гуля', managerId: 'm-gul', branch: 'tashkent' },
  { id: 'e-bek', role: 'sales', name: 'Бек', managerId: 'm-bek', branch: 'br-doc-1' }, // the same Tashkent
  { id: 'e-sam', role: 'sales', name: 'Сам', managerId: 'm-sam', branch: 'samarkand' },
  { id: 'e-rop', role: 'rop', name: 'Роп', managerId: 'm-rop', branch: 'tashkent' },
  { id: 'e-dir', role: 'branch_director', name: 'Дир', managerId: 'm-dir', branch: 'samarkand' },
  { id: 'e-desk', role: 'branch_admin', name: 'Админ филиала', managerId: 'm-desk', branch: 'tashkent' },
  { id: 'e-smm', role: 'smm', name: 'Смм', branch: 'tashkent' },
  { id: 'e-fin', role: 'financier', name: 'Фин', branch: 'all' },
  { id: 'e-gone', role: 'sales', name: 'Удалён', managerId: 'm-gone', branch: 'tashkent', deleted: true },
]
let funnels, reasons, students, payments, amoDown = false
const stage = (code, funnel = 'sales') => funnels.find(p => p.code === funnel).stages.find(s => s.code === code).id
const pipe = (code) => funnels.find(p => p.code === code).id
const reason = (code) => reasons.find(r => r.code === code).id

const report = async (who, name, params = {}) => ok(await as(who).get(`/api/crm/reports/${name}?${new URLSearchParams(params)}`))
/** The whole list behind a number, page by page. */
async function list(who, name, cell, params = {}) {
  const all = []
  for (;;) {
    const r = ok(await as(who).get(`/api/crm/reports/${name}/items?${new URLSearchParams({ ...params, cell, offset: all.length })}`))
    all.push(...r.items)
    if (!r.items.length || all.length >= r.total) { assert.equal(all.length, r.total); return all }
  }
}
const sum = (items) => items.reduce((s, i) => s + (i.amount || 0), 0)

// ─── «Финансы» as they were before stage 7 (src/pages/Finance.jsx) ─────────
// Kept word for word: the shared rule must give the same totals.
function financeBefore({ employees, branches, payments: pays, students: studs }) {
  const getStudentById = (id) => studs.find(s => s.id === id)
  const isSalesCapable = (e) => !!e && (e.role === 'sales' || e.role === 'rop' || e.role === 'branch_director')
  const resolveOwner = (p) => {
    if (p.managerId) { const o = employees.find(e => e.managerId === p.managerId && isSalesCapable(e)); if (o) return o }
    if (p.createdBy) { const o = employees.find(e => e.id === p.createdBy && isSalesCapable(e)); if (o) return o }
    if (p.createdByName) { const o = employees.find(e => e.name === p.createdByName && isSalesCapable(e)); if (o) return o }
    if (p.studentId) {
      const stu = getStudentById(p.studentId)
      if (stu) {
        if (stu.createdBy) { const o = employees.find(e => e.id === stu.createdBy && isSalesCapable(e)); if (o) return o }
        if (stu.createdByName) { const o = employees.find(e => e.name === stu.createdByName && isSalesCapable(e)); if (o) return o }
      }
    }
    return null
  }
  const split = (p) => Array.isArray(p.splits) && p.splits.length >= 2
  const matchesManager = (p, emp) => {
    if (split(p)) return p.splits.some(s => s.managerId && s.managerId === emp.managerId)
    const o = resolveOwner(p)
    return o ? o.id === emp.id : false
  }
  const amountForManager = (p, emp) => {
    if (split(p)) { const share = p.splits.find(s => s.managerId && s.managerId === emp.managerId); return share ? Number(share.amount) || 0 : 0 }
    return matchesManager(p, emp) ? Number(p.amount) || 0 : 0
  }
  const matchesManagerBranch = (p, branchId) => {
    if (split(p)) return p.splits.some((s) => { const e = employees.find(x => x.managerId === s.managerId); return sameBranch(e?.branch, branchId, branches) })
    const o = resolveOwner(p)
    if (o?.branch && o.branch !== 'all') return sameBranch(o.branch, branchId, branches)
    return sameBranch(p.branch, branchId, branches)
  }
  const amountForBranch = (p, branchId) => {
    if (split(p)) return p.splits.reduce((s, sp) => { const e = employees.find(x => x.managerId === sp.managerId); return sameBranch(e?.branch, branchId, branches) ? s + (Number(sp.amount) || 0) : s }, 0)
    return Number(p.amount) || 0
  }
  const counted = computeCountedSaleIds(pays)
  return {
    total(monthKey, branch) {
      let filtered = pays.filter(p => p.type === 'income' && (p.date || '').startsWith(monthKey))
      if (branch) filtered = filtered.filter(p => matchesManagerBranch(p, branch))
      return { revenue: filtered.reduce((s, p) => s + (branch ? amountForBranch(p, branch) : p.amount || 0), 0), sales: filtered.filter(p => counted.has(p.id)).length }
    },
    card(monthKey, emp) {
      const mine = pays.filter(p => p.type === 'income' && (p.date || '').startsWith(monthKey) && matchesManager(p, emp))
      return { revenue: mine.reduce((s, p) => s + amountForManager(p, emp), 0), sales: mine.filter(p => counted.has(p.id)).length }
    },
  }
}

/** The same «random» school every time. */
function random(seed) {
  let x = seed
  return (n) => { x = (x * 1103515245 + 12345) % 2147483648; return Math.floor((x / 2147483648) * n) }
}
function school() {
  const r = random(42)
  const pick = (list) => list[r(list.length)]
  const who = STAFF.map(e => e.id)
  const studs = Array.from({ length: 160 }, (_, i) => ({
    id: `s-${i}`, name: `Ученик ${i}`, phone: `+998 91 000 ${String(1000 + i)}`, course: pick(['Дизайн', '3D']), branch: pick(['tashkent', 'samarkand', 'br-doc-1']),
    ...(r(2) && { createdBy: pick(who) }), ...(r(3) === 0 && { createdByName: pick(STAFF).name }),
  }))
  const pays = Array.from({ length: 700 }, (_, i) => {
    const date = `2026-${pick(['08', '09', '10', '11', '12'])}-${String(1 + r(28)).padStart(2, '0')}`
    const amount = pick([200000, 500000, 1200000, 2400000, 7200000])
    const mgr = pick([...STAFF.map(e => e.managerId).filter(Boolean), 'm-unknown', undefined])
    const two = [pick(['m-gul', 'm-bek']), pick(['m-sam', 'm-rop', 'm-gone', 'm-desk'])]
    return {
      id: `p-${i}`, type: r(20) ? 'income' : 'expense', amount, date, createdAt: `${date}T0${r(10)}:00:00.000Z`, branch: pick(['tashkent', 'samarkand', 'br-doc-1', 'all']),
      ...(r(12) ? { studentId: pick(studs).id } : { trancheNumber: 1 + r(2) }),
      ...(mgr && { managerId: mgr }), ...(r(2) && { createdBy: pick(who) }), ...(r(3) === 0 && { createdByName: pick(STAFF).name }),
      ...(r(5) && { monthlyPrice: 2400000, totalCoursePrice: 7200000 }), ...(r(3) && { contractSigned: true }),
      ...(r(15) === 0 && { cancelled: true }), course: pick(['Дизайн', '3D']),
      ...(r(8) === 0 && { splits: [{ managerId: two[0], amount: amount / 2 }, { managerId: two[1], amount: amount / 2 }] }),
    }
  })
  return { studs, pays }
}

let n = 0
/** A deal as it is in the database; `path` — [[stage, moment], …] after the first stage. */
async function deal({ at, funnel = 'sales', stage: code = 'new', path = [], phone, name, ...row }) {
  n++
  const [{ id: contactId }] = row.contactId ? [{ id: row.contactId }] : await q('INSERT INTO crm_contacts (tenant_id, name, phones) VALUES ($1, $2, $3) RETURNING id', [T, name || `Клиент ${n}`, [phone || `99890${String(7000000 + n)}`]])
  const last = path.at(-1)
  const end = last?.[0] || code
  const closed = ['won', 'lost'].includes(end) ? last?.[1] || at : null
  const [l] = await q(
    `INSERT INTO crm_leads (tenant_id, title, contact_id, pipeline_id, stage_id, responsible_id, source, origin_source, branch_id, course_id, amount, student_id, payment_id,
        created_at, closed_at, stage_changed_at, parent_lead_id, loss_reason_id, loss_reason, created_by, amo_id, deleted_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22) RETURNING id, contact_id`,
    [T, name || `Сделка ${n}`, contactId, pipe(funnel), stage(end, funnel), row.who ?? null, row.source ?? 'instagram', row.origin ?? null, row.branch ?? null, row.course ?? null, row.amount ?? 0,
      row.student ?? null, row.payment ?? null, at, closed, last?.[1] || at, row.parent ?? null, row.reason ? reason(row.reason) : null, row.text ?? null, row.by ?? null, row.amo ?? null, row.deleted ?? null])
  let from = code
  for (const [to, when] of path) {
    await activity(l.id, 'stage_change', when, { meta: { from: stage(from, funnel), to: stage(to, funnel) } })
    from = to
  }
  return l.id
}
const activity = (leadId, type, at, { direction = null, author = null, meta = {} } = {}) =>
  q('INSERT INTO crm_activities (tenant_id, lead_id, type, direction, author_id, meta, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [T, leadId, type, direction, author, meta, at])
const student = (id, extra = {}) => q('INSERT INTO students (id, tenant_id, data) VALUES ($1, $2, $3)', [id, T, { name: id, ...extra }])
const pay = (id, studentId, amount, date, extra = {}) =>
  q('INSERT INTO payments (id, tenant_id, data) VALUES ($1, $2, $3)', [id, T, { type: 'income', studentId, amount, date, createdAt: `${date}T08:00:00Z`, monthlyPrice: 1000000, contractSigned: true, ...extra }])
const call = (o) => q(
  `INSERT INTO crm_calls (tenant_id, provider, external_id, direction, status, phone, employee_id, lead_id, started_at, talk_sec) VALUES ($1, 'onlinepbx', $2, $3, $4, $5, $6, $7, $8, $9)`,
  [T, `x${++n}`, o.dir, o.talk || o.answered ? 'answered' : 'unanswered', o.phone || '998900000000', o.who || null, o.lead || null, o.at, o.talk || 0])

// a fake amoCRM for «Сверка»
const amo = { leads: [] }
const realFetch = globalThis.fetch
before(() => {
  configureAmoFetch({ minIntervalMs: 0 })
  globalThis.fetch = async (url, init) => {
    const u = new URL(String(url))
    if (u.hostname === '127.0.0.1' || u.hostname === 'localhost') return realFetch(url, init)
    if (amoDown) return Response.json({ title: 'Unauthorized' }, { status: 401 })
    if (u.pathname.endsWith('/users')) return Response.json({ _embedded: { users: [{ id: 7, name: 'Гуля' }] } })
    if (u.pathname.endsWith('/leads/pipelines')) {
      const statuses = (list) => ({ statuses: list.map(([id, name, sort, type = 0]) => ({ id, name, sort, type })) })
      return Response.json({ _embedded: { pipelines: [
        { id: 1, name: 'Первичная продажа', is_main: true, _embedded: statuses([[10, 'Новая заявка', 10], [11, 'Взято в работу', 20], [142, 'Успешно реализовано', 10000], [143, 'Закрыто и не реализовано', 11000]]) },
        { id: 2, name: 'Контроль постоплат', _embedded: statuses([[20, 'Ждём', 10], [142, 'Клиент полностью оплатил', 10000], [143, 'Закрыто', 11000]]) },
      ] } })
    }
    if (u.pathname.endsWith('/leads')) {
      const key = ['created_at', 'closed_at'].find(k => u.searchParams.has(`filter[${k}][from]`))
      const [from, to] = ['from', 'to'].map(x => Number(u.searchParams.get(`filter[${key}][${x}]`)))
      const leads = amo.leads.filter(l => l[key] >= from && l[key] <= to)
      return leads.length ? Response.json({ _embedded: { leads } }) : new Response(null, { status: 204 })
    }
    return new Response(null, { status: 204 })
  }
})
after(() => { globalThis.fetch = realFetch; configureAmoFetch() })

test('the reports wait for the owner: the rule is off, then needs the stages', async () => {
  assert.equal((await owner().get('/api/crm/reports')).statusCode, 400)
  assert.equal((await owner().get('/api/crm/reports/summary?from=2026-09-01&to=2026-09-30')).statusCode, 400)
  assert.equal((await owner().patch('/api/crm/settings/rules/analytics', { enabled: true })).statusCode, 400, 'without the mapping')
  ok(await owner().post('/api/crm/mapping', await suggestedPlan(owner())))
  assert.equal((await as('sales').patch('/api/crm/settings/rules/analytics', { enabled: true })).statusCode, 403)
  ok(await owner().patch('/api/crm/settings/rules/analytics', { enabled: true }))
  funnels = ok(await owner().get('/api/crm/pipelines'))
  reasons = ok(await owner().get('/api/crm/loss-reasons'))

  await q(`UPDATE employees SET data = data || '{"managerId": "mgr_1"}' WHERE id = 'e-sales'`)
  await q(`DELETE FROM employees WHERE id = 'e-fired'`)
  for (const b of BRANCHES) await q('INSERT INTO branches (id, tenant_id, data) VALUES ($1, $2, $3)', [b.id, T, { name: b.name }])
  for (const c of [['c-design', 'Дизайн'], ['c-3d', '3D']]) await q('INSERT INTO courses (id, tenant_id, data) VALUES ($1, $2, $3)', [c[0], T, { name: c[1] }])
  for (const { id, ...data } of STAFF.slice(2)) {
    await q('INSERT INTO employees (id, tenant_id, data) VALUES ($1, $2, $3)', [id, T, { ...data, status: 'active' }])
    ctx.tokens[id.slice(2)] = ctx.app.jwt.sign({ sub: id, tid: T, v: (await q('SELECT token_version AS v FROM employees WHERE id = $1', [id]))[0].v })
  }
})

test('sales and revenue are those of «Финансы» for three months, to the last сум', async () => {
  const s = school()
  students = s.studs; payments = s.pays
  for (const { id, ...data } of students) await q('INSERT INTO students (id, tenant_id, data) VALUES ($1, $2, $3)', [id, T, data])
  for (const { id, ...data } of payments) await q('INSERT INTO payments (id, tenant_id, data) VALUES ($1, $2, $3)', [id, T, data])
  const employees = STAFF.filter(e => !e.deleted)
  const was = financeBefore({ employees, branches: BRANCHES, payments, students })
  let seen = 0
  for (const [from, to] of MONTHS) {
    const month = from.slice(0, 7)
    const check = async (label, who, params, expected) => {
      const p = { from, to, ...params }
      const { now } = await report(who, 'summary', p)
      assert.deepEqual({ sales: now.sales, revenue: now.revenue }, expected, `${month} ${label}`)
      const [sold, money] = [await list(who, 'summary', 'sales', p), await list(who, 'summary', 'revenue', p)]
      assert.equal(sold.length, expected.sales, `${label}: the list of sales`)
      assert.equal(sum(money), expected.revenue, `${label}: the list of payments`)
      seen += expected.sales
    }
    await check('school', 'owner', {}, was.total(month))
    for (const b of ['tashkent', 'br-doc-1', 'samarkand']) await check(b, 'owner', { branchId: b }, was.total(month, b))
    await check('rop', 'rop', {}, was.total(month, 'tashkent'))
    await check('director', 'dir', {}, was.total(month, 'samarkand'))

    const { rows, total } = await report('owner', 'managers', { from, to })
    assert.deepEqual({ sales: total.sales, revenue: total.revenue }, was.total(month))
    for (const e of employees.filter(x => ['sales', 'rop', 'branch_director'].includes(x.role))) {
      const card = was.card(month, e)
      const row = rows.find(r => r.id === e.id)
      assert.deepEqual({ sales: row?.sales ?? 0, revenue: row?.revenue ?? 0 }, card, `${month} the card of ${e.name}`)
      const who = e.id.slice(2)
      await check(`${e.name} by filter`, 'owner', { responsibleId: e.id }, card)
      if (e.role === 'sales') await check(`${e.name} themselves`, who, {}, card)
    }
    const src = await report('owner', 'sources', { from, to })
    assert.deepEqual({ sales: src.total.sales, revenue: src.total.revenue }, was.total(month), 'sources add up to the same')
  }
  assert.ok(seen > 100, 'there was something to compare')
  await q('DELETE FROM payments; DELETE FROM students')
})

const SEP = { from: '2026-09-01', to: '2026-09-30' }
const OCT = { from: '2026-10-01', to: '2026-10-31' }
test('new requests: no spam, no repeats, no returns, no доплаты, no other funnels', async () => {
  const a = await deal({ at: '2026-09-01T03:00:00Z', who: 'e-gul', name: 'Обычная' })
  await deal({ at: '2026-08-31T19:30:00Z', who: 'e-gul', name: 'Полночь в Ташкенте' }) // 1 September there
  await deal({ at: '2026-08-31T18:30:00Z', who: 'e-gul', name: 'Ещё август' })
  await deal({ at: '2026-09-05T05:00:00Z', who: 'e-gul', path: [['lost', '2026-09-06T05:00:00Z']], reason: 'spam' })
  await deal({ at: '2026-09-05T05:00:00Z', who: 'e-gul', path: [['lost', '2026-09-06T05:00:00Z']], text: 'Спам' }) // as amo wrote it
  await deal({ at: '2026-09-05T05:00:00Z', who: 'e-gul', deleted: '2026-09-07T05:00:00Z' })
  const lost = await deal({ at: '2026-09-07T05:00:00Z', who: 'e-gul', path: [['lost', '2026-09-10T05:00:00Z']], reason: 'price', name: 'Отказ' })
  const back = await deal({ at: '2026-09-20T05:00:00Z', funnel: 'return', stage: 'to_return', path: [['in_work', '2026-09-21T05:00:00Z'], ['won', '2026-09-22T05:00:00Z']], who: 'e-gul', parent: lost, source: 'return' })
  await deal({ at: '2026-09-22T05:00:00Z', who: 'e-gul', parent: back, source: 'return', origin: 'facebook', name: 'Вернулся' })
  await deal({ at: '2026-09-23T05:00:00Z', funnel: 'postpay', stage: funnels.find(p => p.code === 'postpay').stages[0].code, who: 'e-gul' })

  const { now } = await report('owner', 'summary', SEP)
  assert.equal(now.requests, 3)
  assert.deepEqual((await list('owner', 'summary', 'requests', SEP)).map(i => i.title).sort(), ['Обычная', 'Отказ', 'Полночь в Ташкенте'])
  assert.equal((await report('owner', 'sources', SEP)).total.requests, 3)
  assert.equal((await report('owner', 'funnel', SEP)).total, 3)
  assert.equal((await report('owner', 'managers', SEP)).total.requests, 3)
  assert.equal((await report('owner', 'performance', { month: '2026-09' })).performance.totals.metrics.leadsNew, 3)

  // bookings and доплаты bring money, not requests
  await student('st-a')
  await q('UPDATE crm_leads SET student_id = $2 WHERE id = $1', [a, 'st-a'])
  await pay('a1', 'st-a', 300000, '2026-09-10')
  await pay('a2', 'st-a', 700000, '2026-10-02')
  await pay('a3', 'st-a', 1000000, '2026-10-20')
  const sep = (await report('owner', 'summary', SEP)).now
  const oct = (await report('owner', 'summary', OCT)).now
  assert.deepEqual([sep.requests, sep.sales, sep.revenue, sep.extra], [3, 0, 300000, 300000])
  assert.deepEqual([oct.requests, oct.sales, oct.revenue, oct.extra], [0, 1, 1700000, 1000000])
  // a sale belongs to the request's own month in one conversion and to its date in the other
  assert.deepEqual([sep.bought, sep.conversion, sep.eventConversion], [1, 33.3, 0])
  assert.deepEqual([oct.bought, oct.conversion, oct.eventConversion], [0, null, null])
  const [bought] = await list('owner', 'summary', 'bought', SEP)
  assert.deepEqual([bought.leadId, bought.soldOn], [a, '2026-10-02'])
})

test('returns: sales of brought-back clients against the returns taken to work', async () => {
  const [back] = await q(`SELECT id FROM crm_leads WHERE title = 'Вернулся'`)
  await student('st-back')
  await q('UPDATE crm_leads SET student_id = $2 WHERE id = $1', [back.id, 'st-back'])
  await pay('b1', 'st-back', 1000000, '2026-09-25')
  const refused = await deal({ at: '2026-08-07T05:00:00Z', path: [['lost', '2026-08-10T05:00:00Z']], reason: 'price', who: 'e-bek' })
  await deal({ at: '2026-09-12T05:00:00Z', funnel: 'return', stage: 'to_return', path: [['in_work', '2026-09-13T05:00:00Z'], ['contacted', '2026-09-14T05:00:00Z']], who: 'e-bek', parent: refused })
  await deal({ at: '2026-09-12T05:00:00Z', funnel: 'return', stage: 'to_return', who: 'e-bek', parent: refused }) // nobody took it
  const { now } = await report('owner', 'summary', SEP)
  assert.deepEqual([now.requests, now.returns, now.returnSales, now.returned], [3, 2, 1, 50])
  const r = await report('owner', 'returns', SEP)
  assert.deepEqual([r.total.queued, r.total.returns, r.total.contacted, r.total.back, r.total.returnSales, r.total.revenue], [3, 2, 2, 1, 1, 1000000])
  assert.deepEqual(r.rows.map(x => [x.code, x.returns, x.returnSales]), [['price', 2, 1]])
  assert.equal((await list('owner', 'returns', `returnSales@${reason('price')}`, SEP))[0].title, 'Вернулся')
  // the money goes to where the client first came from
  const src = await report('owner', 'sources', SEP)
  assert.deepEqual(src.rows.map(x => [x.id, x.requests, x.sales]), [['instagram', 3, 0], ['facebook', 0, 1]])
})

test('the first answer: working minutes of a person, the median; not for deals typed in', async () => {
  const one = (await q(`SELECT id FROM crm_leads WHERE title = 'Обычная'`))[0].id
  const midnight = (await q(`SELECT id FROM crm_leads WHERE title = 'Полночь в Ташкенте'`))[0].id
  const typed = await deal({ at: '2026-09-15T05:00:00Z', who: 'e-gul', by: 'e-gul', name: 'Вписал менеджер' })
  // 1 September 2026, Tuesday, 08:00 Tashkent → the day starts at 09:00 (or as set); call at 11:00
  await activity(one, 'note', '2026-09-01T03:05:00Z', { author: 'e-gul' })
  await activity(one, 'message', '2026-09-01T03:06:00Z', { direction: 'out' }) // the AI agent
  await activity(one, 'call', '2026-09-01T06:00:00Z', { direction: 'out', author: 'e-gul' })
  await activity(midnight, 'message', '2026-09-01T07:00:00Z', { direction: 'out', author: 'e-gul', meta: { delivered: 'false' } })
  await activity(typed, 'call', '2026-09-15T05:01:00Z', { direction: 'out', author: 'e-gul' })
  const hours = workHours(await loadRules(ctx.pool, T))
  const { now } = await report('owner', 'summary', SEP)
  const expected = workMinutes(new Date('2026-09-01T03:00:00Z'), new Date('2026-09-01T06:00:00Z'), hours)
  assert.ok(expected > 0 && expected < 180)
  assert.deepEqual([now.requests, now.answered, now.answerMin], [4, 1, expected])
  assert.deepEqual((await list('owner', 'summary', 'answered', SEP)).map(i => [i.leadId, i.minutes]), [[one, expected]])
  assert.deepEqual((await list('owner', 'summary', 'unanswered', SEP)).map(i => i.leadId), [midnight])
  assert.equal(median([3, 1, 2]), 2)
  assert.equal(median([4, 1, 2, 3]), 2.5)
  assert.equal(median([]), null)
})

test('доплаты and calls', async () => {
  const plan = async (studentId, ownerId, parts, status = 'active') => {
    const [p] = await q(`INSERT INTO payment_plans (tenant_id, student_id, owner_id, total, source, status) VALUES ($1, $2, $3, 0, 'manual', $4) RETURNING id`, [T, studentId, ownerId, status])
    for (const [i, [due, amount, paid]] of parts.entries()) await q('INSERT INTO payment_installments (tenant_id, plan_id, seq, due_date, base_date, amount, paid_amount) VALUES ($1, $2, $3, $4, $4, $5, $6)', [T, p.id, i + 1, due, amount, paid])
    return p.id
  }
  const p1 = await plan('st-a', 'e-gul', [['2026-09-01', 1000000, 1000000], ['2026-09-30', 1000000, 500000], ['2026-10-01', 900000, 0]])
  await plan('st-back', 'e-bek', [['2026-09-15', 500000, 0]])
  await student('st-left')
  await plan('st-left', 'e-bek', [['2026-09-15', 800000, 0]], 'cancelled')
  await q(`INSERT INTO payment_plan_events (tenant_id, plan_id, type, created_at) VALUES ($1, $2, 'promise_broken', '2026-09-20T05:00:00Z')`, [T, p1])
  const { now } = await report('owner', 'summary', SEP)
  assert.deepEqual([now.plan, now.got, now.collected], [2500000, 1500000, 60])
  const r = await report('owner', 'payments', SEP)
  assert.deepEqual([r.total.plan, r.total.got, r.total.overdue, r.total.expected, r.total.broken], [2500000, 1500000, 1000000, 0, 1])
  assert.deepEqual(r.rows.map(x => [x.id, x.plan, x.collected, x.broken]), [['e-gul', 2000000, 75, 1], ['e-bek', 500000, 0, 0]])
  assert.equal(r.ages.reduce((n, a) => n + a.sum, 0), r.total.overdue)
  assert.deepEqual(r.days, [{ date: '2026-09-01', plan: 1000000, got: 1000000 }, { date: '2026-09-15', plan: 500000, got: 0 }, { date: '2026-09-30', plan: 1000000, got: 500000 }])
  assert.deepEqual((await list('owner', 'payments', 'overdue@e-gul', SEP)).map(i => [i.studentName, i.amount]), [['st-a', 500000]])

  // a broken promise goes by the student's branch, whether or not a part is due in the period
  await student('st-oct', { branch: 'samarkand' })
  const p2 = await plan('st-oct', 'e-sam', [['2026-10-20', 700000, 0]])
  await q(`INSERT INTO payment_plan_events (tenant_id, plan_id, type, created_at) VALUES ($1, $2, 'promise_broken', '2026-09-21T05:00:00Z')`, [T, p2])
  assert.equal((await report('owner', 'payments', SEP)).total.broken, 2)
  assert.equal((await report('owner', 'payments', { ...SEP, branchId: 'samarkand' })).total.broken, 1)

  const own = (await q(`SELECT id FROM crm_leads WHERE title = 'Отказ'`))[0].id
  await call({ dir: 'out', who: 'e-gul', talk: 9, at: '2026-09-02T05:00:00Z' })
  await call({ dir: 'out', who: 'e-gul', talk: 10, at: '2026-09-02T06:00:00Z', lead: own })
  await call({ dir: 'out', who: 'e-bek', at: '2026-09-02T07:00:00Z' })
  await call({ dir: 'in', who: 'e-gul', talk: 60, at: '2026-09-02T07:10:00Z' })
  await call({ dir: 'in', phone: '998911111111', lead: own, at: '2026-09-02T08:00:00Z' })
  await call({ dir: 'out', who: 'e-bek', phone: '998911111111', talk: 30, at: '2026-09-02T08:20:00Z' })
  await call({ dir: 'in', phone: '998922222222', at: '2026-09-02T09:00:00Z' })
  const c = await report('owner', 'calls', SEP)
  const { accepted, missed, out, reached, reach, calledBack, notCalledBack, backMin } = c.total
  assert.deepEqual([accepted, missed, out, reached, reach, calledBack, notCalledBack, backMin], [1, 2, 4, 2, 50, 1, 1, 20])
  assert.deepEqual(c.hours.filter(h => h.accepted + h.missed + h.out).map(h => h.hour), [10, 11, 12, 13, 14]) // Tashkent hours
  assert.equal((await report('owner', 'summary', SEP)).now.reach, 50)
})

test('the funnel: how far, where lost, how long', async () => {
  const NOV = { from: '2026-11-01', to: '2026-11-30' }
  await deal({ at: '2026-11-01T05:00:00Z', who: 'e-gul', stage: 'new', path: [['in_work', '2026-11-03T05:00:00Z'], ['lesson_booked', '2026-11-04T05:00:00Z'], ['lost', '2026-11-10T05:00:00Z']], reason: 'no_show', course: 'c-design' })
  await deal({ at: '2026-11-01T05:00:00Z', who: 'e-bek', stage: 'new', path: [['in_work', '2026-11-05T05:00:00Z'], ['won', '2026-11-06T05:00:00Z']] })
  await deal({ at: '2026-11-01T05:00:00Z', who: 'e-bek', stage: 'new', path: [['lost', '2026-11-02T05:00:00Z']], text: 'Дорого' })
  const f = await report('owner', 'funnel', NOV)
  const s = Object.fromEntries(f.stages.map(x => [x.code, x]))
  assert.equal(f.total, 3)
  assert.deepEqual([s.new.reached, s.in_work.reached, s.lesson_booked.reached, s.terms.reached, s.won.reached, s.lost.reached], [3, 2, 2, 1, 1, 2])
  assert.deepEqual([s.new.lost, s.in_work.lost, s.lesson_booked.lost], [1, 0, 1])
  assert.deepEqual([s.new.days, s.in_work.days, s.lesson_booked.days], [2, 1, 6]) // median of 2, 4, 1
  assert.equal((await list('owner', 'funnel', `lost@${stage('lesson_booked')}`, NOV))[0].reason, 'Не пришёл на урок')

  const l = await report('owner', 'losses', { ...NOV, group: 'manager' })
  assert.equal(l.total, 2)
  assert.deepEqual(l.reasons.map(r => r.code).sort(), ['no_show', 'price'], 'amo\'s own words are understood')
  assert.deepEqual(l.groups.map(g => [g.name, g.count]).sort(), [['Бек', 1], ['Гуля', 1]])
  assert.equal((await list('owner', 'losses', `lost@${reason('price')}@e-bek`, { ...NOV, group: 'manager' })).length, 1)
  // a deal without a branch belongs to its manager's, however it is spelled
  assert.deepEqual((await report('owner', 'losses', { ...NOV, group: 'branch' })).groups.map(g => [g.name, g.count]), [['Ташкент', 2]])
  assert.equal((await report('owner', 'losses', { ...NOV, courseId: 'c-design' })).total, 1)
  assert.equal((await report('owner', 'funnel', { ...NOV, source: 'facebook' })).total, 0)
})

test('a manager sees only their own, whatever they ask for', async () => {
  // the switch «Доступ» is off: in the CRM itself everyone sees everything, the reports don't
  const params = { ...SEP, responsibleId: 'e-gul' }
  for (const name of ['summary', 'funnel', 'managers', 'sources', 'losses', 'payments', 'returns', 'calls', 'ai']) {
    const gul = await report('gul', name, SEP)
    assert.deepEqual(gul, name === 'managers' ? gul : await report('gul', name, params), name)
  }
  const gul = await report('gul', 'managers', SEP)
  assert.deepEqual(gul.rows.map(r => r.id), ['e-gul'])
  assert.equal(gul.total.requests, 4)
  const bek = (await report('bek', 'summary', SEP)).now
  assert.deepEqual([bek.requests, bek.returns, bek.plan, bek.out], [0, 1, 500000, 2])
  // asking for a colleague gives nothing, in numbers and in lists
  const other = { ...SEP, responsibleId: 'e-gul' }
  const spy = (await report('bek', 'summary', other)).now
  assert.deepEqual([spy.requests, spy.sales, spy.revenue, spy.returns, spy.plan, spy.out], [0, 0, 0, 0, 0, 0])
  for (const cell of ['requests', 'revenue', 'parts', 'out']) assert.deepEqual(await list('bek', 'summary', cell, other), [])
  assert.deepEqual(await list('bek', 'managers', 'requests@e-gul', SEP), [])
  // free deals are nobody's figures
  await deal({ at: '2026-09-18T05:00:00Z', name: 'Ничья' })
  assert.equal((await report('bek', 'summary', SEP)).now.requests, 0)
  assert.equal((await report('owner', 'summary', { ...SEP, responsibleId: 'none' })).now.requests, 1)
  // the manager cards of the other screens
  const perf = await report('bek', 'performance', { month: '2026-09' })
  assert.deepEqual(Object.keys(perf.performance.byUser).filter(id => id !== 'e-bek'), [])
})

test('the other roles: what section 12 gives them', async () => {
  const names = async (who) => ok(await as(who).get('/api/crm/reports'))
  assert.equal((await as('fin').get('/api/crm/reports')).statusCode, 403, 'finance enters the CRM with the switch «Доступ»')
  ok(await owner().patch('/api/crm/settings', { access: true }))
  assert.deepEqual((await names('smm')).reports, ['sources', 'ai'])
  assert.deepEqual((await names('fin')).reports, ['payments'])
  assert.ok((await names('owner')).reports.includes('reconcile'))
  assert.ok(!(await names('rop')).reports.includes('reconcile'))
  const desk = await names('desk')
  assert.ok(desk.reports.includes('funnel') && !desk.reports.includes('payments') && desk.money === false)

  const s = await report('desk', 'summary', SEP)
  assert.deepEqual([s.now.revenue, s.now.extra, s.now.plan, s.now.got, s.now.collected], [null, null, null, null, null])
  assert.ok(s.days.every(d => d.revenue === null))
  assert.ok((await list('desk', 'summary', 'sales', SEP)).every(i => i.amount === null && i.paid === null))
  assert.deepEqual(await list('desk', 'summary', 'revenue', SEP), [])
  const smm = await report('smm', 'sources', SEP)
  assert.ok(smm.rows.every(r => r.revenue === null))
  for (const [who, name] of [['desk', 'payments'], ['smm', 'summary'], ['smm', 'calls'], ['fin', 'summary'], ['gul', 'reconcile'], ['rop', 'reconcile'], ['fin', 'performance'], ['smm', 'performance']]) {
    assert.equal((await as(who).get(`/api/crm/reports/${name}?${new URLSearchParams({ ...SEP, month: '2026-09' })}`)).statusCode, 403, `${who} ${name}`)
  }
  assert.equal((await as('smm').get('/api/crm/reports/summary/items?from=2026-09-01&to=2026-09-30&cell=sales')).statusCode, 403)
  assert.equal((await as('teacher').get('/api/crm/reports')).statusCode, 403)
  // the head of another branch
  assert.equal((await report('dir', 'summary', SEP)).now.requests, 1, 'only the deal of no branch at all')
  // another school
  ok(await as('otherOwner').post('/api/crm/mapping', await suggestedPlan(as('otherOwner'))))
  ok(await as('otherOwner').patch('/api/crm/settings/rules/analytics', { enabled: true }))
  const b = (await report('otherOwner', 'summary', SEP)).now
  assert.deepEqual([b.requests, b.sales, b.revenue, b.returns, b.parts, b.out], [0, 0, 0, 0, 0, 0])
})

test('wrong questions', async () => {
  const get = (path) => owner().get(`/api/crm/reports/${path}`)
  for (const p of ['summary', 'summary?from=2026-09-01', 'summary?from=2026-09-30&to=2026-09-01', 'summary?from=2025-01-01&to=2026-09-01', 'summary?from=2026-13-01&to=2026-13-02', 'performance?month=2026-13']) {
    assert.equal((await get(p)).statusCode, 400, p)
  }
  assert.equal((await get('constructor?from=2026-09-01&to=2026-09-30')).statusCode, 404)
  assert.deepEqual(periodBefore('2026-10-01', '2026-10-31'), ['2026-09-01', '2026-09-30'])
  assert.deepEqual(periodBefore('2026-03-01', '2026-03-30'), ['2026-02-01', '2026-02-28'])
  assert.deepEqual(periodBefore('2027-01-01', '2027-01-05'), ['2026-12-01', '2026-12-05'])
  assert.deepEqual(periodBefore('2026-10-05', '2026-10-11'), ['2026-09-28', '2026-10-04'])
})

test('the AI agent: dialogs, bookings, handoffs, sales', async () => {
  const [ch] = await q(`INSERT INTO crm_channels (tenant_id, type, external_id) VALUES ($1, 'telegram', 'bot') RETURNING id`, [T])
  const talk = async (leadId, at, { author = 'ai', status = 'sent' } = {}) => {
    const [l] = await q('SELECT contact_id FROM crm_leads WHERE id = $1', [leadId])
    const [v] = await q(`INSERT INTO crm_conversations (tenant_id, channel_id, external_id, name, contact_id, lead_id) VALUES ($1, $2, $3, 'Клиент', $4, $5) RETURNING id`, [T, ch.id, `chat-${++n}`, l.contact_id, leadId])
    for (let i = 0; i < 2; i++) await q(`INSERT INTO crm_messages (tenant_id, channel_id, conversation_id, direction, author_type, body, status, created_at) VALUES ($1, $2, $3, 'out', $4, 'да', $5, $6)`, [T, ch.id, v.id, author, status, at])
  }
  const one = (await q(`SELECT id FROM crm_leads WHERE title = 'Обычная'`))[0].id // bought in October
  const other = (await q(`SELECT id FROM crm_leads WHERE title = 'Отказ'`))[0].id
  const people = (await q(`SELECT id FROM crm_leads WHERE title = 'Вернулся'`))[0].id
  await talk(one, '2026-10-01T05:00:00Z')
  await talk(other, '2026-10-01T05:00:00Z')
  await talk(people, '2026-10-01T05:00:00Z', { author: 'employee' })
  await talk(people, '2026-10-01T05:00:00Z', { status: 'error' })
  const [lesson] = await q(`INSERT INTO crm_open_lessons (tenant_id, branch_id, starts_at, seats) VALUES ($1, 'tashkent', '2026-10-05T10:00:00Z', 5) RETURNING id`, [T])
  await q(`INSERT INTO crm_lesson_bookings (tenant_id, lesson_id, lead_id, created_at, created_by, status) VALUES ($1, $2, $3, '2026-10-02T05:00:00Z', NULL, 'came'), ($1, $2, $4, '2026-10-02T05:00:00Z', 'e-gul', 'booked')`, [T, lesson.id, one, other])
  await activity(other, 'system', '2026-10-02T06:00:00Z', { meta: { chat: 'x', handoff: true } })
  const r = await report('owner', 'ai', OCT)
  assert.deepEqual([r.talks, r.booked, r.handed, r.sales], [2, 1, 1, 1])
  assert.deepEqual(r.channels, [{ id: 'telegram', talks: 2 }])
  assert.deepEqual((await list('owner', 'ai', 'talks', OCT)).map(i => i.replies), [2, 2])
  assert.equal((await report('bek', 'ai', OCT)).talks, 0)
  // the lesson counts in the month it was held, and for the manager of the deal
  const m = (await report('owner', 'managers', OCT)).rows.find(x => x.id === 'e-gul')
  assert.deepEqual([m.booked, m.came], [2, 1])
})

test('the month in the shape of the amo screens', async () => {
  const { source, performance: p, answers, calls } = await report('owner', 'performance', { month: '2026-09' })
  const { now } = await report('owner', 'summary', SEP)
  assert.equal(source, 'crm')
  assert.deepEqual([p.totals.metrics.leadsNew, p.totals.metrics.sales, p.totals.metrics.revenue], [now.requests, now.sales, now.revenue])
  const days = Object.values(p.totals.daily)
  assert.equal(days.length, 30)
  assert.equal(days.reduce((s, d) => s + d.revenue, 0), now.revenue)
  assert.equal(answers.totals.medianMinutes, now.answerMin)
  assert.equal(calls.totals.out, now.out)
  const perDay = (u) => Object.values(u.daily).reduce((s, d) => s + (d.calls || 0), 0)
  for (const u of Object.values(p.byUser)) assert.equal(perDay(u), u.employeeId ? calls.byUser[u.userId]?.total || 0 : 0, u.userName)
  // the plan of the amo screen stays with the person
  await q(`UPDATE employees SET data = data || '{"amoUserId": 7}' WHERE id = 'e-gul'`)
  assert.equal((await report('owner', 'performance', { month: '2026-09' })).performance.byUser['7'].userName, 'Гуля')
})

test('«Сверка»: every difference has a reason, and the reasons add up', async () => {
  const ts = (iso) => Date.parse(iso) / 1000
  const MONTH = { month: '2026-10' }
  // sold in both, for another sum
  await student('r1'); await pay('r1p', 'r1', 1500000, '2026-10-05'); await pay('r1q', 'r1', 400000, '2026-10-25')
  const won = (amoId, extra) => deal({ at: '2026-10-01T05:00:00Z', who: 'e-gul', path: [['won', '2026-10-05T05:00:00Z']], amo: amoId, ...extra })
  await won(501, { student: 'r1', amount: 1200000 })
  await won(502, { amount: 700000, name: 'Закрыта без оплаты' })
  await deal({ at: '2026-10-02T05:00:00Z', path: [['lost', '2026-10-03T05:00:00Z']], reason: 'spam', amo: 503 })
  await deal({ at: '2026-10-31T20:00:00Z', amo: 504, name: 'Ноябрь в Ташкенте' })
  await deal({ at: '2026-10-09T05:00:00Z', name: 'Только в CRM' })
  await student('r2'); await pay('r2p', 'r2', 2000000, '2026-10-07') // a sale nobody led through the funnel
  await pay('r3p', undefined, 1000000, '2026-10-08', { cancelled: true })
  const L = (id, o) => ({ id, name: `amo ${id}`, pipeline_id: 1, status_id: 10, price: 0, responsible_user_id: 7, updated_at: ts('2026-10-20T05:00:00Z'), closed_at: null, ...o, created_at: ts(o.created || '2026-10-01T05:00:00Z'), ...(o.closed && { closed_at: ts(o.closed) }) })
  amo.leads = [
    L(501, { status_id: 142, closed: '2026-10-05T05:00:00Z', price: 1200000 }),
    L(502, { status_id: 142, closed: '2026-10-05T05:00:00Z', price: 700000 }),
    L(503, { status_id: 143, closed: '2026-10-03T05:00:00Z' }),
    L(504, { created: '2026-10-31T20:00:00Z' }),
    L(505, { created: '2026-10-11T05:00:00Z' }), // never loaded
    L(506, { pipeline_id: 2, status_id: 142, created: '2026-08-11T05:00:00Z', closed: '2026-10-12T05:00:00Z', price: 3000000 }),
  ]
  await q(`INSERT INTO tenant_integrations (id, tenant_id, data) VALUES ($1, $1, $2)`, [T, { amocrm: { subdomain: 'school', accessToken: 't' } }])
  amoDown = true
  const down = await report('owner', 'reconcile', MONTH)
  amoDown = false
  const r = await report('owner', 'reconcile', MONTH)
  assert.equal(r.amoError, null)
  const { requests, sales, revenue } = r.figures
  assert.deepEqual([requests.amo, sales.amo, revenue.amo], [5, 3, 4900000])
  const { now } = await report('owner', 'summary', OCT)
  assert.deepEqual([requests.crm, sales.finance, revenue.finance], [now.requests, now.sales, now.revenue])
  for (const [metric, sides] of Object.entries(r.figures)) for (const [side, value] of Object.entries(sides)) {
    if (value === null || (side === 'amo' && ['answerMin', 'callsIn', 'callsOut'].includes(metric))) continue
    const items = await list('owner', 'reconcile', `${metric}@${side}`, MONTH)
    if (metric === 'revenue') assert.equal(sum(items), value, `${metric} ${side}`)
    else if (!['eventConversion', 'answerMin'].includes(metric)) assert.equal(items.length, value, `${metric} ${side}`)
  }
  const of = (metric, side) => r.reasons.filter(x => x.metric === metric && x.side === side)
  const total = (list, key) => list.reduce((s, x) => s + x[key], 0)
  assert.equal(requests.amo + total(of('requests', 'amo'), 'count'), requests.crm)
  for (const side of ['amo', 'crm']) {
    assert.equal(sales[side] + total(of('sales', side), 'count'), sales.finance, `sales ${side}`)
    assert.equal(revenue[side] + total(of('revenue', side), 'sum'), revenue.finance, `revenue ${side}`)
  }
  assert.deepEqual(of('requests', 'amo').map(x => [x.code, x.count]).sort(), [['crm_only', 1], ['not_loaded', -1], ['other_day', -1], ['spam', -1]])
  const codes = Object.fromEntries(of('sales', 'amo').map(x => [x.code, x.count]))
  assert.deepEqual(codes, { postpay: -1, no_student: -1, no_deal: 1, crm_only: 1 })
  assert.equal(of('revenue', 'amo').find(x => x.code === 'price').sum, 300000)
  assert.deepEqual(r.cancelled, { count: 1, sum: 1000000 })
  // every reason opens its deals
  for (const x of r.reasons) assert.equal((await list('owner', 'reconcile', x.cell, MONTH)).length > 0, true, x.cell)
  const lost = await list('owner', 'reconcile', 'requests:amo:not_loaded', MONTH)
  assert.deepEqual([lost[0].amoId, lost[0].leadId], [505, null])

  // amoCRM didn't answer: the rest is still there
  assert.equal(down.amoError, 'token')
  assert.deepEqual([down.figures.sales.amo, down.figures.sales.finance, down.reasons.some(x => x.side === 'amo')], [null, sales.finance, false])
})

test('a later request does not take an old sale; one typed in right after the payment does', async () => {
  const FEB = { from: '2027-02-01', to: '2027-02-28' }
  await student('st-old', { createdBy: 'e-gul' })
  await pay('old1', 'st-old', 1000000, '2026-07-05')
  await deal({ at: '2027-02-10T05:00:00Z', who: 'e-gul', student: 'st-old', name: 'Второй курс' })
  await student('st-after', { createdBy: 'e-gul' })
  await pay('after1', 'st-after', 1000000, '2027-02-03')
  const typed = await deal({ at: '2027-02-05T05:00:00Z', path: [['won', '2027-02-05T05:01:00Z']], who: 'e-gul', student: 'st-after', name: 'Вбита после оплаты' })
  const { now } = await report('owner', 'summary', FEB)
  assert.deepEqual([now.requests, now.bought, now.sales], [2, 1, 1])
  assert.deepEqual((await list('owner', 'summary', 'bought', FEB)).map(i => i.leadId), [typed])

  const again = await deal({ at: '2027-02-12T05:00:00Z', path: [['won', '2027-02-13T05:00:00Z']], who: 'e-gul', student: 'st-old', amount: 900000 })
  const r = await report('owner', 'reconcile', { month: '2027-02' })
  assert.deepEqual(r.reasons.filter(x => x.side === 'crm' && x.metric === 'sales').map(x => [x.code, x.count]), [['repeat', -1]])
  assert.deepEqual((await list('owner', 'reconcile', 'sales:crm:repeat', { month: '2027-02' })).map(i => i.leadId), [again])
})

test('a split payment: a head sees only the shares of their own branch', async () => {
  const MAR = { from: '2027-03-01', to: '2027-03-31' }
  await student('st-split')
  await pay('split1', 'st-split', 1000000, '2027-03-05', { splits: [{ managerId: 'm-gul', amount: 300000 }, { managerId: 'm-sam', amount: 700000 }] })
  const revenue = async (who, extra = {}) => {
    const { now } = await report(who, 'summary', { ...MAR, ...extra })
    assert.equal(sum(await list(who, 'summary', 'revenue', { ...MAR, ...extra })), now.revenue)
    return now.revenue
  }
  assert.deepEqual([await revenue('owner'), await revenue('owner', { branchId: 'samarkand' }), await revenue('owner', { responsibleId: 'e-sam' })], [1000000, 700000, 700000])
  assert.deepEqual([await revenue('rop'), await revenue('rop', { responsibleId: 'e-gul' })], [300000, 300000])
  assert.deepEqual([await revenue('rop', { responsibleId: 'e-sam' }), await revenue('rop', { branchId: 'samarkand' })], [0, 0])
})

test('the reports only read: a school without reasons of its own stays without them', async () => {
  await q('UPDATE crm_leads SET loss_reason_id = NULL')
  await q('DELETE FROM crm_loss_reasons WHERE tenant_id = $1', [T])
  await report('owner', 'losses', SEP)
  assert.equal((await q('SELECT 1 FROM crm_loss_reasons WHERE tenant_id = $1', [T])).length, 0)
})
