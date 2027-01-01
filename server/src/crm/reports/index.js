// The reports of stage 7 (docs/ТЗ_CRM.md, 13.2). A report never returns a
// number of its own: it puts what it counted into a cell, and the number is
// the size (or the sum) of that cell. The list behind a number on the screen
// is the same cell, so the two cannot disagree.
//
//   build(world, cells) → what the screen draws; a cell's key is written next
//   to its number: 'sales', 'sales@<employee id>'…

import { workMinutes } from '../../../shared/workTime.js'
import { sameBranch } from '../../../shared/branchMatch.js'
import { within, dayOf, median, REACHED_SEC } from './world.js'
import { BACK } from '../calls.js'
import { NOT_POSTPAY } from '../service.js'
import { tashkentDay } from '../plans.js'

export class Cells {
  constructor() { this.map = new Map() }
  /** item: { lead, pay, call, studentId, at, amount, paid, min, days, … } — see details.js */
  add(key, item) {
    const list = this.map.get(key)
    if (list) list.push(item)
    else this.map.set(key, [item])
  }
  items(key) { return this.map.get(key) || [] }
  count(key) { return this.items(key).length }
  sum(key, field = 'amount') { return this.items(key).reduce((s, i) => s + (i[field] || 0), 0) }
  /** Seconds of talk in the calls of these cells. */
  talk(key) { return this.items(key).reduce((n, i) => n + (i.call.talkSec || 0), 0) }
  median(key, field = 'min') { return median(this.items(key).map(i => i[field])) }
}

const ratio = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null)
const leadItem = (lead, more) => ({ lead: lead.id, at: lead.created_at, ...more })
const payItem = (x, amount = x.amount) => ({ lead: x.lead?.id || null, studentId: x.pay.studentId, pay: x.pay.id, at: x.pay.date, amount, sale: x.sale })
export const callItem = (k, more) => ({ lead: k.lead_id, at: k.started_at, call: { id: k.id, direction: k.direction, status: k.status, talkSec: k.talk_sec, phone: k.phone, employeeId: k.employee_id }, name: k.contact_name, ...more })

// ─── 13.1: the nine figures ──────────────────────────────────────────────

async function figures(w, cells, p = '') {
  const money = !w.scope.hideMoney
  const [requests, answers, pays, parts, taken, calls, { saleOf }] = await Promise.all([
    w.requests(), w.answers(), w.payments(), money ? w.parts() : [], w.returnsTaken(), w.scope.canCalls ? w.calls() : [], w.links(),
  ])
  for (const l of requests) {
    cells.add(`${p}requests`, leadItem(l))
    if (saleOf.has(l.id)) cells.add(`${p}bought`, leadItem(l, { soldOn: saleOf.get(l.id).date }))
    if (!l.came) continue
    if (answers.has(l.id)) cells.add(`${p}answered`, leadItem(l, { min: answers.get(l.id) }))
    else if (l.kind === 'open') cells.add(`${p}unanswered`, leadItem(l))
  }
  for (const x of pays) {
    if (x.sale) cells.add(`${p}sales`, payItem(x))
    if (x.sale && x.lead?.back) cells.add(`${p}returnSales`, payItem(x))
    if (money) {
      cells.add(`${p}revenue`, payItem(x))
      if (!x.sale) cells.add(`${p}extra`, payItem(x))
    }
  }
  for (const i of parts) cells.add(`${p}parts`, { lead: i.lead_id, studentId: i.student_id, at: i.due, amount: i.amount, paid: i.paid })
  for (const l of taken) cells.add(`${p}returns`, leadItem(l))
  for (const k of calls) {
    if (k.direction !== 'out') continue
    cells.add(`${p}out`, callItem(k))
    if (k.talk_sec >= REACHED_SEC) cells.add(`${p}reached`, callItem(k))
  }
  const n = (key) => cells.count(p + key)
  const plan = cells.sum(`${p}parts`)
  const got = cells.sum(`${p}parts`, 'paid')
  return {
    requests: n('requests'), bought: n('bought'), sales: n('sales'),
    conversion: ratio(n('bought'), n('requests')), eventConversion: ratio(n('sales'), n('requests')),
    revenue: money ? cells.sum(`${p}revenue`) : null, extra: money ? cells.sum(`${p}extra`) : null,
    answerMin: cells.median(`${p}answered`), answered: n('answered'), unanswered: n('unanswered'),
    parts: n('parts'), plan: money ? plan : null, got: money ? got : null, collected: money ? ratio(got, plan) : null,
    returns: n('returns'), returnSales: n('returnSales'), returned: ratio(n('returnSales'), n('returns')),
    out: n('out'), reached: n('reached'), reach: ratio(n('reached'), n('out')),
  }
}

