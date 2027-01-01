// Payment schedules and «Контроль постоплат» (docs/ТЗ_CRM.md, section 6).
//
// syncStudentPlan() recalculates one student: parts → payment state → the
// student's status and nextPaymentDate → the deal, its stage and its tasks.
// It is run by the queue after every change of payments or of the student's
// terms, by every action below, and for everybody once a day (crm/plansDaily.js).
// Repeating it changes nothing. All of it works only while the school's
// `payment_plans` switch is on.

import { randomUUID } from 'node:crypto'
import { normalizePhone } from '../lib/phone.js'
import { badRequest, notFound } from '../lib/errors.js'
import { addActivity, findOrCreateContact } from './service.js'
import { loadRules } from './rules.js'
import { codedPipeline } from './sales.js'
import { computeCountedSaleIds, crossesThreshold, monthlyThresholdFor } from '../../shared/countedSales.js'
import {
  LONG_OVERDUE_DAYS, PROMISE_DAYS, SELF_POSTPONE_DAYS, SELF_POSTPONES,
  addDays, addMonths, allocate, diffDays, fitParts, isDate, isFreeOfCharge, isPaidPayment, paidTotal, partsProblem, planState, sortParts, studentDebt,
} from '../../shared/paymentPlan.js'

export const POSTPAY_STAGES = ['on_schedule', 'due_soon', 'overdue', 'promised', 'overdue_long', 'frozen', 'won', 'lost']
const HEADS = ['owner', 'admin', 'branch_director', 'rop']

export const tashkentDay = (now = new Date()) => new Date(now.getTime() + 5 * 3600_000).toISOString().slice(0, 10)
const at = (day, hour) => new Date(`${day}T${String(hour).padStart(2, '0')}:00:00+05:00`)
const sum = (n) => `${Math.round(n).toLocaleString('ru-RU').replace(/[\u00a0\u202f]/g, ' ')} сум`
const day = (d) => d.split('-').reverse().join('.')

export const PLAN_PAYMENT_FIELDS = `
  p.id, p.student_id AS "studentId", p.type, p.amount, p.pay_date AS date, p.method,
  coalesce(p.data->>'cancelled', 'false') = 'true' AS cancelled, p.data->>'createdAt' AS "createdAt",
  p.manager_id AS "managerId", p.data->>'createdBy' AS "createdBy", p.data->>'nextPaymentDate' AS "nextPaymentDate",
  p.data->'planParts' AS "planParts", p.data->>'contractLang' AS "contractLang",
  safe_numeric(p.data->>'monthlyPrice') AS "monthlyPrice", safe_numeric(p.data->>'totalCoursePrice') AS "totalCoursePrice",
  safe_numeric(p.data->>'durationMonths') AS "durationMonths", safe_numeric(p.data->>'trancheNumber') AS "trancheNumber",
  coalesce(p.data->>'isCompanyPayer', 'false') = 'true' AS "isCompanyPayer",
  p.data->>'payerCompanyName' AS "companyName", p.data->>'payerCompanyPhone' AS "companyPhone",
  (coalesce(p.data->>'contractSigned', 'false') = 'true' OR coalesce(p.data->>'signatureData', '') <> '') AS "contractSigned"`

const paidAt = (p) => p.createdAt || `${p.date || ''}T12:00:00`
const newestFirst = (pays) => [...pays].sort((a, b) => (b.date || '').localeCompare(a.date || '') || paidAt(b).localeCompare(paidAt(a)))

/** The price of a month: below it the money is a booking, not yet a student who owes. */
export const monthOf = (student, pays) => monthlyThresholdFor(pays) || (Number(student.totalCoursePrice) || 0) / 3

/**
 * The schedule a student starts with: the one agreed in the payment form, else
 * the old single date as one part. null — there is a debt and no date.
 */
export function startingPlan(student, pays, { after = '' } = {}) {
  const money = newestFirst(pays.filter(isPaidPayment)).filter(p => paidAt(p) > after)
  const paid = paidTotal(pays)
  const total = Math.round(Number(student.totalCoursePrice) || 0)
  const rest = Math.max(0, total - paid)
  if (!rest || isFreeOfCharge(student, paid)) return null
  const form = money.find(p => Array.isArray(p.planParts) && p.planParts.length)
  let parts = form?.planParts.map(p => ({ date: p.date, amount: Math.round(Number(p.amount)) }))
  if (parts && ['amount', 'date', 'empty', 'many'].includes(partsProblem(parts, rest))) parts = null
  if (parts) return { source: 'form', paymentId: form.id, total, prepaid: total - rest, parts: fitParts(parts, rest - parts.reduce((s, p) => s + p.amount, 0)).parts }
  const date = after ? money[0]?.nextPaymentDate : student.nextPaymentDate || money.find(p => p.nextPaymentDate)?.nextPaymentDate
  if (!isDate(String(date || '').slice(0, 10))) return null
  return { source: 'date', paymentId: money[0]?.id || null, total, prepaid: total - rest, parts: [{ date: String(date).slice(0, 10), amount: rest }] }
}

export const EMPLOYEE_ACTIVE = `coalesce(e.status, 'active') = 'active' AND coalesce(e.data->>'deleted', 'false') <> 'true'`

/** Payments know people by managerId or by the old numeric id, the CRM by document id. */
async function employeeOf(db, tenantId, payment) {
  const refs = [payment?.managerId, payment?.createdBy].filter(Boolean).map(String)
  if (!refs.length) return null
  const { rows: [e] } = await db.query(
    `SELECT e.id FROM employees e WHERE e.tenant_id = $1 AND ${EMPLOYEE_ACTIVE} AND e.data->>'role' <> 'student'
        AND (e.data->>'managerId' = ANY($2::text[]) OR e.id = ANY($2::text[]) OR e.data->>'id' = ANY($2::text[]))
      ORDER BY (e.data->>'managerId' = $3) DESC NULLS LAST LIMIT 1`, [tenantId, refs, payment.managerId || ''])
  return e?.id || null
}

/** Head of sales of the student's branch, else any, else the owner. */
export async function headOf(db, tenantId, branch) {
  const { rows: [e] } = await db.query(
    `SELECT e.id FROM employees e WHERE e.tenant_id = $1 AND ${EMPLOYEE_ACTIVE} AND e.data->>'role' = ANY($3::text[])
      ORDER BY (e.data->>'role' = 'rop' AND e.data->>'branch' = $2) DESC NULLS LAST, (e.data->>'role' = 'rop') DESC,
               (e.data->>'role' = 'owner') DESC, e.id LIMIT 1`, [tenantId, branch || '', HEADS])
  return e?.id || null
}

