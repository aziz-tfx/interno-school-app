// Who gets a new request (docs/ТЗ_CRM.md, section 9, rules А1–А3).
//
// A manager is «на линии» or not: they switch it in the header, the door
// (time tracking) switches it on with the first recognition of the day, the
// end of the working day switches it off. Two more states matter for the school's
// own telephony: «Не беспокоить» (on the line, requests only, no calls) and
// «Перерыв» (off the line for a while) — crm_agent_status.pause.
//
//   distribute()       one request → the previous manager if they are on the
//                      line, else the next in turn within the branch
//   distributeWaiting  the requests that waited: nobody was on the line, or
//                      everybody had their fill of unanswered ones
//   passOnSilent       no answer within N working minutes → the next one, at
//                      most twice, and the head of sales is told
//
// The turn: every manager has a counter, the smallest gets the request and
// moves up by 1/share, so shares 2 and 1 give two requests against one.

import { tx } from '../db.js'
import { branchKey } from '../../shared/branchMatch.js'
import { addWorkMinutes, dayStart, isWorkTime, lastWorkEnd } from '../../shared/workTime.js'
import { CRM_ROLES } from './access.js'
import { workHours, sinceRule } from './rules.js'
import { ownPbxOn, phoneIds } from './pbx/own.js'
import { headOf } from './plans.js'
import { codedPipeline } from './sales.js'
import { enqueue } from './events.js'
import { lockLead, moveStage, systemNote } from './moves.js'
import { notify } from './notices.js'

