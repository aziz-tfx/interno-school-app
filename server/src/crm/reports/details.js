// The list behind a number: the items of its cell as rows for the screen.
// A deal opens only for those who may open it anyway (scope of the CRM);
// money without a deal is shown by the student's name.

import { redactLead, maskPhones } from '../access.js'
import { dayOf } from './world.js'

const time = (at) => (at instanceof Date ? at.getTime() : Date.parse(at) || 0)

/**
 * @param items  of a cell (reports/index.js)
 * @param scope  what this person may open in the CRM
 */
export async function details(w, items, { scope, limit = 50, offset = 0 }) {
  const page = [...items].sort((x, y) => time(y.at) - time(x.at)).slice(offset, offset + limit)
  const { students } = await w.basics()
  const needsDeal = page.some(i => !i.lead && i.studentId)
  const dealOf = needsDeal ? (await w.links()).dealOf : new Map()
  const leadOf = (i) => i.lead || dealOf.get(i.studentId)?.id || null
  const ids = [...new Set(page.map(leadOf).filter(Boolean))]
  const params = [w.tenantId, ids]
  const { rows } = ids.length ? await w.db.query(
    `SELECT l.id, l.title, l.amount, l.responsible_id, l.created_at, l.source, c.name AS contact_name, s.name AS stage, s.color, p.code AS funnel, r.name_ru AS reason, l.loss_reason
       FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
       LEFT JOIN crm_contacts c ON c.id = l.contact_id LEFT JOIN crm_loss_reasons r ON r.id = l.loss_reason_id
      WHERE l.tenant_id = $1 AND l.id = ANY($2::uuid[]) AND l.deleted_at IS NULL AND ${scope.lead(params)}`, params) : { rows: [] }
  const byId = new Map(rows.map(r => [r.id, r]))
  const money = !scope.hideMoney
  const name = (s) => (scope.hidePhones ? maskPhones(s) : s) || null
  return page.map((i) => {
    const l = byId.get(leadOf(i))
    const title = l && redactLead(scope, { title: l.title }).title
    return {
      leadId: l?.id || null, title: title || null, contactName: name(l?.contact_name || i.name), studentName: students.get(i.studentId)?.name || null,
      stage: l?.stage || null, stageColor: l?.color || null, funnel: l?.funnel || null, responsibleId: l?.responsible_id || null,
      createdAt: l?.created_at || null, source: l?.source || null, reason: (i.reasonText !== undefined && (l?.reason || i.reasonText)) || null,
      // what this row is in the number: money, minutes, a call…
      date: typeof i.at === 'string' ? i.at : dayOf(i.at), at: i.at instanceof Date ? i.at : null,
      paymentId: i.pay || null, sale: i.sale ?? null, soldOn: i.soldOn || null, minutes: i.min ?? null, days: i.days ?? null, replies: i.replies ?? null,
      amount: money ? i.amount ?? null : null, paid: money ? i.paid ?? null : null,
      call: i.call ? { ...i.call, phone: scope.hidePhones ? null : i.call.phone } : null,
      why: i.why || null, amoId: i.amoId || null, amoName: i.amoName ? name(i.amoName) : null,
    }
  })
}
