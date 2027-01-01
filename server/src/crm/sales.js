// Deals follow the money: «Бронь», «Успешно» and the way back are set here
// from the student's payments, never by hand. What counts as a sale is
// decided by one rule, shared with the site — shared/countedSales.js.
//
// syncStudentDeal() recalculates one student and is safe to repeat: with the
// same payments it changes nothing. It never writes to payments, so it cannot
// trigger itself.

import { normalizePhone } from '../lib/phone.js'
import { computeCountedSaleIds, studentSaleState } from '../../shared/countedSales.js'
import { addActivity } from './service.js'
import { loadRules } from './rules.js'

// Payments carry signatures and files (tens of KB each): only what the rule reads.
export const PAYMENT_FIELDS = `
  p.id, p.student_id AS "studentId", p.type, p.amount, p.pay_date AS date,
  coalesce(p.data->>'cancelled', 'false') = 'true' AS cancelled,
  p.data->>'createdAt' AS "createdAt", p.data->>'signedAt' AS "signedAt",
  safe_numeric(p.data->>'monthlyPrice') AS "monthlyPrice",
  safe_numeric(p.data->>'totalCoursePrice') AS "totalCoursePrice",
  safe_numeric(p.data->>'durationMonths') AS "durationMonths",
  safe_numeric(p.data->>'trancheNumber') AS "trancheNumber",
  (coalesce(p.data->>'contractSigned', 'false') = 'true' OR coalesce(p.data->>'signatureData', '') <> '') AS "contractSigned"`

export async function studentPayments(db, tenantId, studentId) {
  const { rows } = await db.query(
    `SELECT ${PAYMENT_FIELDS} FROM payments p WHERE p.tenant_id = $1 AND p.student_id = $2 AND p.type = 'income'`,
    [tenantId, studentId])
  return rows
}

/** The coded funnel with its stages by code, or null before the mapping is applied. */
export async function codedPipeline(db, tenantId, code) {
  const { rows } = await db.query(
    `SELECT p.id AS pipeline_id, s.* FROM crm_pipelines p JOIN crm_stages s ON s.pipeline_id = p.id
      WHERE p.tenant_id = $1 AND p.code = $2 AND s.merged_into IS NULL`, [tenantId, code])
  if (!rows.length) return null
  return { id: rows[0].pipeline_id, stages: Object.fromEntries(rows.filter(s => s.code).map(s => [s.code, s])) }
}

const time = (v) => { const t = Date.parse(v || ''); return Number.isNaN(t) ? 0 : t }
const paidAt = (p) => time(p.createdAt) || time(p.date)
const tashkentDate = (t) => new Date(t + 5 * 3600_000).toISOString().slice(0, 10)

/** When the sale came true: the payment, or the signature if that was later. */
function saleTime(sale, pays) {
  const signed = pays.filter(p => p.contractSigned).map(p => time(p.signedAt) || paidAt(p))
  return Math.max(paidAt(sale), signed.length ? Math.min(...signed) : 0)
}

/** Closing time of a won deal: always on the day of the payment, as in «Финансы». */
function closingTime(sale) {
  const t = paidAt(sale)
  if (!sale.date || tashkentDate(t) === sale.date) return new Date(t)
  return new Date(`${sale.date}T12:00:00+05:00`)
}

/** Which deal the student's money belongs to, or null. */
function pickDeal(leads, studentId, { sale, pays, since }) {
  const held = leads.find(l => l.stage_by_system && l.student_id === studentId) || leads.find(l => l.stage_by_system)
  if (held) return held

  const live = pays.filter(p => !p.cancelled)
  if (!live.length) return null
  const lastPaid = Math.max(...live.map(paidAt))
  const at = sale ? saleTime(sale, live) : lastPaid
  if (at < since) return null // sales made before the switch stay as they are

  // A deal opened after the payment is about something else — unless it was
  // linked to the student explicitly (the payment form does that).
  const fits = leads.filter(l => l.student_id === studentId || l.created_at.getTime() <= at)
  const direct = fits.filter(l => l.student_id === studentId || l.contact_student_id === studentId)
  const first = (list) => list.find(l => l.student_id === studentId) || list[0]

  const open = direct.filter(l => l.kind === 'open')
  if (open.length) return first(open)
  // Closed as won by hand or in amo, and the payments agree: take it over
  const won = direct.filter(l => l.kind === 'won' && sale && l.closed_at?.getTime() >= since)
  if (won.length) return first(won)
  // By phone only when there is no doubt (parents buy for several children)
  const byPhone = fits.filter(l => l.kind === 'open' && !direct.includes(l))
  if (byPhone.length === 1) return byPhone[0]
  if (byPhone.length > 1) return null
  // Refused, then paid after all
  const lost = direct.filter(l => l.kind === 'lost' && (l.closed_at?.getTime() || 0) < at)
  return lost.length ? first(lost) : null
}

