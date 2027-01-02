// Per-school switches of the CRM (table crm_rules). Everything new is off
// until the owner turns it on.
//
//   auto_stages  «Бронь» and «Успешно» are set from the payments, nobody moves
//                a deal there by hand. params.since — when it was turned on:
//                earlier sales are left as they are.
//   access       who sees which deals (crm/access.js)
//   dedupe       one open deal per contact and funnel: a repeat request is
//                added to the open deal
//   next_task    the last task of an open deal is closed only together with
//                setting the next one
//   stage_fields a deal enters a stage only with the fields that stage needs
//                (shared/stageFields.js)
//   payment_plans  schedules of payments: only a missed date makes a debtor,
//                «Контроль постоплат» is moved by the system (crm/plans.js)
//
// Automation (docs/ТЗ_CRM.md, section 9); the parameters and their limits are
// in shared/crmRules.js, params.since — when the rule was turned on:
//   distribution   new requests go in turn to the managers on the line; a
//                  repeat client — to the manager they had (crm/distribution.js)
//   no_answer      an unanswered request goes to the next manager
//   auto_in_work   «Взято в работу» after a real call or message (crm/touch.js)
//   response_time  the first answer is a call or a message, not a note, and is
//                  measured in working time
//   lessons        open lessons: bookings, reminders, no-shows (crm/lessons.js)
//   return_leads   «Возврат лидов» (crm/returns.js)
//   missed_calls   a missed call sets a task (crm/watch.js)
//   stuck          deals standing longer than the norm of the stage (crm/watch.js)
//   chats          «Чаты»: Instagram and Telegram inside the CRM (crm/chats.js);
//                  params.ai — the AI agent answers here instead of amoCRM
//   calls          «Звонки»: the log, instant events, recordings through the
//                  server (crm/calls.js); params.dial — the button calls by OnlinePBX
//   own_pbx        the school's own telephony: phones in the browser (crm/pbx/own.js);
//                  works only together with `calls`
//   analytics      the reports of stage 7 (crm/reports/) and the source «CRM» on the
//                  screens that read amoCRM
//   work_hours     not a switch: params.hours, the school's working week
//   transfer       not a switch: where the school works, amoCRM or here (crm/transfer/mode.js)

import { DEFAULT_HOURS } from '../../shared/workTime.js'
import { defaultParams } from '../../shared/crmRules.js'

export const AUTOMATION_KEYS = ['distribution', 'no_answer', 'auto_in_work', 'response_time', 'lessons', 'return_leads', 'missed_calls', 'stuck', 'chats', 'calls', 'own_pbx', 'analytics']
export const RULE_KEYS = ['auto_stages', 'access', 'dedupe', 'next_task', 'stage_fields', 'payment_plans', ...AUTOMATION_KEYS, 'work_hours', 'transfer']

/** { auto_stages: { enabled, params }, access: …, dedupe: … } */
export async function loadRules(db, tenantId) {
  const { rows } = await db.query('SELECT key, enabled, params, updated_at FROM crm_rules WHERE tenant_id = $1', [tenantId])
  const byKey = Object.fromEntries(rows.map(r => [r.key, { enabled: r.enabled, params: r.params, updatedAt: r.updated_at }]))
  return Object.fromEntries(RULE_KEYS.map(k => {
    const r = byKey[k] || { enabled: false, params: {} }
    return [k, { ...r, params: { ...defaultParams(k), ...r.params } }]
  }))
}

export const workHours = (rules) => rules.work_hours.params.hours || DEFAULT_HOURS
/** Did it happen after the rule was turned on? Rules leave the past alone. */
export const sinceRule = (rule, at) => new Date(at).getTime() >= (Date.parse(rule.params.since || '') || 0)

export async function setRule(db, tenantId, key, enabled, params, userId) {
  await db.query(
    `INSERT INTO crm_rules (tenant_id, key, enabled, params, updated_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, key) DO UPDATE SET enabled = EXCLUDED.enabled, params = EXCLUDED.params,
       updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [tenantId, key, enabled, params, userId]
  )
}
