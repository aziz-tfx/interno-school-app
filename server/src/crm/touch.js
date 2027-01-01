// What follows a call or a message with a client. Called by addActivity().
//
//   first answer      a delivered message or a call, even one nobody picked up;
//                     a note or a button is not one. What the AI agent writes
//                     has no author and isn't a person's answer.
//   auto_in_work      «Взято в работу» after the first real contact
//   missed_calls      a missed call sets one task; a talk closes it
//   return_leads      attempts and answers in «Возврат лидов» (crm/returns.js)

import { addWorkMinutes, workMinutes } from '../../shared/workTime.js'
import { loadRules, workHours, sinceRule } from './rules.js'
import { codedPipeline } from './sales.js'
import { headOf, systemTask } from './plans.js'
import { lockLead, moveStage } from './moves.js'
import { onReturnTouch } from './returns.js'

const OLD_DAYS = 1 // a call history loaded later than this sets no tasks

/** Written by an employee — here, or in the channel's own app, which doesn't say who. */
const byPerson = (a) => !!a.author_id || a.meta?.app === true

/** A person reached out, or talked to the client who called. */
const isContact = (a) => (a.type === 'call' && (a.direction === 'out' || a.meta?.answered === true))
  || (a.type === 'message' && a.direction === 'out' && byPerson(a) && a.meta?.delivered !== false)

/** Notes counted as an answer before these rules; with either of them on they don't. */
export const strictAnswer = (rules) => rules.response_time.enabled || rules.no_answer.enabled

const isAnswer = (rules, a) => (strictAnswer(rules)
  ? isContact(a)
  : a.direction === 'out' && ['call', 'message', 'note'].includes(a.type) && byPerson(a))

export async function afterActivity(db, tenantId, a) {
  if (!['call', 'message', 'note'].includes(a.type)) return
  const rules = await loadRules(db, tenantId)
  if (a.lead_id && isAnswer(rules, a)) {
    const { rows: [l] } = await db.query(
      `UPDATE crm_leads SET first_response_at = $2 WHERE id = $1 AND (first_response_at IS NULL OR first_response_at > $2) RETURNING created_at`, [a.lead_id, a.created_at])
    if (l && rules.response_time.enabled) {
      await db.query('UPDATE crm_leads SET first_response_min = $2 WHERE id = $1', [a.lead_id, workMinutes(l.created_at, a.created_at, workHours(rules))])
    }
  }
  if (a.lead_id && isContact(a) && rules.auto_in_work.enabled && sinceRule(rules.auto_in_work, a.created_at)) await takeIntoWork(db, tenantId, a)
  if (a.lead_id && rules.return_leads.enabled) await onReturnTouch(db, tenantId, a, rules, isContact(a))
  if (a.type === 'call' && a.contact_id) await missedCall(db, tenantId, a, rules)
}

async function takeIntoWork(db, tenantId, a) {
  const lead = await lockLead(db, tenantId, a.lead_id)
  if (lead?.funnel !== 'sales' || !['inbox', 'new'].includes(lead.stage_code)) return
  const sales = await codedPipeline(db, tenantId, 'sales')
  if (!sales?.stages.in_work) return
  if (!lead.responsible_id && a.author_id) {
    await db.query('UPDATE crm_leads SET responsible_id = $2, assigned_at = now() WHERE id = $1', [lead.id, a.author_id])
  }
  await moveStage(db, tenantId, lead, sales.stages.in_work, { body: a.type === 'message' ? 'Взято в работу: клиенту написали' : 'Взято в работу: был звонок с клиентом', meta: { rule: 'auto_in_work' } })
}

async function missedCall(db, tenantId, a, rules) {
  const prefix = `missed:${a.contact_id}:`
  if (a.meta?.answered === true) { // they talked, whoever called
    await db.query(
      `UPDATE crm_tasks SET done_at = now(), result = 'С клиентом поговорили' WHERE tenant_id = $1 AND contact_id = $2 AND done_at IS NULL
        AND starts_with(system_key, $3) AND created_at <= now() AND (split_part(system_key, ':', 3))::bigint <= $4`,
      [tenantId, a.contact_id, prefix, new Date(a.created_at).getTime()])
    return
  }
  if (!rules.missed_calls.enabled || a.direction !== 'in' || a.meta?.answered !== false) return
  if (!sinceRule(rules.missed_calls, a.created_at) || Date.now() - new Date(a.created_at).getTime() > OLD_DAYS * 86_400_000) return
  // Already called back: the history arrives in parts, not always in order
  const { rows: [later] } = await db.query(
    `SELECT 1 FROM crm_activities WHERE contact_id = $1 AND type = 'call' AND created_at > $2 AND meta->>'answered' = 'true' LIMIT 1`, [a.contact_id, a.created_at])
  if (later) return
  const { rows: [open] } = await db.query(
    `SELECT id, text FROM crm_tasks WHERE tenant_id = $1 AND contact_id = $2 AND done_at IS NULL AND starts_with(system_key, $3) LIMIT 1 FOR UPDATE`, [tenantId, a.contact_id, prefix])
  if (open) {
    const n = Number(open.text.match(/\((\d+)\)$/)?.[1] || 1) + 1
    await db.query('UPDATE crm_tasks SET text = $2 WHERE id = $1', [open.id, `Перезвонить: пропущенный звонок (${n})`])
    return
  }
  const { rows: [who] } = await db.query(
    `SELECT e.id, l.branch_id FROM crm_leads l LEFT JOIN employees e ON e.id = l.responsible_id AND coalesce(e.status, 'active') = 'active'
      WHERE l.id = $1`, [a.lead_id])
  await systemTask(db, tenantId, {
    key: `${prefix}${new Date(a.created_at).getTime()}`, leadId: a.lead_id, contactId: a.contact_id,
    assigneeId: who?.id || await headOf(db, tenantId, who?.branch_id), text: 'Перезвонить: пропущенный звонок',
    dueAt: addWorkMinutes(a.created_at, rules.missed_calls.params.minutes, workHours(rules)),
  })
}