/** Who sold the course collects the rest (В1): the counted sale, else the payment that made a month, else the last one taken by a person. */
async function sellerOf(db, tenantId, pays, month) {
  const money = pays.filter(isPaidPayment)
  const counted = computeCountedSaleIds(money)
  let before = 0
  const crossing = newestFirst(money).reverse().find(p => { const hit = crossesThreshold(before, p.amount, month); before += p.amount; return hit })
  for (const p of [money.find(x => counted.has(x.id)), crossing, ...newestFirst(money)]) {
    const id = p && await employeeOf(db, tenantId, p)
    if (id) return id
  }
  return null
}

const mapPart = (r) => ({ id: r.id, seq: r.seq, date: r.due_date, amount: r.amount, paid: r.paid_amount, paidAt: r.paid_at, base: r.base_date, postponed: r.postponed })

export async function planParts(db, planId) {
  const { rows } = await db.query('SELECT * FROM payment_installments WHERE plan_id = $1 ORDER BY due_date, seq', [planId])
  return rows.map(mapPart)
}

/** One-time events have a key; false when that one is already there. */
export async function planEvent(db, plan, type, { before = null, after = null, authorId = null, reason = null, key = null } = {}) {
  const { rowCount } = await db.query(
    `INSERT INTO payment_plan_events (tenant_id, plan_id, type, before, after, author_id, reason, key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (plan_id, key) WHERE key IS NOT NULL DO NOTHING`,
    [plan.tenant_id, plan.id, type, before && JSON.stringify(before), after && JSON.stringify(after), authorId, reason, key])
  return rowCount > 0
}

const brief = (parts) => sortParts(parts).map(p => ({ date: p.date, amount: p.amount }))

