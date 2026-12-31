// «Доплаты»: schedules of payments (crm/plans.js holds the rules).
//
//   GET  /api/payment-plans/status                 { enabled, crm } (any employee: the payment form, the menu)
//   GET  /api/crm/payments/students/:id            schedule, state, history, link for the nearest part
//   PUT  /api/crm/payments/students/:id/plan       { parts, reason }  set (a head may replace)
//   POST …/promise   { date, amount, note }
//   POST …/postpone  { date, partId, reason }      over a manager's limits → a request
//   POST …/freeze    { days, reason }              a manager asks, a head does it at once
//   POST …/unfreeze
//   POST …/terminate { reason, lastLesson, comment, refund }
//   POST …/refund    { method, date }              cashier: the expense of an agreed refund
//   GET  /api/crm/payments/requests, POST …/requests/:id  { approve, comment, refund, date, days }
//   GET  /api/crm/payments/report?month=&branchId= , GET …/no-schedule
//   GET  /api/crm/payments/transfer                trial run, writes nothing (owner)

import { tx } from '../../db.js'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { audit } from '../../lib/audit.js'
import { CRM_MANAGER_ROLES, CRM_ROLES, FINANCE_ROLES } from '../../crm/access.js'
import { isUuid } from '../../crm/leadQuery.js'
import { loadRules } from '../../crm/rules.js'
import {
  attendanceOf, decideRequest, lastPlan, planParts, postponePart, promisePayment, recordRefund, requestChange, savePlan, tashkentDay, unfreezeStudent, PLAN_PAYMENT_FIELDS,
} from '../../crm/plans.js'
import { monthReport, transferReport, withoutSchedule } from '../../crm/plansReport.js'
import { isContractSigned } from '../../../shared/countedSales.js'
import { SELF_POSTPONES, allocate, isFreeOfCharge, paidTotal, paymeUrl, planState, studentDebt } from '../../../shared/paymentPlan.js'
import { resolvePayme } from '../../vercel/_lib/tenantConfig.js'
import { crmGuards } from './guard.js'

const CASHIERS = new Set(['owner', 'admin', 'financier', 'accountant'])
const date = { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }
const reason = { type: 'string', minLength: 1, maxLength: 500 }
const body = (required, properties) => ({ schema: { body: { type: 'object', required, properties } } })

