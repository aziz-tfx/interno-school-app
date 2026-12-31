// What must be known about a deal before it enters a stage of the sales
// funnel (docs/ТЗ_CRM.md, section 5.1). Used by the server when the
// «Обязательные поля этапов» switch is on and by the site, which asks for
// the missing ones.

const QUALIFIED = ['courseId', 'branchId', 'format']
export const STAGE_FIELDS = {
  qualified: QUALIFIED,
  lesson_booked: QUALIFIED,
  lesson_visited: QUALIFIED,
  terms: [...QUALIFIED, 'amount'],
}

export const FORMATS = ['offline', 'online']
export const LANGUAGES = ['ru', 'uz']

/** Fields still empty in `lead` (API shape) that the stage needs. */
export function missingStageFields(stage, funnelCode, lead, { seeMoney = true } = {}) {
  if (funnelCode !== 'sales') return []
  return (STAGE_FIELDS[stage?.code] || []).filter(f => !(f === 'amount' && !seeMoney) && !(f === 'amount' ? Number(lead.amount) > 0 : lead[f]))
}
