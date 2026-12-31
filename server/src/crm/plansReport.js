// Reports of «Доплаты» (docs/ТЗ_CRM.md, 6.7) and the trial run of the transfer
// of old debts. Nothing here writes.

import { DUE_SOON_DAYS, addDays, addMonths, allocate, diffDays, isFreeOfCharge, isPaidPayment, paidTotal } from '../../shared/paymentPlan.js'
import { PLAN_PAYMENT_FIELDS, monthOf, startingPlan } from './plans.js'

/** Income payments by student, for many students at once. */
async function paymentsByStudent(db, tenantId) {
  const { rows } = await db.query(`SELECT ${PLAN_PAYMENT_FIELDS} FROM payments p WHERE p.tenant_id = $1 AND p.type = 'income' AND p.student_id IS NOT NULL`, [tenantId])
  const by = new Map()
  for (const p of rows) {
    p.amount = Math.round(Number(p.amount) || 0)
    if (!by.has(p.studentId)) by.set(p.studentId, [])
    by.get(p.studentId).push(p)
  }
  return by
}

const zero = () => ({ plan: 0, got: 0, expected: 0, overdue: 0, broken: 0, students: 0 })

/**
 * A month of the schedule. For every part due in it: plan = got + overdue +
 * expected; `money` is what actually came in the month towards any part.
 * Debts by age count everything overdue today, of any month.
 */
export async function monthReport(db, tenantId, { month, today, scope, branches = null }) {
  const from = `${month}-01`
  const to = addDays(addMonths(from, 1), -1)
  const params = [tenantId]
  const seen = scope.payer(params, { owner: 'p.owner_id' })
  let where = `p.tenant_id = $1 AND ${seen}`
  if (branches?.length) { params.push(branches); where += ` AND s.data->>'branch' = ANY($${params.length}::text[])` }
  const FROM = `FROM payment_plans p JOIN students s ON s.id = p.student_id WHERE ${where}`

  const { rows: parts } = await db.query(
    `SELECT p.id AS plan_id, p.owner_id, i.due_date, i.amount, i.paid_amount
       FROM payment_installments i JOIN payment_plans p ON p.id = i.plan_id JOIN students s ON s.id = p.student_id
      WHERE ${where} AND p.status = 'active' AND coalesce(s.status, '') <> 'archived'
        AND (i.due_date BETWEEN $${params.length + 1} AND $${params.length + 2} OR (i.due_date < $${params.length + 3} AND i.paid_amount < i.amount))`,
    [...params, from, to, today])
  const { rows: broken } = await db.query(
    `SELECT p.owner_id, count(*)::int AS n FROM payment_plan_events e JOIN payment_plans p ON p.id = e.plan_id JOIN students s ON s.id = p.student_id
      WHERE ${where} AND e.type = 'promise_broken' AND (e.created_at AT TIME ZONE 'Asia/Tashkent')::date BETWEEN $${params.length + 1} AND $${params.length + 2} GROUP BY 1`,
    [...params, from, to])
  const { rows: ended } = await db.query(
    `SELECT p.student_id, s.data->>'name' AS name, p.lead_id, p.cancelled ${FROM} AND p.status = 'cancelled' AND p.cancelled->>'on' BETWEEN $${params.length + 1} AND $${params.length + 2}
      ORDER BY p.cancelled->>'on' DESC`, [...params, from, to])

  const total = zero()
  const people = new Map()
  const days = new Map()
  const ages = { week: { sum: 0, students: new Set() }, month: { sum: 0, students: new Set() }, older: { sum: 0, students: new Set() } }
  const studentsOf = new Map()
  const person = (id) => { if (!people.has(id)) { people.set(id, zero()); studentsOf.set(id, new Set()) } return people.get(id) }
  for (const p of parts) {
    const rest = p.amount - p.paid_amount
    const late = p.due_date < today
    if (p.due_date >= from && p.due_date <= to) {
      const day = days.get(p.due_date) || { plan: 0, got: 0 }
      for (const t of [total, person(p.owner_id)]) {
        t.plan += p.amount
        t.got += p.paid_amount
        t[late ? 'overdue' : 'expected'] += rest
      }
      studentsOf.get(p.owner_id).add(p.plan_id)
      day.plan += p.amount
      day.got += p.paid_amount
      days.set(p.due_date, day)
    }
    if (late && rest > 0) {
      const n = diffDays(p.due_date, today)
      const age = ages[n <= 7 ? 'week' : n <= 30 ? 'month' : 'older']
      age.sum += rest
      age.students.add(p.plan_id)
    }
  }
  for (const b of broken) { total.broken += b.n; person(b.owner_id).broken += b.n }

  // what came in: laid out over the parts, so prepayments are not counted
  const { rows: plans } = await db.query(`SELECT p.id, p.student_id, p.prepaid ${FROM} AND p.status = 'active' AND EXISTS (
    SELECT 1 FROM payments x WHERE x.student_id = p.student_id AND x.type = 'income' AND x.pay_date BETWEEN $${params.length + 1} AND $${params.length + 2})`, [...params, from, to])
  let money = 0
  if (plans.length) {
    const ids = plans.map(p => p.id)
    const [{ rows: all }, { rows: pays }] = await Promise.all([
      db.query('SELECT plan_id, seq, due_date, amount FROM payment_installments WHERE plan_id = ANY($1::uuid[])', [ids]),
      db.query(`SELECT ${PLAN_PAYMENT_FIELDS} FROM payments p WHERE p.tenant_id = $1 AND p.type = 'income' AND p.student_id = ANY($2::text[])`, [tenantId, plans.map(p => p.student_id)]),
    ])
    for (const p of plans) {
      const laid = allocate(all.filter(i => i.plan_id === p.id).map(i => ({ seq: i.seq, date: i.due_date, amount: i.amount })), p.prepaid, pays.filter(x => x.studentId === p.student_id))
      for (const part of laid) for (const b of part.by) if (b.date >= from && b.date <= to) money += b.amount
    }
  }

  return {
    month, today, total: { ...total, money },
    ages: Object.fromEntries(Object.entries(ages).map(([k, v]) => [k, { sum: v.sum, students: v.students.size }])),
    people: [...people].map(([id, t]) => ({ ownerId: id, ...t, students: studentsOf.get(id).size })).sort((a, b) => b.plan - a.plan),
    days: [...days].map(([date, d]) => ({ date, ...d })).sort((a, b) => a.date.localeCompare(b.date)),
    terminated: ended.map(r => ({ studentId: r.student_id, name: r.name, leadId: r.lead_id, ...r.cancelled })),
  }
}