const shift = (date, days) => new Date(Date.parse(date) + days * 86_400_000).toISOString().slice(0, 10)
const monthEnd = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate() // m: 1…12

/** What a period is compared with: the same days of the month before, else the same number of days before it. */
export function periodBefore(from, to) {
  const [y, m, d] = from.split('-').map(Number)
  const [y2, m2, d2] = to.split('-').map(Number)
  if (d !== 1 || y !== y2 || m !== m2) {
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86_400_000) + 1
    return [shift(from, -days), shift(to, -days)]
  }
  const [py, pm] = m === 1 ? [y - 1, 12] : [y, m - 1]
  const last = monthEnd(py, pm)
  const day = d2 === monthEnd(y, m) ? last : Math.min(d2, last)
  const prefix = `${py}-${String(pm).padStart(2, '0')}`
  return [`${prefix}-01`, `${prefix}-${String(day).padStart(2, '0')}`]
}

async function summary(w, cells) {
  const [from, to] = periodBefore(w.from, w.to)
  const now = await figures(w, cells)
  const before = await figures(w.forPeriod(from, to), cells, 'before:')
  const days = new Map()
  for (let d = w.from; d <= w.to; d = shift(d, 1)) days.set(d, { date: d, requests: 0, sales: 0, revenue: 0 })
  for (const i of cells.items('requests')) { const d = dayOf(i.at); days.get(d).requests++; cells.add(`requests@${d}`, i) }
  for (const i of cells.items('sales')) { days.get(i.at).sales++; cells.add(`sales@${i.at}`, i) }
  for (const i of cells.items('revenue')) { days.get(i.at).revenue += i.amount; cells.add(`revenue@${i.at}`, i) }
  return { now, before, periodBefore: { from, to }, days: [...days.values()].map(d => (w.scope.hideMoney ? { ...d, revenue: null } : d)) }
}

// ─── 1. The funnel by stages ─────────────────────────────────────────────

async function funnel(w, cells) {
  const code = ['sales', 'return', 'postpay'].includes(w.q.funnel) ? w.q.funnel : 'sales'
  const leads = code === 'sales' ? await w.requests() : await w.created(code)
  const { rows: stages } = await w.db.query(
    `SELECT s.id, s.name, s.color, s.kind, s.code, s.sort FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id
      WHERE p.tenant_id = $1 AND p.code = $2 AND s.merged_into IS NULL ORDER BY s.sort`, [w.tenantId, code])
  const moves = await w.moves(p => `pl.code = ${p(code)} AND ${within('l.created_at', p(w.from), p(w.to))}`)
  const path = new Map()
  for (const m of moves) path.set(m.lead_id, [...(path.get(m.lead_id) || []), m])
  const byId = new Map(stages.map(s => [s.id, s]))
  const open = stages.filter(s => s.kind !== 'lost')
  const now = Date.now()

  for (const l of leads) {
    cells.add(`now@${l.stage_id}`, leadItem(l))
    const steps = path.get(l.id) || []
    // where it began: the stage the first move was made from, or the only one it has been on
    const visits = []
    if (!steps.length) visits.push({ id: l.stage_id, at: l.created_at })
    else if (byId.has(steps[0].from_id)) visits.push({ id: steps[0].from_id, at: l.created_at })
    for (const m of steps) if (visits.at(-1)?.id !== m.id) visits.push({ id: m.id, at: m.at })

    // A cancelled sale is not a sale the deal «once reached»
    const passed = visits.map(v => byId.get(v.id)).filter(s => s && s.kind !== 'lost' && (s.kind !== 'won' || l.kind === 'won'))
    const farthest = Math.max(-1, ...passed.map(s => s.sort))
    for (const s of open) if (s.sort <= farthest) cells.add(`reached@${s.id}`, leadItem(l))
    if (l.kind === 'lost') {
      const last = passed.filter(s => s.kind === 'open').at(-1) || open[0]
      if (last) cells.add(`lost@${last.id}`, leadItem(l, { reasonText: l.loss_reason }))
    }
    const stood = new Map()
    visits.forEach((v, i) => {
      if (byId.get(v.id)?.kind !== 'open') return
      const end = visits[i + 1]?.at || now
      stood.set(v.id, (stood.get(v.id) || 0) + Math.max(0, end - v.at) / 86_400_000)
    })
    for (const [id, days] of stood) cells.add(`days@${id}`, leadItem(l, { days: Math.round(days * 10) / 10 }))
  }
  const total = leads.length
  let previous = total
  return {
    funnel: code, total,
    stages: stages.map((s) => {
      const reached = s.kind === 'lost' ? cells.count(`now@${s.id}`) : cells.count(`reached@${s.id}`)
      const row = {
        id: s.id, name: s.name, color: s.color, kind: s.kind, code: s.code, reached, share: ratio(reached, total),
        step: s.kind === 'lost' ? null : ratio(reached, previous), now: cells.count(`now@${s.id}`), lost: cells.count(`lost@${s.id}`), days: cells.median(`days@${s.id}`, 'days'),
      }
      if (s.kind !== 'lost') previous = reached
      return row
    }),
  }
}