const ACTIVE = `coalesce(e.status, 'active') = 'active' AND coalesce(e.data->>'deleted', 'false') <> 'true'`
const lockTurn = (db, tenantId) => db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-turn:${tenantId}`])

/** Takes part in the distribution? A sales manager by default, others when ticked. */
export const takesPart = (rules, employee) => rules.distribution.params.people[employee.id]?.on ?? employee.role === 'sales'

/** Stands on the line for requests, or for calls of the own telephony (`phones` — who has one). */
export const onLine = (rules, employee, phones) => (rules.distribution.enabled && takesPart(rules, employee)) || phones.has(employee.id)
export const lineUsed = (rules) => rules.distribution.enabled || ownPbxOn(rules)

// ─── On the line ─────────────────────────────────────────────────────────

export async function setOnline(db, tenantId, employeeId, online, source = 'manual', at = new Date(), pause = null) {
  await lockTurn(db, tenantId)
  // whoever comes back starts next to the others, not with everything they missed
  const { rows: [row] } = await db.query(
    `INSERT INTO crm_agent_status (id, tenant_id, online, source, since, pause, turn)
     VALUES ($1, $2, $3, $4, $5, $6, coalesce((SELECT min(turn) FROM crm_agent_status WHERE tenant_id = $2 AND online AND id <> $1), 0))
     ON CONFLICT (id) DO UPDATE SET online = EXCLUDED.online, source = EXCLUDED.source, pause = EXCLUDED.pause,
       since = CASE WHEN crm_agent_status.online = EXCLUDED.online THEN crm_agent_status.since ELSE EXCLUDED.since END,
       turn = CASE WHEN EXCLUDED.online AND NOT crm_agent_status.online THEN greatest(crm_agent_status.turn, EXCLUDED.turn) ELSE crm_agent_status.turn END
     RETURNING *`, [employeeId, tenantId, online, source, at, pause])
  if (online) await enqueue(db, tenantId, 'crm.line', tenantId) // what waited is given out right away
  return row
}

/** The first recognition of the day at the door: the person is at work. */
export async function cameThroughDoor(db, tenantId, employeeId, at, rules, now = new Date()) {
  if (!lineUsed(rules) || dayStart(at) !== dayStart(now)) return false
  const { rows: [e] } = await db.query(
    `SELECT e.id, e.data->>'role' AS role, a.online, a.since FROM employees e LEFT JOIN crm_agent_status a ON a.id = e.id
      WHERE e.id = $1 AND e.tenant_id = $2 AND ${ACTIVE}`, [employeeId, tenantId])
  if (!e || e.online || !onLine(rules, e, await phoneIds(db, tenantId, rules))) return false
  // Switched off by hand today, or the working day is over: leaving, not arriving
  if (e.since && dayStart(e.since) === dayStart(now)) return false
  const ended = lastWorkEnd(now, workHours(rules))
  if (ended && dayStart(ended) === dayStart(now)) return false
  const { rows: [{ n }] } = await db.query(
    'SELECT count(*)::int AS n FROM timeclock_events WHERE tenant_id = $1 AND employee_id = $2 AND at >= $3', [tenantId, employeeId, new Date(dayStart(now))])
  if (n > 1) return false
  await setOnline(db, tenantId, employeeId, true, 'door', now)
  return true
}

/** The working day is over: whoever was on the line before its end is off. */
export async function closeLine(db, tenantId, rules, now = new Date()) {
  const ended = lastWorkEnd(now, workHours(rules))
  if (!ended) return 0
  const { rowCount } = await db.query(
    `UPDATE crm_agent_status SET online = false, pause = NULL, source = 'schedule', since = $3 WHERE tenant_id = $1 AND (online OR pause IS NOT NULL) AND since < $2`, [tenantId, ended, now])
  return rowCount
}

// ─── The turn ────────────────────────────────────────────────────────────

/** Managers on the line who may take a request of this branch, the next one first. */
async function queueOf(db, tenantId, rules, branchId, except = []) {
  const { rows } = await db.query(
    `SELECT e.id, e.data->>'name' AS name, e.data->>'role' AS role, e.data->>'branch' AS branch, a.turn,
            (SELECT count(*) FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
              WHERE l.responsible_id = e.id AND l.deleted_at IS NULL AND l.first_response_at IS NULL AND l.assigned_at IS NOT NULL
                AND l.created_by IS DISTINCT FROM e.id AND s.code IN ('inbox', 'new'))::int AS waiting
       FROM crm_agent_status a JOIN employees e ON e.id = a.id
      WHERE a.tenant_id = $1 AND a.online AND ${ACTIVE} AND e.id <> ALL($2::text[]) ORDER BY a.turn, e.id`, [tenantId, except])
  const people = rows.filter(e => CRM_ROLES.has(e.role) && takesPart(rules, e))
  if (!branchId) return people
  const { rows: branches } = await db.query(`SELECT id, data->>'name' AS name, data->>'slug' AS slug FROM branches WHERE tenant_id = $1`, [tenantId])
  const key = branchKey(branchId, branches)
  return people.filter(e => e.branch === 'all' || branchKey(e.branch, branches) === key)
}
const nextInTurn = (queue, rules) => queue.find(e => e.waiting < rules.distribution.params.maxNew) || null

/** Who on the line calls back a client nobody leads: the one with the fewest such tasks. */
export async function onDuty(db, tenantId, rules, branchId = null) {
  if (!rules.distribution.enabled) return null
  const queue = await queueOf(db, tenantId, rules, branchId)
  if (!queue.length) return null
  const { rows } = await db.query(
    `SELECT assignee_id, count(*)::int AS n FROM crm_tasks WHERE tenant_id = $1 AND done_at IS NULL AND assignee_id = ANY($2::text[]) AND starts_with(system_key, 'missed:') GROUP BY 1`,
    [tenantId, queue.map(e => e.id)])
  const has = (e) => rows.find(r => r.assignee_id === e.id)?.n || 0
  return queue.reduce((best, e) => (has(e) < has(best) ? e : best)).id
}

/** The manager of the client's last deal, if they are on the line now. */
async function previousManager(db, tenantId, lead) {
  if (!lead.contact_id) return null
  const { rows: [e] } = await db.query(
    `SELECT e.id, e.data->>'name' AS name, e.data->>'role' AS role, coalesce(a.online, false) AS online FROM crm_leads l
       JOIN employees e ON e.id = l.responsible_id LEFT JOIN crm_agent_status a ON a.id = e.id
      WHERE l.tenant_id = $1 AND l.contact_id = $2 AND l.id <> $3 AND l.deleted_at IS NULL AND ${ACTIVE}
      ORDER BY l.created_at DESC LIMIT 1`, [tenantId, lead.contact_id, lead.id])
  return e?.online && CRM_ROLES.has(e.role) ? e : null
}

/** Hand the deal to `to` and write down why; a free request becomes a «Новая заявка». */
async function assign(db, tenantId, lead, to, { kind, body, share = 1, now }) {
  await db.query('UPDATE crm_leads SET responsible_id = $2, assigned_at = $3 WHERE id = $1', [lead.id, to.id, now])
  await db.query('INSERT INTO crm_lead_transfers (tenant_id, lead_id, from_id, to_id, kind, created_at) VALUES ($1, $2, $3, $4, $5, $6)',
    [tenantId, lead.id, lead.responsible_id, to.id, kind, now])
  if (kind !== 'returning') await db.query('UPDATE crm_agent_status SET turn = turn + $2, last_lead_at = $3 WHERE id = $1', [to.id, 1 / share, now])
  await systemNote(db, tenantId, lead, body, { rule: kind === 'no_answer' ? 'no_answer' : 'distribution' })
  if (lead.stage_code === 'inbox') {
    const sales = await codedPipeline(db, tenantId, 'sales')
    if (sales?.stages.new) await moveStage(db, tenantId, lead, sales.stages.new)
  }
}
const shareOf = (rules, id) => rules.distribution.params.people[id]?.share || 1

/**
 * Give a free request to a manager. Returns the manager or null: nobody is on
 * the line (the head of sales is told) or all of them have enough to answer.
 */
export async function distribute(db, tenantId, leadId, rules, now = new Date()) {
  const lead = await lockLead(db, tenantId, leadId)
  if (!rules.distribution.enabled || !lead || lead.responsible_id || lead.funnel !== 'sales' || !['inbox', 'new'].includes(lead.stage_code)) return null
  await lockTurn(db, tenantId)
  const previous = rules.distribution.params.returning ? await previousManager(db, tenantId, lead) : null
  if (previous) {
    await assign(db, tenantId, lead, previous, { kind: 'returning', now, body: `Заявка передана: ${previous.name} — уже вёл этого клиента` })
    return previous
  }
  const queue = await queueOf(db, tenantId, rules, lead.branch_id)
  const to = nextInTurn(queue, rules)
  if (to) {
    await assign(db, tenantId, lead, to, { kind: 'turn', share: shareOf(rules, to.id), now, body: `Заявка распределена: ${to.name} — по очереди среди тех, кто на линии` })
    return to
  }
  const type = queue.length ? 'line_full' : 'line_empty'
  if (await notify(db, tenantId, await headOf(db, tenantId, lead.branch_id), { type, leadId, key: `line:${leadId}`, data: { title: lead.contact_name || lead.title } })) {
    await systemNote(db, tenantId, lead, queue.length
      ? 'Заявка ждёт в «Неразобранном»: у всех менеджеров на линии уже предел заявок без ответа'
      : 'Заявка ждёт в «Неразобранном»: никого нет на линии', { rule: 'distribution' })
  }
  return null
}

/** Free requests that came after the rule was turned on, the oldest first; one transaction. */
export async function distributeWaiting(db, tenantId, rules, now = new Date()) {
  if (!rules.distribution.enabled) return 0
  const { rows: [someone] } = await db.query('SELECT 1 FROM crm_agent_status WHERE tenant_id = $1 AND online LIMIT 1', [tenantId])
  if (!someone) return 0
  const { rows } = await db.query(
    `SELECT l.id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND l.responsible_id IS NULL AND l.amo_id IS NULL AND p.code = 'sales'
        AND s.code IN ('inbox', 'new') AND l.created_at >= $2 ORDER BY l.created_at LIMIT 200`, [tenantId, rules.distribution.params.since || now])
  let given = 0
  for (const { id } of rows) if (await distribute(db, tenantId, id, rules, now)) given++
  return given
}

// ─── No answer ───────────────────────────────────────────────────────────

/** Requests whose manager stays silent longer than allowed go to the next one. */
export async function passOnSilent(pool, tenantId, rules, now = new Date()) {
  const hours = workHours(rules)
  const { minutes, maxTransfers } = rules.no_answer.params
  if (!isWorkTime(now, hours)) return 0
  const { rows } = await pool.query(
    `SELECT l.id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND l.first_response_at IS NULL AND l.assigned_at IS NOT NULL AND l.responsible_id IS NOT NULL
        AND l.amo_id IS NULL AND s.code IN ('inbox', 'new') AND l.assigned_at <= $2 ORDER BY l.assigned_at LIMIT 500`,
    [tenantId, new Date(now.getTime() - minutes * 60_000)])
  let passed = 0
  for (const { id } of rows) {
    await tx(pool, async (db) => {
      // checked again under the lock: the manager may be answering right now
      const lead = await lockLead(db, tenantId, id)
      if (!lead || lead.first_response_at || !lead.responsible_id || lead.funnel !== 'sales' || !['inbox', 'new'].includes(lead.stage_code)) return
      if (lead.created_by === lead.responsible_id || !sinceRule(rules.no_answer, lead.assigned_at)) return
      if (addWorkMinutes(lead.assigned_at, minutes, hours) > now) return
      await lockTurn(db, tenantId)
      const { rows: before } = await db.query('SELECT from_id, to_id, kind FROM crm_lead_transfers WHERE lead_id = $1', [id])
      const { rows: [holder] } = await db.query(`SELECT data->>'name' AS name FROM employees WHERE id = $1`, [lead.responsible_id])
      const passes = before.filter(t => t.kind === 'no_answer').length
      const had = [...new Set([lead.responsible_id, ...before.flatMap(t => [t.from_id, t.to_id])].filter(Boolean))]
      const to = passes < maxTransfers ? nextInTurn(await queueOf(db, tenantId, rules, lead.branch_id, had), rules) : null
      const head = await headOf(db, tenantId, lead.branch_id)
      const about = { title: lead.contact_name || lead.title, from: holder?.name || '', minutes }
      if (to) {
        await assign(db, tenantId, lead, to, {
          kind: 'no_answer', share: shareOf(rules, to.id), now,
          body: `Нет ответа ${minutes} мин рабочего времени: заявка передана от ${holder?.name || '—'} к ${to.name}`,
        })
        const key = `silent:${id}:${passes + 1}`
        await notify(db, tenantId, head, { type: 'no_answer', leadId: id, key, data: { ...about, to: to.name } })
        await notify(db, tenantId, lead.responsible_id, { type: 'lead_passed', leadId: id, key, data: { ...about, to: to.name } })
        passed++
        return
      }
      // Nobody to give it to, or it has been passed on enough: the head decides
      if (await notify(db, tenantId, head, { type: 'no_answer_stop', leadId: id, key: `silent-stop:${id}:${passes}`, data: about })) {
        await systemNote(db, tenantId, lead, passes >= maxTransfers
          ? `Нет ответа ${minutes} мин рабочего времени. Заявку уже передавали ${passes} раза — решает руководитель`
          : `Нет ответа ${minutes} мин рабочего времени, передать некому — решает руководитель`, { rule: 'no_answer' })
      }
    })
  }
  return passed
}

/** Managers with their place: for the header, «Сегодня» and the settings. */
export async function lineState(db, tenantId, rules) {
  const { rows } = await db.query(
    `SELECT e.id, e.data->>'role' AS role, coalesce(a.online, false) AS online, a.pause, a.since, a.source, a.last_lead_at
       FROM employees e LEFT JOIN crm_agent_status a ON a.id = e.id WHERE e.tenant_id = $1 AND ${ACTIVE} AND e.data->>'role' = ANY($2::text[])`,
    [tenantId, [...CRM_ROLES]])
  const phones = await phoneIds(db, tenantId, rules)
  return rows.map(e => ({
    id: e.id, role: e.role, online: e.online, pause: e.pause, hasPhone: phones.has(e.id), onLine: onLine(rules, e, phones), since: e.since, source: e.source, lastLeadAt: e.last_lead_at,
    takesPart: takesPart(rules, e), share: shareOf(rules, e.id),
  }))
}
