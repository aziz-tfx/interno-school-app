// Parameters of the automation rules (docs/ТЗ_CRM.md, section 9): what they
// are when nobody has changed them, their limits, and the stage norms. One
// copy for the settings screen and the server.

import { nextWorkTime } from './workTime.js'

/** Days a deal may stand on a stage (section 5.1); «Записан на урок» — until the lesson. */
export const NORM_STAGES = ['in_work', 'qualified', 'lesson_visited', 'terms', 'booking']

// number: [default, min, max]
export const RULE_PARAMS = {
  // people: { <employee id>: { on, share } } — without a row: a sales manager takes part, a head doesn't
  distribution: { maxNew: [10, 1, 200], returning: true, people: {} },
  // calls come from OnlinePBX up to 5 minutes late, so less than 15 would take requests from people who have already called
  no_answer: { minutes: [15, 15, 480], maxTransfers: [2, 1, 5] },
  response_time: { minutes: [5, 1, 480] },
  lessons: { dayBefore: true, hoursBefore: [2, 1, 12], unmarkedHours: [3, 1, 48] },
  return_leads: { perDay: [20, 1, 500], maxReturns: [3, 1, 10], maxAttempts: [5, 1, 20], months: [6, 1, 24] },
  missed_calls: { minutes: [15, 1, 240] },
  // ai: who runs the agent — amoCRM as before (off) or this CRM (on)
  chats: { ai: false, aiPauseHours: [12, 1, 72] },
  // dial: «Позвонить» rings the employee's extension, then the client; off — a tel: link
  calls: { dial: false },
  stuck: { in_work: [1, 1, 60], qualified: [2, 1, 60], lesson_visited: [1, 1, 60], terms: [3, 1, 60], booking: [7, 1, 60] },
}

export const defaultParams = (key) =>
  Object.fromEntries(Object.entries(RULE_PARAMS[key] || {}).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]))

/** Known parameters of `input`, checked; throws a message a person can read. */
export function cleanParams(key, input) {
  const out = {}
  for (const [k, spec] of Object.entries(RULE_PARAMS[key] || {})) {
    const v = input?.[k]
    if (v === undefined) continue
    if (Array.isArray(spec)) {
      if (!Number.isInteger(v) || v < spec[1] || v > spec[2]) throw new Error(`Число от ${spec[1]} до ${spec[2]}`)
      out[k] = v
    } else if (typeof spec === 'boolean') out[k] = v === true
    else {
      out[k] = Object.fromEntries(Object.entries(v || {}).slice(0, 500).map(([id, p]) => {
        const share = p?.share ?? 1
        if (!Number.isInteger(share) || share < 1 || share > 10) throw new Error('Число от 1 до 10')
        return [id, { on: p?.on !== false, share }]
      }))
    }
  }
  return out
}

/** From when a deal stands on its stage longer than it should; null — no norm. */
export function stuckSince(stageCode, changedAt, norms, hours) {
  const days = NORM_STAGES.includes(stageCode) && norms?.[stageCode]
  return days ? nextWorkTime(new Date(changedAt).getTime() + days * 86_400_000, hours) : null
}