// ─── 2. Managers ─────────────────────────────────────────────────────────

/** Deals without a task, as they stand now (not of the period). */
const withoutTask = (w) => w.leads(() => `s.kind = 'open' AND ${NOT_POSTPAY('l')} AND pl.code IS DISTINCT FROM 'postpay'
  AND NOT EXISTS (SELECT 1 FROM crm_tasks t WHERE t.lead_id = l.id AND t.done_at IS NULL)`)

/** Deals whose client came to a lesson in the period, and those booked in it: [{ lead, at }]. */
async function lessonsOf(w, what) {
  const cond = (p) => `pl.code = 'sales' AND (EXISTS (SELECT 1 FROM crm_activities xa WHERE xa.lead_id = l.id AND xa.type = 'stage_change' AND ${within('xa.created_at', p(w.from), p(w.to))})
    OR EXISTS (SELECT 1 FROM crm_lesson_bookings xk JOIN crm_open_lessons xo ON xo.id = xk.lesson_id WHERE xk.lead_id = l.id AND (${within('xk.created_at', p(w.from), p(w.to))} OR ${within('xo.starts_at', p(w.from), p(w.to))})))`
  const [when, leads] = await Promise.all([w.once(w.own, 'lessons', () => w.lessons(cond)), w.once(w.own, 'lessonLeads', () => w.leads(cond))])
  return leads.filter(l => w.inPeriod(dayOf(when.get(l.id)?.[what]))).map(lead => ({ lead, at: when.get(lead.id)[what] }))
}

async function managers(w, cells) {
  const money = !w.scope.hideMoney
  const [b, requests, answers, pays, parts, calls, { saleOf }, idle, booked, came] = await Promise.all([
    w.basics(), w.requests(), w.answers(), w.payments(), money ? w.parts() : [], w.scope.canCalls ? w.calls() : [], w.links(), withoutTask(w), lessonsOf(w, 'booked'), lessonsOf(w, 'came'),
  ])
  const ids = new Set()
  const add = (key, id, item) => { ids.add(id || ''); cells.add(`${key}@${id || ''}`, item); cells.add(key, item) }
  for (const l of requests) {
    add('requests', l.responsible_id, leadItem(l))
    if (saleOf.has(l.id)) add('bought', l.responsible_id, leadItem(l, { soldOn: saleOf.get(l.id).date }))
    if (l.came && answers.has(l.id)) add('answered', l.responsible_id, leadItem(l, { min: answers.get(l.id) }))
  }
  for (const x of pays) {
    // a split payment: each manager gets their share, the total counts it once
    for (const { employee, amount } of x.people) {
      const id = employee?.doc || ''
      ids.add(id)
      if (x.sale) cells.add(`sales@${id}`, payItem(x, amount))
      if (money) cells.add(`revenue@${id}`, payItem(x, amount))
    }
    if (x.sale) cells.add('sales', payItem(x))
    if (money) cells.add('revenue', payItem(x))
  }
  for (const i of parts) add('parts', i.owner_id, { lead: i.lead_id, studentId: i.student_id, at: i.due, amount: i.amount, paid: i.paid })
  for (const k of calls) {
    if (k.direction !== 'out') continue
    add('out', k.who, callItem(k))
    if (k.talk_sec >= REACHED_SEC) add('reached', k.who, callItem(k))
  }
  for (const l of idle) add('idle', l.responsible_id, leadItem(l))
  for (const x of booked) add('booked', x.lead.responsible_id, { lead: x.lead.id, at: x.at })
  for (const x of came) add('came', x.lead.responsible_id, { lead: x.lead.id, at: x.at })

  const row = (suffix) => {
    const n = (key) => cells.count(key + suffix)
    const plan = cells.sum(`parts${suffix}`)
    const got = cells.sum(`parts${suffix}`, 'paid')
    return {
      requests: n('requests'), bought: n('bought'), conversion: ratio(n('bought'), n('requests')), answerMin: cells.median(`answered${suffix}`),
      out: n('out'), reached: n('reached'), reach: ratio(n('reached'), n('out')), booked: n('booked'), came: n('came'), sales: n('sales'),
      revenue: money ? cells.sum(`revenue${suffix}`) : null, plan: money ? plan : null, got: money ? got : null, collected: money ? ratio(got, plan) : null, idle: n('idle'),
    }
  }
  const rows = [...ids].map(id => ({ id, name: b.byDoc.get(id)?.name || null, ...row(`@${id}`) }))
    .sort((x, y) => (y.revenue || 0) - (x.revenue || 0) || y.sales - x.sales || y.requests - x.requests || (x.name || '').localeCompare(y.name || ''))
  return { rows, total: row('') }
}