/** The open stage a deal stood on before the system took it. */
async function previousStage(db, lead, pipeline) {
  const { rows: [s] } = await db.query(
    `SELECT s.* FROM crm_activities a
       JOIN crm_stages raw ON raw.id = (a.meta->>'to')::uuid
       JOIN crm_stages s ON s.id = coalesce(raw.merged_into, raw.id)
      WHERE a.lead_id = $1 AND a.type = 'stage_change' AND s.pipeline_id = $2
        AND s.kind = 'open' AND s.code IS DISTINCT FROM 'booking'
      ORDER BY a.created_at DESC LIMIT 1`, [lead.id, pipeline.id])
  return s || pipeline.stages.terms || pipeline.stages.new
}

/**
 * Bring the student's deal in line with their payments.
 * @returns {Promise<string|null>} id of the deal, null when there is none to move
 */
export async function syncStudentDeal(db, tenantId, studentId) {
  const rule = (await loadRules(db, tenantId)).auto_stages
  if (!rule.enabled) return null
  const pipeline = await codedPipeline(db, tenantId, 'sales')
  if (!pipeline?.stages.booking || !pipeline.stages.won) return null

  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-student:${tenantId}:${studentId}`])
  const { rows: [student] } = await db.query('SELECT id, phone_digits FROM students WHERE id = $1 AND tenant_id = $2', [studentId, tenantId])
  const phone = student?.phone_digits?.length >= 9 ? normalizePhone(student.phone_digits) : ''
  const { rows: contacts } = await db.query(
    `SELECT id FROM crm_contacts WHERE tenant_id = $1 AND deleted_at IS NULL
        AND (student_id = $2 OR (student_id IS NULL AND $3 <> '' AND phones @> ARRAY[$3]::text[]))`,
    [tenantId, studentId, phone])
  const { rows: leads } = await db.query(
    `SELECT l.*, s.kind, s.code AS stage_code, c.student_id AS contact_student_id
       FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id LEFT JOIN crm_contacts c ON c.id = l.contact_id
      WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL
        AND (l.student_id = $3 OR (l.student_id IS NULL AND l.contact_id = ANY($4::uuid[])))
      ORDER BY l.created_at DESC FOR UPDATE OF l`,
    [tenantId, pipeline.id, studentId, contacts.map(c => c.id)])
  if (!leads.length) return null

  const pays = student ? await studentPayments(db, tenantId, studentId) : []
  const state = studentSaleState(pays)
  const lead = pickDeal(leads, studentId, { sale: state.sale, pays, since: time(rule.params.since) })
  if (!lead) return null

  const target = state.sale ? pipeline.stages.won
    : state.paid > 0 ? pipeline.stages.booking
      : await previousStage(db, lead, pipeline)
  const bySystem = state.paid > 0
  const saleState = bySystem ? {
    paid: state.paid, threshold: state.threshold, remaining: state.remaining, signed: state.signed,
    saleId: state.sale?.id || null, saleDate: state.sale?.date || null,
  } : null
  const moved = target.id !== lead.stage_id

  await db.query(
    `UPDATE crm_leads SET stage_id = $2, stage_changed_at = CASE WHEN $3 THEN now() ELSE stage_changed_at END,
       closed_at = $4, payment_id = $5, student_id = $6, stage_by_system = $7, sale_state = $8,
       loss_reason = CASE WHEN $3 THEN NULL ELSE loss_reason END, loss_reason_id = CASE WHEN $3 THEN NULL ELSE loss_reason_id END
     WHERE id = $1
       AND (stage_id, closed_at, payment_id, student_id, stage_by_system, sale_state)
           IS DISTINCT FROM ($2::uuid, $4::timestamptz, $5::text, $6::text, $7::boolean, $8::jsonb)`,
    [lead.id, target.id, moved, state.sale ? closingTime(state.sale) : null, state.sale?.id || null,
     student ? studentId : null, bySystem, saleState])
  if (student && lead.contact_id && !lead.contact_student_id) {
    await db.query('UPDATE crm_contacts SET student_id = $2 WHERE id = $1 AND student_id IS NULL', [lead.contact_id, studentId])
  }
  if (moved) {
    const base = { leadId: lead.id, contactId: lead.contact_id }
    await addActivity(db, tenantId, { ...base, type: 'stage_change', meta: { from: lead.stage_id, to: target.id, system: true } })
    await addActivity(db, tenantId, {
      ...base, type: state.sale ? 'sale' : 'system', meta: { system: true, paymentId: state.sale?.id || null },
      body: state.sale ? 'Продажа подтверждена: оплачен месяц курса'
        : state.paid > 0 ? 'Бронь: есть оплата, но это ещё не продажа'
          : 'Оплата отменена, сделка возвращена в работу',
    })
  }
  return lead.id
}

/**
 * Sales in the CRM against sales in «Финансы» for a period (Tashkent days):
 * the totals and every deal or sale that doesn't have its pair.
 */
export async function salesCheck(db, tenantId, { from, to }) {
  const pipeline = await codedPipeline(db, tenantId, 'sales')
  const { rows: pays } = await db.query(
    `SELECT ${PAYMENT_FIELDS} FROM payments p WHERE p.tenant_id = $1 AND p.type = 'income'`, [tenantId])
  const ids = computeCountedSaleIds(pays)
  const sales = pays.filter(p => ids.has(p.id))
  const saleOf = new Map(sales.filter(p => p.studentId).map(p => [p.studentId, p]))
  const inPeriod = (date) => !!date && date >= from && date <= to
  const periodSales = sales.filter(p => inPeriod(p.date))

  const { rows: deals } = pipeline ? await db.query(
    `SELECT l.id, l.title, coalesce(l.student_id, c.student_id) AS student_id, s.kind, s.name AS stage_name,
            to_char(l.closed_at AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM-DD') AS closed_on
       FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id LEFT JOIN crm_contacts c ON c.id = l.contact_id
      WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL
        AND (s.kind = 'won' OR coalesce(l.student_id, c.student_id) IS NOT NULL)`, [tenantId, pipeline.id]) : { rows: [] }
  const byStudent = new Map()
  for (const d of deals) if (d.student_id) byStudent.set(d.student_id, [...(byStudent.get(d.student_id) || []), d])

  const items = []
  const add = (type, deal, sale) => items.push({
    type, leadId: deal?.id || null, title: deal?.title || null, stage: deal?.stage_name || null,
    studentId: deal?.student_id || sale?.studentId || null, dealDate: deal?.kind === 'won' ? deal.closed_on : null, saleDate: sale?.date || null,
  })
  const wonInPeriod = deals.filter(d => d.kind === 'won' && inPeriod(d.closed_on))
  const matchedStudents = new Set()
  for (const d of wonInPeriod) {
    const sale = d.student_id ? saleOf.get(d.student_id) : null
    if (!d.student_id) add('no_student', d)
    else if (!sale) add('no_sale', d)
    else if (sale.date !== d.closed_on) add('other_date', d, sale)
    else if (matchedStudents.has(d.student_id)) add('second_deal', d, sale)
    else matchedStudents.add(d.student_id)
  }
  let withoutDeal = 0
  for (const sale of periodSales) {
    const linked = (sale.studentId && byStudent.get(sale.studentId)) || []
    const won = linked.find(d => d.kind === 'won')
    if (!linked.length) withoutDeal++
    else if (!won) add('not_won', linked.find(d => d.kind === 'open') || linked[0], sale)
    else if (!inPeriod(won.closed_on)) add('other_date', won, sale)
  }
  const names = items.length ? (await db.query(
    `SELECT id, data->>'name' AS name FROM students WHERE tenant_id = $1 AND id = ANY($2::text[])`,
    [tenantId, items.map(i => i.studentId).filter(Boolean)])).rows : []
  const nameOf = Object.fromEntries(names.map(r => [r.id, r.name]))
  return {
    period: { from, to },
    financeSales: periodSales.length,
    crmSales: wonInPeriod.length,
    matched: matchedStudents.size,
    salesWithoutDeal: withoutDeal,
    items: items.slice(0, 500).map(i => ({ ...i, studentName: nameOf[i.studentId] || null })),
  }
}