const studentRow = (s, debt, paid, extra = {}) => ({
  studentId: s.id, name: s.name || '', phone: s.phone || '', course: s.course || '', branch: s.branch || '', debt, paid, total: Math.round(Number(s.totalCoursePrice) || 0), ...extra,
})

/** Old debts nobody has agreed a date for. */
export async function withoutSchedule(db, tenantId, { scope }) {
  const params = [tenantId]
  const seen = scope.payer(params)
  const { rows } = await db.query(
    `SELECT s.id, s.data FROM students s WHERE s.tenant_id = $1 AND ${seen} AND coalesce(s.status, '') <> 'archived'
        AND safe_numeric(s.data->>'totalCoursePrice') > 0 AND coalesce(s.data->>'paymentState', '') <> 'cancelled'
        AND NOT EXISTS (SELECT 1 FROM payment_plans p WHERE p.student_id = s.id AND p.status = 'active')`, params)
  if (!rows.length) return []
  const pays = await paymentsByStudent(db, tenantId)
  return rows.map(r => ({ ...r.data, id: r.id })).flatMap((s) => {
    const list = pays.get(s.id) || []
    const paid = paidTotal(list)
    const debt = Math.max(0, Math.round(Number(s.totalCoursePrice)) - paid)
    // without a payment there was no sale: nothing to collect
    if (!debt || !paid || isFreeOfCharge(s, paid)) return []
    const last = list.filter(isPaidPayment).map(p => p.date || '').sort().at(-1) || null
    return [studentRow(s, debt, paid, { lastPayment: last, frozen: s.status === 'frozen' })]
  }).sort((a, b) => b.debt - a.debt)
}

/**
 * What turning the switch on does to today's debts. `before` is the debt as
 * the screens count it now (price − payments, archive excluded); every sum
 * that does not arrive in `after` is in `differences` with its reason.
 */
export async function transferReport(db, tenantId, { today }) {
  const [{ rows }, pays, { rows: active }] = await Promise.all([
    db.query(`SELECT id, data FROM students WHERE tenant_id = $1 AND safe_numeric(data->>'totalCoursePrice') > 0`, [tenantId]),
    paymentsByStudent(db, tenantId),
    db.query(`SELECT p.student_id, sum(i.amount - i.paid_amount) AS rest, min(i.due_date) FILTER (WHERE i.paid_amount < i.amount) AS due
                FROM payment_plans p JOIN payment_installments i ON i.plan_id = p.id WHERE p.tenant_id = $1 AND p.status = 'active' GROUP BY 1`, [tenantId]),
  ])
  const done = new Map(active.map(a => [a.student_id, a]))
  const out = {
    students: 0, before: 0, after: 0,
    scheduled: { count: 0, sum: 0 }, noSchedule: { count: 0, sum: 0, items: [] },
    states: { on_schedule: 0, due_soon: 0, overdue: 0, overdue_long: 0, frozen: 0 },
    deals: 0, debtorsNow: 0, debtorsAfter: 0, differences: [],
  }
  for (const r of rows) {
    const s = { ...r.data, id: r.id }
    const list = pays.get(s.id) || []
    const paid = paidTotal(list)
    const total = Math.round(Number(s.totalCoursePrice))
    const debt = Math.max(0, total - paid)
    if (s.status === 'debtor') out.debtorsNow++
    const old = done.get(s.id)
    const kept = s.paymentState === 'cancelled'
    if (s.status === 'archived' || kept || (!debt && !old)) continue
    const differ = (reason, sum) => { if (out.differences.length < 500) out.differences.push(studentRow(s, sum, paid, { reason })) }
    out.students++
    out.before += debt
    const free = isFreeOfCharge(s, paid)
    const start = old ? null : startingPlan(s, list)
    const sum = old ? old.rest : start ? start.parts.reduce((x, p) => x + p.amount, 0) : free || !paid ? 0 : debt
    if (free) differ('free', debt - sum)
    else if (!paid && !old && !start) differ('unpaid', debt)
    else if (sum !== debt) differ('other', debt - sum)
    out.after += sum
    if (!sum) continue
    if (!old && !start) {
      out.noSchedule.count++
      out.noSchedule.sum += sum
      if (out.noSchedule.items.length < 500) out.noSchedule.items.push(studentRow(s, sum, paid))
      if (s.status === 'debtor') out.debtorsAfter++
      continue
    }
    out.scheduled.count++
    out.scheduled.sum += sum
    const due = old?.due || start.parts[0].date
    const days = diffDays(today, due)
    out.states[s.status === 'frozen' ? 'frozen' : days < -7 ? 'overdue_long' : days < 0 ? 'overdue' : days <= DUE_SOON_DAYS ? 'due_soon' : 'on_schedule']++
    if (days < 0 && s.status !== 'frozen') out.debtorsAfter++
    if (paid >= monthOf(s, list)) out.deals++
  }
  out.difference = out.before - out.after
  return out
}