/** Write the parts of a plan; those with an id keep their history of moves. */
async function saveParts(db, plan, parts) {
  const list = sortParts(parts)
  await db.query('DELETE FROM payment_installments WHERE plan_id = $1', [plan.id])
  for (const [i, p] of list.entries()) {
    await db.query(
      `INSERT INTO payment_installments (id, tenant_id, plan_id, seq, due_date, base_date, postponed, amount, paid_amount, paid_at)
       VALUES (coalesce($1::uuid, gen_random_uuid()), $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [p.id || null, plan.tenant_id, plan.id, i + 1, p.date, p.base || p.date, p.postponed || 0, p.amount, p.paid || 0, p.paidAt || null])
  }
}

async function insertPlan(db, tenantId, studentId, start, { ownerId, payer, authorId = null }) {
  const { rows: [plan] } = await db.query(
    `INSERT INTO payment_plans (tenant_id, student_id, owner_id, total, prepaid, source, payment_id, payer, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *`,
    [tenantId, studentId, ownerId, start.total, start.prepaid, start.source, start.paymentId || null, payer, authorId])
  await saveParts(db, plan, start.parts)
  await planEvent(db, plan, 'created', {
    after: { total: start.total, prepaid: start.prepaid, parts: brief(start.parts) }, authorId, key: start.source === 'form' ? `form:${start.paymentId}` : null,
  })
  return plan
}

/** Keep total = prepaid + parts when the price or the earlier payments change. */
async function balance(db, plan, parts, { total, paid, today }) {
  const delta = total - plan.total
  const lost = Math.max(0, plan.prepaid - paid)
  if (!delta && !lost) return { plan, parts }
  let list = parts
  let prepaid = plan.prepaid - lost
  const add = (n, target) => {
    if (target) list = list.map(p => (p === target ? { ...p, amount: p.amount + n } : p))
    else list = [...list, { date: addMonths(today, 1), amount: n }]
  }
  const open = (p) => p && p.paid < p.amount
  // earlier money taken back is owed with the next part, a higher price with the last one
  if (lost) add(lost, list.find(open))
  if (delta > 0) add(delta, open(list.at(-1)) ? list.at(-1) : null)
  if (delta < 0) { const cut = fitParts(list, delta); list = cut.parts; prepaid += cut.left }
  const { rows: [saved] } = await db.query('UPDATE payment_plans SET total = $2, prepaid = $3 WHERE id = $1 RETURNING *', [plan.id, total, prepaid])
  await saveParts(db, plan, list)
  await planEvent(db, plan, 'recalc', {
    before: { total: plan.total, prepaid: plan.prepaid, parts: brief(parts) }, after: { total, prepaid, parts: brief(list) }, reason: delta ? 'price' : 'payments' })
  return { plan: saved, parts: await planParts(db, plan.id) }
}

/** Move the parts that are not paid in full by `days`. */
async function shiftParts(db, planId, days) {
  if (!days) return
  await db.query(
    `UPDATE payment_installments SET due_date = due_date + $2::int, base_date = base_date + $2::int WHERE plan_id = $1 AND paid_amount < amount`, [planId, days])
}

/** The person as the CRM knows them. */
async function contactOf(db, tenantId, student) {
  const { rows: [linked] } = await db.query(
    'SELECT id FROM crm_contacts WHERE tenant_id = $1 AND student_id = $2 AND deleted_at IS NULL ORDER BY created_at LIMIT 1', [tenantId, student.id])
  if (linked) return linked.id
  const phone = normalizePhone(student.phone)
  if (phone.length < 9) return null
  const { contact } = await findOrCreateContact(db, tenantId, { name: student.name || '', phone })
  await db.query('UPDATE crm_contacts SET student_id = $2 WHERE id = $1 AND student_id IS NULL', [contact.id, student.id])
  return contact.id
}

/** The student's deal in «Контроль постоплат»: linked, else an open one of the same person left from amo. */
async function findDeal(db, tenantId, pipeline, plan, studentId) {
  const { rows } = await db.query(
    `SELECT l.*, s.kind, s.code AS stage_code FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
      WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL
        AND (l.id = $3 OR l.student_id = $4 OR (l.student_id IS NULL AND s.kind = 'open' AND EXISTS (
          SELECT 1 FROM crm_contacts c WHERE c.id = l.contact_id AND c.student_id = $4)))
      ORDER BY (l.id = $3) DESC NULLS LAST, (l.student_id = $4) DESC NULLS LAST, (s.kind = 'open') DESC, l.created_at DESC FOR UPDATE OF l`,
    [tenantId, pipeline.id, plan.lead_id, studentId])
  // a deal closed by an earlier termination is history; the next plan has its own
  return rows.find(l => l.id === plan.lead_id || l.kind !== 'lost') || null
}

async function createDeal(db, tenantId, pipeline, stage, { student, ownerId }) {
  const contactId = await contactOf(db, tenantId, student)
  const { rows: [parent] } = await db.query(
    `SELECT l.id, l.source, l.origin_source, l.language, l.format, l.course_id, l.branch_id FROM crm_leads l JOIN crm_pipelines p ON p.id = l.pipeline_id
      WHERE l.tenant_id = $1 AND p.code = 'sales' AND l.student_id = $2 AND l.deleted_at IS NULL ORDER BY l.created_at DESC LIMIT 1`, [tenantId, student.id])
  const { rows: [course] } = await db.query(`SELECT id FROM courses WHERE tenant_id = $1 AND data->>'name' = $2 LIMIT 1`, [tenantId, student.course || ''])
  const { rows: [lead] } = await db.query(
    `INSERT INTO crm_leads (tenant_id, title, contact_id, pipeline_id, stage_id, responsible_id, source, origin_source, branch_id, course_id,
                            format, language, student_id, parent_lead_id, stage_by_system)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, true) RETURNING *`,
    [tenantId, student.name || 'Ученик', contactId, pipeline.id, stage.id, ownerId, parent?.source || null, parent?.origin_source || parent?.source || null,
     student.branch || parent?.branch_id || null, course?.id || parent?.course_id || null, parent?.format || null, parent?.language || null, student.id, parent?.id || null])
  await addActivity(db, tenantId, { leadId: lead.id, contactId, type: 'stage_change', meta: { from: null, to: stage.id, system: true } })
  await addActivity(db, tenantId, { leadId: lead.id, contactId, type: 'system', body: 'Контроль доплат: оплачен месяц курса, есть остаток', meta: { system: true } })
  return { ...lead, kind: 'open', stage_code: stage.code }
}

// ─── Tasks of the system ─────────────────────────────────────────────────

/** Set once per occasion (`key`). */
export async function systemTask(db, tenantId, { key, leadId = null, contactId = null, assigneeId, text, dueAt }) {
  const { rowCount } = await db.query(
    `INSERT INTO crm_tasks (tenant_id, lead_id, contact_id, assignee_id, text, due_at, system_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (tenant_id, system_key) WHERE system_key IS NOT NULL DO NOTHING`,
    [tenantId, leadId, contactId, assigneeId, text, dueAt, key])
  return rowCount > 0
}

/** Lessons of a student: { visited, total, last, missedInRow } — or null without marks. */
export async function attendanceOf(db, tenantId, studentId) {
  const { rows } = await db.query(
    `SELECT DISTINCT ON (r->>'date', r->>'groupName') r->>'date' AS date, r->>'status' AS status
       FROM attendance a, jsonb_array_elements(CASE WHEN jsonb_typeof(a.data->'data') = 'array' THEN a.data->'data' ELSE '[]'::jsonb END) r
      WHERE a.tenant_id = $1 AND r->>'studentId' = $2 ORDER BY r->>'date', r->>'groupName'`, [tenantId, String(studentId)])
  if (!rows.length) return null
  const came = (r) => r.status === 'present' || r.status === 'late'
  let missed = 0
  for (const r of [...rows].reverse()) { if (came(r)) break; missed++ }
  return { visited: rows.filter(came).length, total: rows.length, last: rows.filter(came).at(-1)?.date || null, missedInRow: missed }
}

async function syncTasks(db, tenantId, { plan, lead, student, ownerId, now, today, view }) {
  const { state, next, overdueDays, stage, risk } = view
  const wanted = []
  const base = { leadId: lead.id, contactId: lead.contact_id }
  const name = student.name || 'ученик'
  const head = () => headOf(db, tenantId, student.branch)
  // a task set in the evening is for tomorrow morning, not for the past
  const due = at(today, 18) > now ? at(today, 18) : at(addDays(today, 1), 11)
  const id = plan.id
  if (stage === 'due_soon' && view.days === 0) {
    wanted.push({ key: `due:${id}:${next.date}`, owner: true, text: `Сегодня срок оплаты: ${sum(next.rest)}. Напомнить и принять оплату` })
  }
  if (stage === 'overdue') {
    const n = Math.ceil(overdueDays / 2) // days 1, 3, 5, 7
    wanted.push({ key: `call:${id}:${next.date}:${n}`, prefix: `call:${id}:${next.date}:`, owner: true, text: `Позвонить: просрочена оплата ${sum(next.rest)}, срок был ${day(next.date)}` })
  }
  if (stage === 'overdue_long') {
    wanted.push({ key: `long:${id}:${next.date}`, text: `${name}: просрочка больше недели, ${sum(next.rest)}. Решить: перенос срока, закрытие LMS, заморозка или расторжение` })
  }
  if (risk) wanted.push({ key: `risk:${id}:${next.date}`, text: `${name}: риск ухода — просрочена оплата и 3 пропуска подряд` })
  if (stage === 'frozen' && plan.frozen_until && diffDays(today, plan.frozen_until) <= 3) {
    wanted.push({ key: `unfreeze:${id}:${plan.frozen_until}`, owner: true, text: `Заморозка заканчивается ${day(plan.frozen_until)}: договориться о возвращении и оплате` })
  }

  // What the system asked for and is no longer needed is closed by the system.
  // Tasks of a request or a refund are closed by the decision itself.
  const { rows: open } = await db.query(
    `SELECT id, system_key, text FROM crm_tasks WHERE tenant_id = $1 AND lead_id = $2 AND done_at IS NULL AND system_key ~ '^(due|call|long|risk|unfreeze|remind):'`, [tenantId, lead.id])
  const alive = (key) => wanted.some(w => w.key === key || (w.prefix && key.startsWith(w.prefix)))
    || (key === `remind:${id}:${next?.date}` && stage === 'due_soon')
  const stale = open.filter(t => !alive(t.system_key))
  if (stale.length) {
    await db.query(`UPDATE crm_tasks SET done_at = now(), result = $2 WHERE id = ANY($1::uuid[])`,
      [stale.map(t => t.id), state === 'paid' ? 'Оплачено' : 'Больше не нужна: закрыла система'])
  }
  for (const w of wanted) {
    // the previous call is still waiting: another one on top helps nobody
    // (after a part of the sum came in, it asks for what is left)
    const same = open.find(t => t.system_key === w.key || (w.prefix && t.system_key.startsWith(w.prefix)))
    if (same) {
      if (same.text !== w.text) await db.query('UPDATE crm_tasks SET text = $2 WHERE id = $1', [same.id, w.text])
      continue
    }
    await systemTask(db, tenantId, { ...base, key: w.key, text: w.text, dueAt: due, assigneeId: (w.owner && ownerId) || await head() })
  }
}

// ─── The recalculation ───────────────────────────────────────────────────

/** Fields of a student only this module fills (nextPaymentDate and status are older). */
const PLAN_FIELDS = ['paymentState', 'nextPaymentAmount', 'paymentOwnerId']

async function setStudent(db, student, patch) {
  const changed = Object.fromEntries(Object.entries(patch).filter(([k, v]) => (student[k] ?? null) !== (v ?? null)))
  if (!Object.keys(changed).length) return
  // our own write: the trigger on students stays silent (012_payment_plans.sql)
  await db.query(`SELECT set_config('interno.plan_sync', '1', true)`)
  await db.query('UPDATE students SET data = data || $2::jsonb WHERE id = $1', [student.id, JSON.stringify(changed)])
  await db.query(`SELECT set_config('interno.plan_sync', '', true)`)
  Object.assign(student, changed)
}

export async function loadStudentMoney(db, tenantId, studentId) {
  const { rows: [row] } = await db.query('SELECT id, data FROM students WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [studentId, tenantId])
  if (!row) return null
  const { rows: pays } = await db.query(`SELECT ${PLAN_PAYMENT_FIELDS} FROM payments p WHERE p.tenant_id = $1 AND p.student_id = $2 AND p.type = 'income'`, [tenantId, studentId])
  return { student: { ...row.data, id: row.id }, pays: pays.map(p => ({ ...p, amount: Math.round(Number(p.amount) || 0) })) }
}

export const lockStudent = (db, tenantId, studentId) =>
  db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-student:${tenantId}:${studentId}`])

export async function activePlan(db, tenantId, studentId) {
  const { rows: [plan] } = await db.query(`SELECT * FROM payment_plans WHERE tenant_id = $1 AND student_id = $2 AND status = 'active'`, [tenantId, studentId])
  return plan || null
}
export async function lastPlan(db, tenantId, studentId) {
  const { rows: [plan] } = await db.query(
    `SELECT * FROM payment_plans WHERE tenant_id = $1 AND student_id = $2 ORDER BY (status = 'active') DESC, created_at DESC LIMIT 1`, [tenantId, studentId])
  return plan || null
}

/**
 * Bring the student's schedule, status and deal in line with the payments.
 * @returns {Promise<{ plan, parts, view, leadId } | null>} null — off, or nothing to schedule
 */
export async function syncStudentPlan(db, tenantId, studentId, { now = new Date(), rules = null } = {}) {
  const rule = (rules || await loadRules(db, tenantId)).payment_plans
  if (!rule.enabled) return null
  const pipeline = await codedPipeline(db, tenantId, 'postpay')
  if (!pipeline || POSTPAY_STAGES.some(c => !pipeline.stages[c])) return null

  await lockStudent(db, tenantId, studentId)
  const money = await loadStudentMoney(db, tenantId, studentId)
  if (!money) return null
  const { student, pays } = money
  const today = tashkentDay(now)
  const paid = paidTotal(pays)
  const total = isFreeOfCharge(student, paid) ? Math.min(paid, Math.round(Number(student.totalCoursePrice) || 0)) : Math.round(Number(student.totalCoursePrice) || 0)
  const month = monthOf(student, pays)

  let plan = await activePlan(db, tenantId, studentId)
  const archived = student.status === 'archived'
  if (plan) {
    // a booking had one date for everything; with the first month paid comes the real schedule
    const start = startingPlan(student, pays)
    if (start?.source === 'form' && start.paymentId !== plan.payment_id) {
      const earlier = paid - (pays.find(p => p.id === start.paymentId)?.amount || 0)
      if (earlier < month && await planEvent(db, plan, 'created', { before: { parts: brief(await planParts(db, plan.id)) }, after: { parts: brief(start.parts) }, key: `form:${start.paymentId}` })) {
        const { rows: [saved] } = await db.query(
          `UPDATE payment_plans SET total = $2, prepaid = $3, source = 'form', payment_id = $4, promise = NULL, promise_broken = false WHERE id = $1 RETURNING *`,
          [plan.id, start.total, start.prepaid, start.paymentId])
        await saveParts(db, plan, start.parts)
        plan = saved
      }
    }
  } else {
    const old = await lastPlan(db, tenantId, studentId)
    const start = startingPlan(student, pays, { after: old ? old.updated_at.toISOString() : '' })
    if (archived && !(old && start)) return null // left long ago: old debts of the archive are not collected
    if (!start) {
      if (old) return null // terminated: closed for good until a new schedule is agreed
      // the state is shown, but the status stays: these debts are sorted out by hand
      const rest = studentDebt(student, paid)
      await setStudent(db, student, { paymentState: rest > 0 && paid > 0 ? 'no_schedule' : null, nextPaymentAmount: null, paymentOwnerId: null, ...(!rest && student.status === 'debtor' && { status: 'active' }) })
      return null
    }
    const company = newestFirst(pays).find(p => p.isCompanyPayer)
    plan = await insertPlan(db, tenantId, studentId, start, {
      ownerId: await sellerOf(db, tenantId, pays, month),
      payer: company ? { name: company.companyName || '', phone: company.companyPhone || '' } : null,
    })
    if (old) await setStudent(db, student, { paymentState: null, ...(student.status === 'archived' && { status: 'active', lmsAccess: true }) })
  }

  // ─── Parts ───
  let parts
  ({ plan, parts } = await balance(db, plan, await planParts(db, plan.id), { total, paid, today }))

  // ─── Freeze: until the known day, or until the status is changed by hand ───
  const frozenNow = student.status === 'frozen'
  if (frozenNow && !plan.frozen_from) {
    ({ rows: [plan] } = await db.query('UPDATE payment_plans SET frozen_from = $2, frozen_until = NULL, frozen_shift = 0 WHERE id = $1 RETURNING *', [plan.id, today]))
  } else if (plan.frozen_from && (!frozenNow || (plan.frozen_until && plan.frozen_until <= today))) {
    plan = await endFreeze(db, plan, student, { today })
    parts = await planParts(db, plan.id)
  }

  const laid = allocate(parts, plan.prepaid, pays)
  const stored = new Map(parts.map(p => [p.id, p]))
  for (const p of laid) {
    const was = stored.get(p.id)
    if (was.paid === p.paid && (was.paidAt || null) === p.paidAt) continue
    await db.query('UPDATE payment_installments SET paid_amount = $2, paid_at = $3 WHERE id = $1', [p.id, p.paid, p.paidAt])
  }
  const view = planState(laid, today)

  // ─── Promise ───
  const given = plan.promise
  const ended = !given ? null
    : view.state === 'paid' || paid >= given.paid + given.amount ? 'promise_kept'
      : given.date < today ? 'promise_broken' : null
  if (ended) await planEvent(db, plan, ended, { before: given, key: `${ended}:${given.id}` })
  const promise = ended ? null : given
  // the mark stays until the overdue part is paid or moved
  const broken = view.state === 'overdue' && (ended === 'promise_broken' || (plan.promise_broken && ended !== 'promise_kept'))

  // ─── Risk of leaving ───
  const attendance = view.state === 'overdue' && student.status !== 'frozen' ? await attendanceOf(db, tenantId, studentId) : null
  const risk = !!attendance && attendance.missedInRow >= 3

  const frozen = student.status === 'frozen'
  const stage = view.state === 'paid' ? 'won' : frozen ? 'frozen' : promise ? 'promised'
    : view.state === 'overdue' && view.overdueDays > LONG_OVERDUE_DAYS ? 'overdue_long' : view.state

  // ─── The deal: from the first full month on ───
  let ownerId = plan.owner_id
  let lead = await findDeal(db, tenantId, pipeline, plan, studentId)
  if (!lead && view.rest > 0 && paid >= month && !archived) lead = await createDeal(db, tenantId, pipeline, pipeline.stages[stage], { student, ownerId })
  if (lead) {
    if (lead.responsible_id) ownerId = lead.responsible_id // handed over in the deal
    await placeDeal(db, tenantId, pipeline, lead, pipeline.stages[stage], {
      ownerId, studentId, amount: stage === 'won' ? plan.total - plan.prepaid : view.rest, closedAt: stage === 'won' ? at(newestFirst(pays.filter(isPaidPayment))[0]?.date || today, 12) : null,
      event: ended && { type: ended, promise: given },
      state: {
        kind: 'postpay', state: view.state, total: plan.total, paid, rest: view.rest, overdueDays: view.overdueDays, broken, risk,
        next: view.next && { date: view.next.date, amount: view.next.rest }, promise: promise && { date: promise.date, amount: promise.amount },
        frozenUntil: frozen ? plan.frozen_until : null,
      },
    })
    if (!archived) await syncTasks(db, tenantId, { plan, lead, student, ownerId, now, today, view: { ...view, stage, risk } })
  }
  const kept = { state: view.state, promise, promise_broken: broken, owner_id: ownerId, lead_id: lead?.id || null }
  await db.query(
    `UPDATE payment_plans SET state = $2, promise = $3, promise_broken = $4, owner_id = $5, lead_id = $6
      WHERE id = $1 AND (state, promise, promise_broken, owner_id, lead_id) IS DISTINCT FROM ($2::text, $3::jsonb, $4::boolean, $5::text, $6::uuid)`,
    [plan.id, kept.state, promise && JSON.stringify(promise), broken, ownerId, kept.lead_id])
  plan = { ...plan, ...kept }

  // ─── The student: other screens live on these fields ───
  const { rows: [settings] } = await db.query('SELECT data FROM automation_settings WHERE id = $1', [tenantId])
  const grace = Number(settings?.data?.debtorGraceDays) || 0
  const patch = { nextPaymentDate: view.next?.date || null, nextPaymentAmount: view.next?.rest ?? null, paymentState: view.state, paymentOwnerId: ownerId }
  if (student.status === 'active' || student.status === 'debtor' || !student.status) {
    const debtor = view.state === 'overdue' && view.overdueDays > grace && settings?.data?.autoDebtor !== false
    patch.status = debtor ? 'debtor' : 'active'
    // lessons closed for the debt open again, unless the access itself ran out
    if (!debtor && student.status === 'debtor' && !(student.lmsExpiresAt && new Date(student.lmsExpiresAt) < now)) patch.lmsAccess = true
  }
  await setStudent(db, student, patch)
  return { plan, parts: laid, view: { ...view, stage, risk, broken, attendance }, leadId: lead?.id || null, student, pays, paid }
}

/** Put the deal where it belongs and write down why. */
async function placeDeal(db, tenantId, pipeline, lead, stage, { ownerId, studentId, amount, closedAt, state, event }) {
  const moved = stage.id !== lead.stage_id
  await db.query(
    `UPDATE crm_leads SET stage_id = $2, stage_changed_at = CASE WHEN $3 THEN now() ELSE stage_changed_at END, closed_at = $4,
       responsible_id = $5, student_id = $6, amount = $7, sale_state = $8, stage_by_system = true,
       loss_reason = CASE WHEN $3 THEN NULL ELSE loss_reason END, loss_reason_id = CASE WHEN $3 THEN NULL ELSE loss_reason_id END
     WHERE id = $1 AND (stage_id, closed_at, responsible_id, student_id, amount, sale_state, stage_by_system)
       IS DISTINCT FROM ($2::uuid, $4::timestamptz, $5::text, $6::text, $7::numeric, $8::jsonb, true)`,
    [lead.id, stage.id, moved, closedAt, ownerId, studentId, amount, JSON.stringify(state)])
  const base = { leadId: lead.id, contactId: lead.contact_id }
  if (event) {
    await addActivity(db, tenantId, { ...base, type: 'system', meta: { system: true, plan: event.type },
      body: event.type === 'promise_kept' ? 'Обещание выполнено: оплата получена' : `Обещание нарушено: до ${day(event.promise.date)} не оплачено ${sum(event.promise.amount)}` })
  }
  if (moved) await addActivity(db, tenantId, { ...base, type: 'stage_change', meta: { from: lead.stage_id, to: stage.id, system: true } })
}

/** The student is back: unpaid parts end up moved by exactly the days frozen. */
async function endFreeze(db, plan, student, { today, authorId = null }) {
  const until = plan.frozen_until && plan.frozen_until < today ? plan.frozen_until : today
  const days = Math.max(0, diffDays(plan.frozen_from, until))
  await shiftParts(db, plan.id, days - plan.frozen_shift)
  await planEvent(db, plan, 'unfreeze', { before: { from: plan.frozen_from, until: plan.frozen_until }, after: { days }, authorId })
  if (student.status === 'frozen') {
    const back = student.lmsAccessBeforeFreeze
    await setStudent(db, student, { status: 'active', lmsAccessBeforeFreeze: null, ...(back !== undefined && back !== null && { lmsAccess: back }) })
  }
  const { rows: [saved] } = await db.query('UPDATE payment_plans SET frozen_from = NULL, frozen_until = NULL, frozen_shift = 0 WHERE id = $1 RETURNING *', [plan.id])
  return saved
}

// ─── What people do with a schedule ──────────────────────────────────────

const log = (db, plan, authorId, body, meta = {}) =>
  plan.lead_id ? addActivity(db, plan.tenant_id, { leadId: plan.lead_id, type: 'system', authorId, body, meta: { plan: true, ...meta } }) : null

async function openPlan(db, tenantId, studentId, now) {
  const synced = await syncStudentPlan(db, tenantId, studentId, { now })
  if (!synced) throw notFound('У ученика нет графика доплат')
  return synced
}
const nextPart = (synced) => synced.view.next || (() => { throw badRequest('Всё оплачено: переносить и обещать нечего') })()

/** A schedule agreed outside the payment form («Без графика», or a head's change of the parts). */
export async function savePlan(db, tenantId, studentId, { parts, reason = null, authorId, replace = false, now = new Date() }) {
  await lockStudent(db, tenantId, studentId)
  const money = await loadStudentMoney(db, tenantId, studentId)
  if (!money) throw notFound('Ученик не найден')
  const paid = paidTotal(money.pays)
  const rest = studentDebt({ ...money.student, paymentState: null }, paid)
  if (!rest) throw badRequest('Остатка нет: график не нужен')
  const problem = partsProblem(parts, rest)
  if (problem === 'sum') throw badRequest(`Сумма частей должна равняться остатку: ${sum(rest)}`)
  if (problem) throw badRequest('Проверьте даты и суммы частей')
  const list = parts.map(p => ({ date: p.date, amount: Number(p.amount) }))
  const total = Math.round(Number(money.student.totalCoursePrice))
  let plan = await activePlan(db, tenantId, studentId)
  if (plan && !replace) throw badRequest('График уже есть: срок меняется переносом')
  if (plan) {
    await planEvent(db, plan, 'recalc', { before: { parts: brief(await planParts(db, plan.id)) }, after: { total, prepaid: paid, parts: brief(list) }, authorId, reason: reason || 'manual' });
    ({ rows: [plan] } = await db.query('UPDATE payment_plans SET total = $2, prepaid = $3, promise = NULL WHERE id = $1 RETURNING *', [plan.id, total, paid]))
    await saveParts(db, plan, list)
    await log(db, plan, authorId, `График доплат изменён${reason ? `: ${reason}` : ''}`)
  } else {
    const company = newestFirst(money.pays).find(p => p.isCompanyPayer)
    plan = await insertPlan(db, tenantId, studentId, { source: 'manual', total, prepaid: paid, parts: list }, {
      ownerId: await sellerOf(db, tenantId, money.pays, monthOf(money.student, money.pays)) || authorId, authorId,
      payer: company ? { name: company.companyName || '', phone: company.companyPhone || '' } : null,
    })
  }
  return syncStudentPlan(db, tenantId, studentId, { now })
}

export async function promisePayment(db, tenantId, studentId, { date, amount, note = '', authorId, now = new Date() }) {
  const synced = await openPlan(db, tenantId, studentId, now)
  const today = tashkentDay(now)
  nextPart(synced)
  if (!isDate(date) || date < today) throw badRequest('Дата обещания не может быть в прошлом')
  if (diffDays(today, date) > PROMISE_DAYS) throw badRequest(`Обещание — не дальше ${PROMISE_DAYS} дней. Если нужно больше, перенесите срок`)
  const value = Math.round(Number(amount))
  if (!(value > 0)) throw badRequest('Укажите сумму обещания')
  if (value > synced.view.rest) throw badRequest('Сумма обещания больше остатка')
  const promise = { id: randomUUID(), date, amount: value, paid: synced.paid, by: authorId, at: now.toISOString() }
  await db.query('UPDATE payment_plans SET promise = $2, promise_broken = false WHERE id = $1', [synced.plan.id, JSON.stringify(promise)])
  await planEvent(db, synced.plan, 'promise', { after: promise, authorId, reason: note.trim() || null })
  await log(db, synced.plan, authorId, `Обещал оплатить ${sum(value)} до ${day(date)}${note.trim() ? `: ${note.trim()}` : ''}`)
  return syncStudentPlan(db, tenantId, studentId, { now })
}

async function movePart(db, synced, part, date, { authorId, reason, free }) {
  await db.query(
    `UPDATE payment_installments SET due_date = $2, base_date = CASE WHEN $3 THEN $2 ELSE base_date END, postponed = CASE WHEN $3 THEN 0 ELSE postponed + 1 END WHERE id = $1`,
    [part.id, date, free])
  await db.query('UPDATE payment_plans SET promise = NULL WHERE id = $1', [synced.plan.id])
  await planEvent(db, synced.plan, 'postpone', { before: { date: part.date, amount: part.rest }, after: { date }, authorId, reason })
  await log(db, synced.plan, authorId, `Срок оплаты перенесён с ${day(part.date)} на ${day(date)}: ${reason}`)
}

/**
 * Move a part to a later day. A manager does it alone twice and within 14 days
 * of the agreed date; anything further becomes a request to the head.
 */
export async function postponePart(db, tenantId, studentId, { date, partId = null, reason, authorId, head = false, now = new Date() }) {
  const synced = await openPlan(db, tenantId, studentId, now)
  const part = partId ? synced.parts.find(p => p.id === partId && p.rest > 0) : nextPart(synced)
  if (!part) throw badRequest('Эта часть уже оплачена')
  if (!reason?.trim()) throw badRequest('Укажите причину переноса')
  if (!isDate(date) || date < tashkentDay(now) || date <= part.date) throw badRequest('Новый срок должен быть позже старого и не в прошлом')
  if (!head && (part.postponed >= SELF_POSTPONES || diffDays(part.base, date) > SELF_POSTPONE_DAYS)) {
    return requestChange(db, tenantId, studentId, { type: 'postpone', payload: { partId: part.id, from: part.date, date, amount: part.rest }, reason, authorId, synced, now })
  }
  await movePart(db, synced, part, date, { authorId, reason: reason.trim(), free: head })
  return syncStudentPlan(db, tenantId, studentId, { now })
}

const ASKS = {
  postpone: (p) => `перенести срок с ${day(p.from)} на ${day(p.date)}`,
  freeze: (p) => `заморозить на ${p.days} дн.`,
  terminate: () => 'расторгнуть договор',
}

/** Ask the head; the answer is decideRequest(). `decided`: a head does it, nobody is asked. */
export async function requestChange(db, tenantId, studentId, { type, payload, reason, authorId, synced = null, decided = false, now = new Date() }) {
  synced ||= await openPlan(db, tenantId, studentId, now)
  if (!reason?.trim()) throw badRequest('Укажите причину')
  if (type === 'freeze') {
    if (!Number.isInteger(payload.days) || payload.days < 1 || payload.days > 180) throw badRequest('Заморозка — от 1 до 180 дней')
    if (synced.student.status === 'frozen') throw badRequest('Ученик уже заморожен')
    nextPart(synced)
  }
  if (type === 'terminate' && payload.lastLesson && !isDate(payload.lastLesson)) throw badRequest('Проверьте дату последнего занятия')
  const { rows: [r] } = await db.query(
    `INSERT INTO payment_plan_requests (tenant_id, plan_id, type, payload, reason, created_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (plan_id, type) WHERE status = 'pending' DO NOTHING RETURNING *`, [tenantId, synced.plan.id, type, JSON.stringify(payload), reason.trim(), authorId])
  if (!r) throw badRequest('Такой запрос уже ждёт решения')
  if (decided) return { ...synced, request: r }
  const { plan, student } = synced
  await systemTask(db, tenantId, {
    key: `request:${r.id}`, leadId: plan.lead_id, assigneeId: await headOf(db, tenantId, student.branch), dueAt: new Date(now.getTime() + 4 * 3600_000),
    text: `Запрос на согласование: ${ASKS[type](payload)} — ${student.name || 'ученик'}. Причина: ${reason.trim()}`,
  })
  await log(db, plan, authorId, `Запрос руководителю: ${ASKS[type](payload)} — ${reason.trim()}`)
  return { ...synced, request: r }
}

export async function freezeStudent(db, synced, { days, reason, authorId, now }) {
  const { plan, student } = synced
  const today = tashkentDay(now)
  const until = addDays(today, days)
  await setStudent(db, student, { status: 'frozen', lmsAccessBeforeFreeze: student.lmsAccess ?? null, lmsAccess: false })
  await shiftParts(db, plan.id, days)
  await db.query('UPDATE payment_plans SET frozen_from = $2, frozen_until = $3, frozen_shift = $4, promise = NULL, promise_broken = false WHERE id = $1', [plan.id, today, until, days])
  await planEvent(db, plan, 'freeze', { after: { from: today, until, days }, authorId, reason })
  await log(db, plan, authorId, `Заморозка до ${day(until)}, сроки сдвинуты на ${days} дн. Причина: ${reason}`)
}

/** Back before the agreed day (or from a freeze without one). */
export async function unfreezeStudent(db, tenantId, studentId, { authorId, now = new Date() }) {
  const synced = await openPlan(db, tenantId, studentId, now)
  if (!synced.plan.frozen_from) throw badRequest('Ученик не заморожен')
  await endFreeze(db, synced.plan, synced.student, { today: tashkentDay(now), authorId })
  await log(db, synced.plan, authorId, 'Ученик вернулся из заморозки')
  return syncStudentPlan(db, tenantId, studentId, { now })
}

/** End of the contract: no debt, no lessons; the sale stays in its month. */
export async function terminatePlan(db, tenantId, synced, { reason, lastLesson = null, refund = 0, authorId, now }) {
  const { plan, student, paid } = synced
  const value = Math.round(Number(refund) || 0)
  if (value < 0 || value > paid) throw badRequest('Сумма возврата не может быть больше оплаченного')
  const today = tashkentDay(now)
  const cancelled = { on: today, reason, lastLesson, refund: value, refundPaymentId: null, by: authorId, debt: synced.view.rest }
  await db.query(`UPDATE payment_plans SET status = 'cancelled', state = 'cancelled', promise = NULL, frozen_from = NULL, frozen_until = NULL, cancelled = $2 WHERE id = $1`, [plan.id, JSON.stringify(cancelled)])
  await db.query(`UPDATE payment_plan_requests SET status = 'rejected', decided_by = $2, decided_at = now(), decision = 'Договор расторгнут' WHERE plan_id = $1 AND status = 'pending'`, [plan.id, authorId])
  await planEvent(db, plan, 'cancel', { after: cancelled, authorId, reason })
  await setStudent(db, student, { status: 'archived', lmsAccess: false, paymentState: 'cancelled', nextPaymentDate: null, nextPaymentAmount: null })
  if (plan.lead_id) {
    const pipeline = await codedPipeline(db, tenantId, 'postpay')
    const { rows: [lead] } = await db.query('SELECT * FROM crm_leads WHERE id = $1 FOR UPDATE', [plan.lead_id])
    await db.query(
      `UPDATE crm_leads SET stage_id = $2, stage_changed_at = now(), closed_at = now(), loss_reason = $3, amount = 0, stage_by_system = true,
         sale_state = coalesce(sale_state, '{}'::jsonb) || jsonb_build_object('kind', 'postpay', 'state', 'cancelled', 'rest', 0, 'next', NULL, 'promise', NULL) WHERE id = $1`,
      [lead.id, pipeline.stages.lost.id, reason])
    await addActivity(db, tenantId, { leadId: lead.id, contactId: lead.contact_id, type: 'stage_change', authorId, meta: { from: lead.stage_id, to: pipeline.stages.lost.id, system: true } })
    await log(db, plan, authorId, `Договор расторгнут: ${reason}. ${value ? `К возврату ${sum(value)}` : 'Без возврата'}`)
    await db.query(`UPDATE crm_tasks SET done_at = now(), result = 'Договор расторгнут' WHERE lead_id = $1 AND done_at IS NULL AND system_key IS NOT NULL`, [lead.id])
  }
  if (value) {
    const { rows: [cashier] } = await db.query(
      `SELECT e.id FROM employees e WHERE e.tenant_id = $1 AND ${EMPLOYEE_ACTIVE} AND e.data->>'role' IN ('financier', 'accountant', 'owner', 'admin')
        ORDER BY array_position(ARRAY['financier', 'accountant', 'owner', 'admin'], e.data->>'role'), e.id LIMIT 1`, [tenantId])
    await systemTask(db, tenantId, {
      key: `refund:${plan.id}`, leadId: plan.lead_id, assigneeId: cashier?.id || authorId, dueAt: at(addDays(today, 1), 18),
      text: `Провести возврат ${sum(value)}: ${student.name || 'ученик'} (CRM → «Доплаты» → «Запросы»)`,
    })
  }
}

/** The head's answer. `patch`: refund for a termination, date or days may be corrected. */
export async function decideRequest(db, tenantId, requestId, { approve, comment = '', refund = 0, date = null, days = null, authorId, now = new Date() }) {
  const { rows: [r] } = await db.query(
    `SELECT r.*, p.student_id FROM payment_plan_requests r JOIN payment_plans p ON p.id = r.plan_id WHERE r.id = $1 AND r.tenant_id = $2 FOR UPDATE OF r`, [requestId, tenantId])
  if (!r) throw notFound('Запрос не найден')
  if (r.status !== 'pending') throw badRequest('По этому запросу уже есть решение')
  const synced = await openPlan(db, tenantId, r.student_id, now)
  await db.query(`UPDATE payment_plan_requests SET status = $2, decided_by = $3, decided_at = now(), decision = $4 WHERE id = $1`,
    [r.id, approve ? 'approved' : 'rejected', authorId, comment.trim() || null])
  await db.query(`UPDATE crm_tasks SET done_at = now(), result = $3 WHERE tenant_id = $1 AND system_key = $2 AND done_at IS NULL`,
    [tenantId, `request:${r.id}`, approve ? 'Согласовано' : 'Отказано'])
  if (!approve) {
    await log(db, synced.plan, authorId, `Отказ: ${ASKS[r.type](r.payload)}${comment.trim() ? `. ${comment.trim()}` : ''}`)
    return { request: r, synced }
  }
  if (r.type === 'postpone') {
    const part = synced.parts.find(p => p.id === r.payload.partId && p.rest > 0)
    if (!part) throw badRequest('Эта часть уже оплачена')
    const to = date || r.payload.date
    if (!isDate(to) || to <= part.date || to < tashkentDay(now)) throw badRequest('Новый срок должен быть позже старого и не в прошлом')
    await movePart(db, synced, part, to, { authorId, reason: r.reason, free: true })
  } else if (r.type === 'freeze') {
    const n = days ?? r.payload.days
    if (!Number.isInteger(n) || n < 1 || n > 180) throw badRequest('Заморозка — от 1 до 180 дней')
    if (synced.student.status === 'frozen') throw badRequest('Ученик уже заморожен')
    await freezeStudent(db, synced, { days: n, reason: r.reason, authorId, now })
  } else {
    await terminatePlan(db, tenantId, synced, { reason: r.reason, lastLesson: r.payload.lastLesson || null, refund, authorId, now })
    return { request: r, synced: null }
  }
  return { request: r, synced: await syncStudentPlan(db, tenantId, r.student_id, { now }) }
}

/** The money given back: an expense of the student; their payments stay as they were. */
export async function recordRefund(db, tenantId, studentId, { method, date, user, now = new Date() }) {
  const plan = await lastPlan(db, tenantId, studentId)
  if (plan?.status !== 'cancelled' || !(plan.cancelled?.refund > 0)) throw badRequest('Возврат этому ученику не согласован')
  await db.query('SELECT 1 FROM payment_plans WHERE id = $1 FOR UPDATE', [plan.id])
  const { rows: [{ cancelled }] } = await db.query('SELECT cancelled FROM payment_plans WHERE id = $1', [plan.id])
  if (cancelled.refundPaymentId) throw badRequest('Возврат уже проведён')
  const { rows: [st] } = await db.query('SELECT data FROM students WHERE id = $1', [studentId])
  const id = randomUUID().replaceAll('-', '').slice(0, 20)
  const doc = {
    type: 'expense', category: 'refund', student: `Возврат: ${st.data.name || 'ученик'}`, studentId, planId: plan.id, branch: st.data.branch || '', course: st.data.course || '',
    amount: cancelled.refund, method: method || 'Наличные', date: isDate(date) ? date : tashkentDay(now), comment: `Возврат по расторжению договора: ${cancelled.reason}`,
    managerId: null, createdBy: user.id || user.employeeId, createdByName: user.name || '', createdAt: now.toISOString(), tenantId,
  }
  await db.query('INSERT INTO payments (id, tenant_id, data) VALUES ($1, $2, $3)', [id, tenantId, JSON.stringify(doc)])
  await db.query(`UPDATE payment_plans SET cancelled = cancelled || $2::jsonb WHERE id = $1`, [plan.id, JSON.stringify({ refundPaymentId: id, refundOn: doc.date })])
  await planEvent(db, plan, 'refund', { after: { amount: cancelled.refund, paymentId: id }, authorId: user.employeeId })
  await log(db, plan, user.employeeId, `Возврат проведён: ${sum(cancelled.refund)}`)
  await db.query(`UPDATE crm_tasks SET done_at = now(), result = 'Возврат проведён' WHERE tenant_id = $1 AND system_key = $2 AND done_at IS NULL`, [tenantId, `refund:${plan.id}`])
  return { id, ...doc }
}

/**
 * Off again: the deals are moved by hand, the fields only this module fills
 * must not mislead the other screens. Schedules stay and continue once it is
 * back on; a terminated contract stays terminated.
 */
export async function releasePostpay(db, tenantId) {
  await db.query(`UPDATE crm_leads SET stage_by_system = false, sale_state = NULL WHERE tenant_id = $1 AND sale_state->>'kind' = 'postpay'`, [tenantId])
  await db.query(
    `UPDATE students SET data = data - $2::text[] WHERE tenant_id = $1 AND data ?| $2::text[] AND data->>'paymentState' IS DISTINCT FROM 'cancelled'`, [tenantId, PLAN_FIELDS])
}