// ─── 3. Sources ──────────────────────────────────────────────────────────

const NO_DEAL = '~' // money of students without a deal: no source is known

async function sources(w, cells) {
  const money = !w.scope.hideMoney
  const visitedIn = (p) => `pl.code = 'sales' AND ${within('l.created_at', p(w.from), p(w.to))}`
  const [requests, when, pays, { saleOf }] = await Promise.all([w.requests(), w.lessons(visitedIn), w.payments(), w.links()])
  const ids = new Set()
  const add = (key, id, item) => { ids.add(id); cells.add(`${key}@${id}`, item); cells.add(key, item) }
  for (const l of requests) {
    const source = w.sourceOf(l)
    add('requests', source, leadItem(l))
    if (when.get(l.id)?.came) add('came', source, { lead: l.id, at: when.get(l.id).came })
    if (saleOf.has(l.id)) add('bought', source, leadItem(l, { soldOn: saleOf.get(l.id).date }))
  }
  for (const x of pays) {
    const source = x.lead ? w.sourceOf(x.lead) : NO_DEAL
    if (x.sale) add('sales', source, payItem(x))
    if (money) add('revenue', source, payItem(x))
  }
  const row = (suffix) => {
    const n = (key) => cells.count(key + suffix)
    return { requests: n('requests'), came: n('came'), bought: n('bought'), conversion: ratio(n('bought'), n('requests')), sales: n('sales'), revenue: money ? cells.sum(`revenue${suffix}`) : null }
  }
  return {
    rows: [...ids].map(id => ({ id, ...row(`@${id}`) })).sort((a, b) => (a.id === NO_DEAL) - (b.id === NO_DEAL) || b.requests - a.requests || b.sales - a.sales),
    total: row(''),
  }
}

// ─── 4. Why clients say no ───────────────────────────────────────────────

async function losses(w, cells) {
  const group = ['branch', 'course'].includes(w.q.group) ? w.q.group : 'manager'
  const b = await w.basics()
  const leads = await w.leads(p => `pl.code = 'sales' AND s.kind = 'lost' AND ${within('l.closed_at', p(w.from), p(w.to))}`)
  const branchId = (l) => { // one id for every spelling of a branch
    const ref = w.branchOf(b, l)
    return (ref && b.branches.find(x => sameBranch(x.id, ref, b.branches))?.id) || ref
  }
  const groupOf = { manager: l => l.responsible_id || '', course: l => l.course_id || '', branch: branchId }[group]
  const reasons = new Map()
  const groups = new Map()
  for (const l of leads) {
    const reason = w.reasonOf(b, l)
    const r = reason?.id || (l.loss_reason ? `text:${l.loss_reason}` : '')
    const g = groupOf(l)
    reasons.set(r, { id: r, code: reason?.code || null, name: reason?.nameRu || l.loss_reason || null, nameUz: reason?.nameUz || null })
    if (!groups.has(g)) groups.set(g, new Set())
    groups.get(g).add(r)
    const item = leadItem(l, { at: l.closed_at, reasonText: l.loss_reason })
    cells.add('lost', item)
    cells.add(`lost@${r}`, item)
    cells.add(`group@${g}`, item)
    cells.add(`lost@${r}@${g}`, item)
  }
  const name = { manager: id => b.byDoc.get(id)?.name, course: id => b.courseName.get(id), branch: id => b.branches.find(x => x.id === id)?.name }[group]
  const byCount = (x, y) => y.count - x.count
  return {
    group, total: cells.count('lost'),
    reasons: [...reasons.values()].map(r => ({ ...r, count: cells.count(`lost@${r.id}`) })).sort(byCount),
    groups: [...groups].map(([id, rs]) => ({
      id, name: name(id) || null, count: cells.count(`group@${id}`),
      reasons: [...rs].map(r => ({ id: r, count: cells.count(`lost@${r}@${id}`) })).sort(byCount),
    })).sort(byCount),
  }
}