export default async function crmPaymentRoutes(app, { pool }) {
  const { crm, write, owner } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId
  const me = (req) => req.user.employeeId
  const isHead = (req) => CRM_MANAGER_ROLES.has(req.user.role)

  const on = async (req) => { if (!req.crm.rules.payment_plans.enabled) throw badRequest('Графики доплат выключены') }
  const money = async (req) => { if (req.crm.scope.hideMoney) throw forbidden('Суммы видит менеджер или руководитель') }
  const act = { preHandler: [...write.preHandler, on, money] }

  async function student(db, req) {
    const params = [String(req.params.id), T(req)]
    const seen = req.crm.scope.payer(params)
    const { rows: [s] } = await db.query(`SELECT s.id, s.data FROM students s WHERE s.id = $1 AND s.tenant_id = $2 AND ${seen}`, params)
    if (!s) throw notFound('Ученик не найден')
    return { ...s.data, id: s.id }
  }

  app.get('/api/payment-plans/status', { preHandler: app.authenticate }, async (req) => {
    if (req.user.role === 'student') throw forbidden()
    const rules = await loadRules(pool, T(req))
    // crm — the accounts department comes into the CRM only while access by role is on
    return { enabled: rules.payment_plans.enabled, crm: CRM_ROLES.has(req.user.role) || (rules.access.enabled && FINANCE_ROLES.has(req.user.role)) }
  })

  const mapRequest = (r) => ({
    id: r.id, type: r.type, status: r.status, payload: r.payload, reason: r.reason, createdBy: r.created_by, createdAt: r.created_at,
    decidedBy: r.decided_by, decidedAt: r.decided_at, decision: r.decision,
  })

  /** Everything the block of the deal card shows. */
  async function card(req) {
    const tenantId = T(req)
    const s = await student(pool, req)
    const plan = await lastPlan(pool, tenantId, s.id)
    const [{ rows: pays }, attendance] = await Promise.all([
      pool.query(`SELECT ${PLAN_PAYMENT_FIELDS} FROM payments p WHERE p.tenant_id = $1 AND p.student_id = $2 AND p.type = 'income'`, [tenantId, s.id]),
      attendanceOf(pool, tenantId, s.id),
    ])
    const paid = paidTotal(pays)
    const total = Math.round(Number(s.totalCoursePrice) || 0)
    const today = tashkentDay()
    const head = {
      student: { id: s.id, name: s.name || '', course: s.course || '', tariff: s.tariff || s.package || '', group: s.group || '', branch: s.branch || '', status: s.status || '', lmsAccess: s.lmsAccess === true },
      total, paid, rest: studentDebt(s, paid), free: isFreeOfCharge(s, paid), attendance,
      contractSigned: pays.some(isContractSigned),
    }
    if (!plan) return { ...head, state: head.rest > 0 ? 'no_schedule' : 'paid', plan: null, parts: [], events: [], requests: [] }
    const [parts, { rows: events }, { rows: requests }, payme] = await Promise.all([
      planParts(pool, plan.id),
      pool.query(`SELECT id, type, before, after, author_id, reason, created_at FROM payment_plan_events WHERE plan_id = $1 AND type <> 'reminder' ORDER BY created_at DESC LIMIT 100`, [plan.id]),
      pool.query('SELECT * FROM payment_plan_requests WHERE plan_id = $1 ORDER BY created_at DESC LIMIT 20', [plan.id]),
      resolvePayme({ query: { tenantId } }),
    ])
    const methods = new Map(pays.map(p => [p.id, p.method]))
    const laid = allocate(parts, plan.prepaid, pays)
    const view = planState(laid, today)
    const state = plan.status === 'cancelled' ? 'cancelled' : view.state
    const next = state === 'cancelled' ? null : view.next
    const out = {
      ...head, state, overdueDays: state === 'cancelled' ? 0 : view.overdueDays, days: next ? view.days : null,
      plan: {
        id: plan.id, leadId: plan.lead_id, ownerId: plan.owner_id, prepaid: plan.prepaid, payer: plan.payer, promise: plan.promise, promiseBroken: plan.promise_broken,
        frozenFrom: plan.frozen_from, frozenUntil: plan.frozen_until, cancelled: plan.cancelled,
      },
      next: next && { id: next.id, date: next.date, amount: next.rest, selfMovesLeft: Math.max(0, SELF_POSTPONES - next.postponed), agreed: next.base },
      parts: laid.map(p => ({ id: p.id, date: p.date, amount: p.amount, paid: p.paid, rest: p.rest, paidAt: p.paidAt, methods: [...new Set(p.by.map(b => methods.get(b.paymentId)).filter(Boolean))] })),
      paymeLink: next && payme.enabled && payme.merchantId
        ? paymeUrl({ merchantId: payme.merchantId, studentId: s.id, tenantId, amount: next.rest }, v => Buffer.from(v).toString('base64')) : null,
      events: events.map(e => ({ id: e.id, type: e.type, before: e.before, after: e.after, authorId: e.author_id, reason: e.reason, createdAt: e.created_at })),
      requests: requests.map(mapRequest),
    }
    if (!req.crm.scope.hideMoney) return out
    return {
      ...out, total: null, paid: null, rest: null, paymeLink: null, events: [], requests: [],
      share: total > 0 ? Math.min(100, Math.round(paid / total * 100)) : null,
      plan: { ...out.plan, prepaid: null, cancelled: null, promise: out.plan.promise && { date: out.plan.promise.date } },
      next: out.next && { ...out.next, amount: null },
      parts: out.parts.map(p => ({ ...p, amount: null, paid: null, rest: null, done: !p.rest })),
    }
  }

  app.get('/api/crm/payments/students/:id', { preHandler: [...crm.preHandler, on] }, card)

  /** An action on a student in one transaction, then the fresh card. */
  const action = (path, schema, run, guard = act) => app.post(`/api/crm/payments/students/:id/${path}`, { ...guard, ...schema }, async (req) => {
    const request = await tx(pool, async (db) => {
      await student(db, req)
      return run(db, req, String(req.params.id), req.body || {})
    })
    const sent = request?.request?.status === 'pending' && !request.decided
    return { ...(await card(req)), ...(sent && { requested: request.request.type }) }
  })
  const log = (db, req, studentId, description, after) =>
    audit(db, T(req), req.user, { action: 'update', collection: 'payment_plans', documentId: studentId, after, description })

  app.put('/api/crm/payments/students/:id/plan', {
    ...act, ...body(['parts'], {
      parts: { type: 'array', minItems: 1, maxItems: 24, items: { type: 'object', required: ['date', 'amount'], properties: { date, amount: { type: 'integer', minimum: 1 } } } },
      reason: { type: 'string', maxLength: 500 },
    }),
  }, async (req) => {
    await tx(pool, async (db) => {
      await student(db, req)
      await savePlan(db, T(req), String(req.params.id), { parts: req.body.parts, reason: req.body.reason?.trim() || null, authorId: me(req), replace: isHead(req) })
      await log(db, req, req.params.id, 'CRM: сохранён график доплат', { parts: req.body.parts })
    })
    return card(req)
  })

  action('promise', body(['date', 'amount'], { date, amount: { type: 'integer', minimum: 1 }, note: { type: 'string', maxLength: 500 } }),
    (db, req, id, b) => promisePayment(db, T(req), id, { ...b, authorId: me(req) }))

  action('postpone', body(['date', 'reason'], { date, reason, partId: { type: 'string' } }),
    (db, req, id, b) => postponePart(db, T(req), id, { ...b, authorId: me(req), head: isHead(req) }))

  /** A head does not ask anybody: the request is decided in the same breath. */
  async function ask(db, req, id, type, payload, why, decision = {}) {
    const asked = await requestChange(db, T(req), id, { type, payload, reason: why, authorId: me(req), decided: isHead(req) })
    if (!isHead(req)) return asked
    await decideRequest(db, T(req), asked.request.id, { approve: true, authorId: me(req), ...decision })
    await log(db, req, id, type === 'freeze' ? `CRM: заморозка на ${payload.days} дн.` : 'CRM: договор расторгнут', { ...payload, ...decision })
    return { ...asked, decided: true }
  }
  action('freeze', body(['days', 'reason'], { days: { type: 'integer', minimum: 1, maximum: 180 }, reason }),
    (db, req, id, b) => ask(db, req, id, 'freeze', { days: b.days }, b.reason))
  action('terminate', body(['reason'], { reason, lastLesson: date, comment: { type: 'string', maxLength: 1000 }, refund: { type: 'integer', minimum: 0 } }),
    (db, req, id, b) => ask(db, req, id, 'terminate', { lastLesson: b.lastLesson || null, comment: b.comment?.trim() || '' }, b.reason, { refund: b.refund || 0 }))
  action('unfreeze', {}, (db, req, id) => {
    if (!isHead(req)) throw forbidden('Вернуть из заморозки может руководитель')
    return unfreezeStudent(db, T(req), id, { authorId: me(req) })
  })

  const cashier = { preHandler: [...crm.preHandler, on, async (req) => { if (!CASHIERS.has(req.user.role)) throw forbidden('Возврат проводит финансист') }] }
  action('refund', body([], { method: { type: 'string', maxLength: 60 }, date }), async (db, req, id, b) => {
    const doc = await recordRefund(db, T(req), id, { ...b, user: req.user })
    await audit(db, T(req), req.user, { action: 'create', collection: 'payments', documentId: doc.id, after: doc, description: `Возврат по расторжению: ${doc.amount} сум` })
  }, cashier)

  // ─── Requests to the head ──────────────────────────────────────────────

  const requestsSql = (where) => `
    SELECT r.*, p.student_id, p.lead_id, p.owner_id, p.cancelled, s.data->>'name' AS name, s.data->>'course' AS course, s.data->>'branch' AS branch, s.data->>'paymentState' AS state,
           (SELECT coalesce(sum(i.amount - i.paid_amount), 0) FROM payment_installments i WHERE i.plan_id = p.id) AS rest,
           (SELECT coalesce(sum(x.amount), 0) FROM payments x WHERE x.student_id = p.student_id AND x.type = 'income' AND coalesce(x.data->>'cancelled', 'false') <> 'true') AS paid
      FROM payment_plan_requests r JOIN payment_plans p ON p.id = r.plan_id JOIN students s ON s.id = p.student_id WHERE ${where}`
  const fullRequest = (r) => ({
    ...mapRequest(r), studentId: r.student_id, leadId: r.lead_id, ownerId: r.owner_id, name: r.name || '', course: r.course || '', branch: r.branch || '', state: r.state, rest: r.rest, paid: r.paid,
  })

  app.get('/api/crm/payments/requests', { preHandler: [...crm.preHandler, on, money] }, async (req) => {
    const params = [T(req)]
    const seen = req.crm.scope.payer(params, { owner: 'p.owner_id' })
    const [{ rows: pending }, { rows: refunds }] = await Promise.all([
      pool.query(`${requestsSql(`r.tenant_id = $1 AND r.status = 'pending' AND ${seen}`)} ORDER BY r.created_at LIMIT 200`, params),
      pool.query(
        `SELECT p.student_id, p.lead_id, p.cancelled, s.data->>'name' AS name, s.data->>'course' AS course FROM payment_plans p JOIN students s ON s.id = p.student_id
          WHERE p.tenant_id = $1 AND ${seen} AND p.status = 'cancelled' AND (p.cancelled->>'refund')::numeric > 0 AND p.cancelled->>'refundPaymentId' IS NULL ORDER BY p.updated_at LIMIT 200`, params),
    ])
    return {
      canDecide: isHead(req) && !req.crm.scope.readOnly, canRefund: CASHIERS.has(req.user.role), requests: pending.map(fullRequest),
      refunds: refunds.map(r => ({ studentId: r.student_id, leadId: r.lead_id, name: r.name || '', course: r.course || '', refund: r.cancelled.refund, reason: r.cancelled.reason, on: r.cancelled.on })),
    }
  })

  app.post('/api/crm/payments/requests/:id', {
    ...act, ...body(['approve'], { approve: { type: 'boolean' }, comment: { type: 'string', maxLength: 500 }, refund: { type: 'integer', minimum: 0 }, date, days: { type: 'integer', minimum: 1, maximum: 180 } }),
  }, async (req) => {
    if (!isHead(req)) throw forbidden('Решение принимает руководитель')
    if (!isUuid(req.params.id)) throw notFound('Запрос не найден')
    return tx(pool, async (db) => {
      const params = [T(req), req.params.id]
      const seen = req.crm.scope.payer(params, { owner: 'p.owner_id' })
      const { rows: [r] } = await db.query(requestsSql(`r.tenant_id = $1 AND r.id = $2 AND ${seen}`), params)
      if (!r) throw notFound('Запрос не найден')
      await decideRequest(db, T(req), r.id, { ...req.body, authorId: me(req) })
      await log(db, req, r.student_id, `CRM: запрос ${req.body.approve ? 'согласован' : 'отклонён'} — ${r.name || ''}`, { type: r.type, payload: r.payload, ...req.body })
      return { ok: true, studentId: r.student_id, type: r.type, approved: req.body.approve }
    })
  })

  // ─── Reports ───────────────────────────────────────────────────────────

  app.get('/api/crm/payments/report', { preHandler: [...crm.preHandler, on, money] }, async (req) => {
    const today = tashkentDay()
    const month = String(req.query.month || today.slice(0, 7))
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw badRequest('month: YYYY-MM')
    const branches = String(req.query.branchId || '').split(',').filter(Boolean)
    return monthReport(pool, T(req), { month, today, scope: req.crm.scope, branches })
  })

  app.get('/api/crm/payments/no-schedule', { preHandler: [...crm.preHandler, on, money] }, async (req) => withoutSchedule(pool, T(req), { scope: req.crm.scope }))

  app.get('/api/crm/payments/transfer', owner, async (req) => transferReport(pool, T(req), { today: tashkentDay() }))
}
