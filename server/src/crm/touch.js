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
import { onDuty } from './distribution.js'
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
  if (a.type === 'call') await missedCall(db, tenantId, a, rules)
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

/** «Перезвонить»: one task per client — or per number, while nobody knows whose it is. */
export async function missedCall(db, tenantId, a, rules) {
  const phone = a.meta?.phone || ''
  const who = a.contact_id || phone
  if (!who) return
  // whatever number they called from, whichever card the task was first set for
  const MINE = `tenant_id = $1 AND done_at IS NULL AND starts_with(system_key, 'missed:')
    AND (contact_id = $2::uuid OR (contact_id IS NULL AND starts_with(system_key, 'missed:' || $3 || ':')))`
  const mine = [tenantId, a.contact_id, phone]
  if (a.meta?.answered === true) { // they talked, whoever called
    await db.query(
      `UPDATE crm_tasks SET done_at = now(), result = 'С клиентом поговорили' WHERE ${MINE}
        AND created_at <= now() AND (split_part(system_key, ':', 3))::bigint <= $4`, [...mine, new Date(a.created_at).getTime()])
    return
  }
  if (!rules.missed_calls.enabled || a.direction !== 'in' || a.meta?.answered !== false) return
  if (!sinceRule(rules.missed_calls, a.created_at) || Date.now() - new Date(a.created_at).getTime() > OLD_DAYS * 86_400_000) return
  // Already called back: the history arrives in parts, not always in order
  const { rows: [later] } = a.contact_id
    ? await db.query(`SELECT 1 FROM crm_activities WHERE contact_id = $1 AND type = 'call' AND created_at > $2 AND meta->>'answered' = 'true' LIMIT 1`, [a.contact_id, a.created_at])
    : await db.query(`SELECT 1 FROM crm_calls WHERE tenant_id = $1 AND phone = $2 AND started_at > $3 AND status = 'answered' LIMIT 1`, [tenantId, phone, a.created_at])
  if (later) return
  const text = a.contact_id ? 'Перезвонить: пропущенный звонок' : `Перезвонить: пропущенный звонок с номера +${phone}`
  const { rows: [open] } = await db.query(`SELECT id, text FROM crm_tasks WHERE ${MINE} LIMIT 1 FOR UPDATE`, mine)
  if (open) {
    const n = Number(open.text.match(/\((\d+)\)$/)?.[1] || 1) + 1
    await db.query('UPDATE crm_tasks SET text = $2 WHERE id = $1', [open.id, `${text} (${n})`])
    return
  }
  const { rows: [deal] } = await db.query(
    `SELECT l.branch_id, (SELECT e.id FROM employees e WHERE e.id IN (l.responsible_id, c.responsible_id) AND coalesce(e.status, 'active') = 'active'
                           ORDER BY (e.id = l.responsible_id) DESC NULLS LAST LIMIT 1) AS manager
       FROM (SELECT $1::uuid AS lead_id, $2::uuid AS contact_id) x
       LEFT JOIN crm_leads l ON l.id = x.lead_id AND l.deleted_at IS NULL LEFT JOIN crm_contacts c ON c.id = x.contact_id`, [a.lead_id, a.contact_id])
  await systemTask(db, tenantId, {
    key: `missed:${who}:${new Date(a.created_at).getTime()}`, leadId: a.lead_id, contactId: a.contact_id, text,
    // the client's manager, else who is on the line, else the head of sales
    assigneeId: deal.manager || await onDuty(db, tenantId, rules, deal.branch_id) || await headOf(db, tenantId, deal.branch_id),
    dueAt: addWorkMinutes(a.created_at, rules.missed_calls.params.minutes, workHours(rules)),
  })
}