// ─── 5. Доплаты ──────────────────────────────────────────────────────────

const ageOf = (days) => (days <= 7 ? '1-7' : days <= 30 ? '8-30' : '31')

async function payments(w, cells) {
  const today = tashkentDay()
  const [b, parts] = await Promise.all([w.basics(), w.parts()])
  const params = [w.tenantId, w.from, w.to]
  const seen = w.scope.payer(params, { owner: 'p.owner_id' })
  const { rows: broken } = await w.db.query(
    `SELECT p.owner_id, p.student_id, p.lead_id, e.created_at, s.data->>'branch' AS branch, s.data->>'course' AS course FROM payment_plan_events e JOIN payment_plans p ON p.id = e.plan_id JOIN students s ON s.id = p.student_id
      WHERE p.tenant_id = $1 AND e.type = 'promise_broken' AND ${within('e.created_at', '$2', '$3')} AND ${seen}`, params)
  const ids = new Set()
  const add = (key, id, item) => { ids.add(id || ''); cells.add(`${key}@${id || ''}`, item); cells.add(key, item) }
  for (const i of parts) {
    const item = { lead: i.lead_id, studentId: i.student_id, at: i.due, amount: i.amount, paid: i.paid }
    add('parts', i.owner_id, item)
    if (i.paid > 0) add('got', i.owner_id, { ...item, amount: i.paid })
    cells.add(`due@${i.due}`, item)
    if (i.paid >= i.amount) continue
    const left = { ...item, amount: i.amount - i.paid }
    add(i.due < today ? 'overdue' : 'expected', i.owner_id, left)
    if (i.due < today) cells.add(`age@${ageOf((Date.parse(today) - Date.parse(i.due)) / 86_400_000)}`, left)
  }
  for (const e of broken.filter(await w.planFilter())) {
    add('broken', e.owner_id, { lead: e.lead_id, studentId: e.student_id, at: e.created_at })
  }
  const row = (suffix) => {
    const [plan, got] = [cells.sum(`parts${suffix}`), cells.sum(`got${suffix}`)]
    return { parts: cells.count(`parts${suffix}`), plan, got, overdue: cells.sum(`overdue${suffix}`), expected: cells.sum(`expected${suffix}`), collected: ratio(got, plan), broken: cells.count(`broken${suffix}`) }
  }
  return {
    enabled: w.rules.payment_plans.enabled, total: row(''),
    ages: ['1-7', '8-30', '31'].map(id => ({ id, count: cells.count(`age@${id}`), sum: cells.sum(`age@${id}`) })),
    days: [...new Set(parts.map(i => i.due))].sort().map(date => ({ date, plan: cells.sum(`due@${date}`), got: cells.sum(`due@${date}`, 'paid') })),
    rows: [...ids].map(id => ({ id, name: b.byDoc.get(id)?.name || null, ...row(`@${id}`) })).sort((x, y) => y.plan - x.plan),
  }
}

// ─── 6. «Возврат лидов» by reasons ───────────────────────────────────────

async function returns(w, cells) {
  const money = !w.scope.hideMoney
  const [b, queued, taken, pays] = await Promise.all([w.basics(), w.created('return'), w.returnsTaken(), w.payments()])
  const sold = pays.filter(x => x.lead?.back)
  // return deal → the refused deal; a brought-back sale → return deal → the refused deal
  const ids = [...new Set([...queued, ...taken].map(l => l.parent_lead_id).concat(sold.map(x => x.lead.parent_lead_id)).filter(Boolean))]
  const { rows } = await w.db.query(
    `SELECT l.id, l.loss_reason, l.loss_reason_id, l.parent_lead_id, p.code AS funnel FROM crm_leads l JOIN crm_pipelines p ON p.id = l.pipeline_id
      WHERE l.tenant_id = $1 AND (l.id = ANY($2::uuid[]) OR l.id IN (SELECT parent_lead_id FROM crm_leads x WHERE x.id = ANY($2::uuid[])))`, [w.tenantId, ids])
  const known = new Map(rows.map(r => [r.id, r]))
  const refused = (id) => { const l = known.get(id); return l?.funnel === 'return' ? known.get(l.parent_lead_id) : l }
  const contacted = new Set((await w.moves(p => `pl.code = 'return' AND l.id = ANY(${p(taken.map(l => l.id))}::uuid[])`)).filter(m => m.code === 'contacted').map(m => m.lead_id))
  const reasons = new Map()
  const add = (key, parent, item) => {
    const from = refused(parent)
    const reason = from && w.reasonOf(b, from)
    const id = reason?.id || ''
    reasons.set(id, { id, code: reason?.code || null, name: reason?.nameRu || null, nameUz: reason?.nameUz || null })
    cells.add(`${key}@${id}`, item)
    cells.add(key, item)
  }
  for (const l of queued) add('queued', l.parent_lead_id, leadItem(l))
  for (const l of taken) {
    add('returns', l.parent_lead_id, leadItem(l))
    if (contacted.has(l.id) || l.stage_code === 'contacted' || l.kind === 'won') add('contacted', l.parent_lead_id, leadItem(l))
    if (l.kind === 'won') add('back', l.parent_lead_id, leadItem(l))
    if (l.kind === 'lost') add('final', l.parent_lead_id, leadItem(l))
  }
  for (const x of sold) {
    if (x.sale) add('returnSales', x.lead.parent_lead_id, payItem(x))
    if (money) add('returnRevenue', x.lead.parent_lead_id, payItem(x))
  }
  const row = (suffix) => {
    const n = (key) => cells.count(key + suffix)
    return {
      queued: n('queued'), returns: n('returns'), contacted: n('contacted'), back: n('back'), final: n('final'), returnSales: n('returnSales'),
      returned: ratio(n('returnSales'), n('returns')), revenue: money ? cells.sum(`returnRevenue${suffix}`) : null,
    }
  }
  return {
    enabled: w.rules.return_leads.enabled, total: row(''),
    rows: [...reasons.values()].map(r => ({ ...r, ...row(`@${r.id}`) })).sort((x, y) => y.returns - x.returns || y.queued - x.queued),
  }
}

// ─── 7. Calls ────────────────────────────────────────────────────────────

async function calls(w, cells) {
  const [b, rows] = await Promise.all([w.basics(), w.calls({ back: BACK('k') })])
  const ids = new Set()
  const hourOf = (at) => new Date(at.getTime() + 5 * 3600_000).getUTCHours()
  for (const k of rows) {
    const put = (key, more) => {
      const item = callItem(k, more)
      ids.add(k.who || '')
      cells.add(key, item)
      cells.add(`${key}@${k.who || ''}`, item)
      cells.add(`${key}#${hourOf(k.started_at)}`, item)
    }
    if (k.direction === 'out') {
      put('out')
      if (k.talk_sec >= REACHED_SEC) put('reached')
      if (k.talk_sec) put('talk')
    } else if (k.missed) {
      put('missed')
      if (k.back_at) put('calledBack', { min: workMinutes(k.started_at, k.back_at, w.hours) })
      else put('notCalledBack')
    } else {
      put('accepted')
      if (k.talk_sec) put('talk')
    }
  }
  const row = (suffix) => {
    const n = (key) => cells.count(key + suffix)
    return {
      accepted: n('accepted'), missed: n('missed'), out: n('out'), reached: n('reached'), reach: ratio(n('reached'), n('out')),
      calledBack: n('calledBack'), notCalledBack: n('notCalledBack'), backMin: cells.median(`calledBack${suffix}`), talkSec: cells.talk(`talk${suffix}`),
    }
  }
  return {
    enabled: w.rules.calls.enabled, total: row(''),
    hours: Array.from({ length: 24 }, (_, hour) => ({ hour, accepted: cells.count(`accepted#${hour}`), missed: cells.count(`missed#${hour}`), out: cells.count(`out#${hour}`) })),
    rows: [...ids].map(id => ({ id, name: b.byDoc.get(id)?.name || null, ...row(`@${id}`) })).sort((x, y) => (y.out + y.accepted) - (x.out + x.accepted)),
  }
}

// ─── 8. The AI agent ─────────────────────────────────────────────────────

async function ai(w, cells) {
  const b = await w.basics()
  const params = [w.tenantId, w.from, w.to]
  const seen = w.scope.chat(params)
  const { rows: talks } = await w.db.query(
    `SELECT v.id, v.name, v.contact_id, ch.type AS channel, x.at, x.replies, l.id AS lead_id, l.responsible_id, l.branch_id, l.course_id, l.source, l.origin_source
       FROM (SELECT m.conversation_id, min(m.created_at) AS at, count(*)::int AS replies FROM crm_messages m
              WHERE m.tenant_id = $1 AND m.author_type = 'ai' AND m.direction = 'out' AND m.status <> 'error' AND ${within('m.created_at', '$2', '$3')} GROUP BY 1) x
       JOIN crm_conversations v ON v.id = x.conversation_id JOIN crm_channels ch ON ch.id = v.channel_id
       LEFT JOIN crm_leads l ON l.id = v.lead_id AND l.deleted_at IS NULL LEFT JOIN crm_contacts c ON c.id = v.contact_id
      WHERE ${seen}`, params)
  const { branchId, responsibleId, courseId, source } = w.q
  const fits = (r) => ((branchId || responsibleId || courseId || source) ? !!r.lead_id && w.passes(b, r) : true)
  for (const v of talks.filter(fits)) {
    const item = { lead: v.lead_id, name: v.name, at: v.at, replies: v.replies }
    cells.add('talks', item)
    cells.add(`talks@${v.channel}`, item)
  }
  const [bookedLeads, handed, pays, talked] = await Promise.all([
    w.leads(p => `l.id IN (SELECT k.lead_id FROM crm_lesson_bookings k WHERE k.tenant_id = l.tenant_id AND k.created_by IS NULL AND ${within('k.created_at', p(w.from), p(w.to))})`),
    w.leads(p => `l.id IN (SELECT a.lead_id FROM crm_activities a WHERE a.tenant_id = l.tenant_id AND a.type = 'system' AND a.meta->>'handoff' = 'true' AND ${within('a.created_at', p(w.from), p(w.to))})`),
    w.payments(),
    w.db.query(`SELECT DISTINCT v.lead_id, v.contact_id FROM crm_conversations v WHERE v.tenant_id = $1 AND EXISTS (SELECT 1 FROM crm_messages m WHERE m.conversation_id = v.id AND m.author_type = 'ai' AND m.direction = 'out' AND m.status <> 'error')`, [w.tenantId]),
  ])
  for (const l of bookedLeads) cells.add('aiBooked', leadItem(l))
  for (const l of handed) cells.add('handed', leadItem(l))
  const deals = new Set(talked.rows.map(r => r.lead_id))
  const people = new Set(talked.rows.map(r => r.contact_id))
  for (const x of pays) if (x.sale && x.lead && (deals.has(x.lead.id) || people.has(x.lead.contact_id))) cells.add('aiSales', payItem(x))
  const channels = [...new Set(talks.map(v => v.channel))].map(id => ({ id, talks: cells.count(`talks@${id}`) })).filter(c => c.talks)
  return {
    enabled: w.rules.chats.enabled && w.rules.chats.params.ai === true,
    talks: cells.count('talks'), booked: cells.count('aiBooked'), handed: cells.count('handed'), sales: cells.count('aiSales'),
    bookedShare: ratio(cells.count('aiBooked'), cells.count('talks')), handedShare: ratio(cells.count('handed'), cells.count('talks')), channels,
  }
}

export const REPORTS = { summary, funnel, managers, sources, losses, payments, returns, calls, ai }

/** Which reports a role opens (section 12). */
export function reportsFor(scope) {
  if (scope.kind === 'postpay') return ['payments']
  if (scope.readOnly) return ['sources', 'ai'] // smm: chats and where the clients come from
  return Object.keys(REPORTS).filter(r => r !== 'payments' || !scope.hideMoney)
}
