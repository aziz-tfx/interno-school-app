// «Возврат лидов» (docs/ТЗ_CRM.md, section 7).
//
// A refused deal stays lost in its own month for ever. When its waiting time is
// over a separate deal appears in the return funnel (parent_lead_id → the
// refusal), and what comes out of it is again a new deal of the sales funnel.
// Both carry origin_source, the first source of the whole chain.

import { tx } from '../db.js'
import { nextWorkTime } from '../../shared/workTime.js'
import { CRM_ROLES } from './access.js'
import { workHours } from './rules.js'
import { listReasons } from './lossReasons.js'
import { codedPipeline } from './sales.js'
import { systemTask, tashkentDay } from './plans.js'
import { addActivity } from './service.js'
import { lockLead, moveStage, systemNote } from './moves.js'
import { notify } from './notices.js'

export const RETURN_TAG = 'Возврат'
const RETURN_STAGES = ['to_return', 'in_work', 'contacted', 'postponed', 'won', 'lost']
const ACTIVE = `coalesce(e.status, 'active') = 'active' AND coalesce(e.data->>'deleted', 'false') <> 'true' AND e.data->>'role' = ANY($ROLES::text[])`
const day = (d) => String(d).split('-').reverse().slice(0, 2).join('.')

export async function returnFunnel(db, tenantId) {
  const funnel = await codedPipeline(db, tenantId, 'return')
  return funnel && RETURN_STAGES.every(c => funnel.stages[c]) ? funnel : null
}

/** Refusals from amo carry only a text: which of our reasons it is. Unknown ones wait as «Другое». */
export function reasonByText(text, reasons) {
  const t = String(text || '').trim().toLowerCase()
  const exact = reasons.find(r => t === r.nameRu.toLowerCase() || t.startsWith(`${r.nameRu.toLowerCase()}:`))
  if (exact) return exact
  const code = [
    ['never', /не беспоко|не звонит|ч[её]рн.*спис/], ['spam', /дубл|спам|ошиб|не остав|тест/], ['price', /дорог|цен[аеы]/], ['money', /нет денег|денег|финанс/],
    ['schedule', /расписан|врем|график/], ['silent', /не отвеч|недозвон|не бер[её]т|игнор/], ['no_show', /не приш/], ['thinking', /дума|совет/],
    ['other_school', /друг.*(школ|курс|мест)|конкурент/], ['no_interest', /передум|интерес|неактуальн|не актуальн/], ['no_branch', /филиал|далеко/],
  ].find(([, re]) => re.test(t))?.[0] || 'other'
  return reasons.find(r => r.code === code) || null
}

/** Refusals whose time has come. `limit` — how many may still enter today. */
async function dueRefusals(db, tenantId, rules, limit, now) {
  const reasons = await listReasons(db, tenantId)
  const { months, maxReturns } = rules.return_leads.params
  const from = new Date(now.getTime() - months * 30.44 * 86_400_000)
  const { rows: texts } = await db.query(
    `SELECT DISTINCT coalesce(l.loss_reason, '') AS text FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
      WHERE l.tenant_id = $1 AND l.loss_reason_id IS NULL AND l.deleted_at IS NULL AND s.kind = 'lost' AND l.closed_at >= $2`, [tenantId, from])
  const known = texts.map(({ text }) => ({ text, reason: reasonByText(text, reasons) })).filter(x => x.reason)
  const never = known.filter(x => x.reason.code === 'never').map(x => x.text)
  // «Просил не беспокоить» on any deal of the client, now or ever, is final
  const { rows } = await db.query(
    `SELECT l.*, r.id AS reason_id, r.name_ru AS reason, r.code AS reason_code, s.id AS lost_stage FROM crm_leads l
       JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id JOIN crm_contacts c ON c.id = l.contact_id AND c.deleted_at IS NULL
       LEFT JOIN unnest($3::text[], $4::uuid[]) AS amo(text, reason_id) ON l.loss_reason_id IS NULL AND amo.text = coalesce(l.loss_reason, '')
       JOIN crm_loss_reasons r ON r.id = coalesce(l.loss_reason_id, amo.reason_id)
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND p.code = 'sales' AND s.kind = 'lost' AND l.closed_at >= $2 AND r.returnable AND r.code IS DISTINCT FROM 'never'
        AND (cardinality(c.phones) > 0 OR c.telegram_id IS NOT NULL OR c.telegram_username IS NOT NULL OR c.instagram IS NOT NULL)
        AND ((l.return_on IS NOT NULL AND l.return_on <= $5::date)
          OR (l.return_on IS NULL AND r.return_after_days IS NOT NULL AND l.closed_at + make_interval(days => r.return_after_days) <= $6)
          -- a new group of the course they wanted, in their branch
          OR (r.code = 'schedule' AND EXISTS (
                SELECT 1 FROM groups g JOIN courses k ON k.id = l.course_id AND k.data->>'name' = g.data->>'course'
                  LEFT JOIN branches b ON b.tenant_id = l.tenant_id AND l.branch_id IN (b.id, b.data->>'slug')
                 WHERE g.tenant_id = l.tenant_id AND g.created_at > l.closed_at AND g.created_at <= $6 AND coalesce(g.data->>'status', 'active') <> 'archived'
                   AND g.data->>'branch' IN (l.branch_id, b.id, b.data->>'slug'))))
        AND NOT EXISTS (SELECT 1 FROM crm_leads x JOIN crm_pipelines xp ON xp.id = x.pipeline_id JOIN crm_stages xs ON xs.id = x.stage_id
                         LEFT JOIN crm_loss_reasons xr ON xr.id = x.loss_reason_id
                         WHERE x.contact_id = l.contact_id AND x.id <> l.id AND x.deleted_at IS NULL
                           AND (xs.kind = 'open' OR x.parent_lead_id = l.id OR (xp.code = 'sales' AND x.created_at > l.created_at) OR xr.code = 'never'
                             OR (x.loss_reason_id IS NULL AND xs.kind = 'lost' AND coalesce(x.loss_reason, '') = ANY($7::text[]))))
        AND NOT EXISTS (SELECT 1 FROM students st WHERE st.tenant_id = l.tenant_id AND st.id IN (c.student_id, l.student_id) AND coalesce(st.status, 'active') = 'active')
        AND (SELECT count(*) FROM crm_leads x JOIN crm_pipelines xp ON xp.id = x.pipeline_id AND xp.code = 'return'
              WHERE x.contact_id = l.contact_id AND x.parent_lead_id IS NOT NULL) < $8
      ORDER BY l.return_on NULLS LAST, l.closed_at DESC LIMIT $9`,
    [tenantId, from, known.map(x => x.text), known.map(x => x.reason.id), tashkentDay(now), now, never, maxReturns, limit])
  return rows
}

/** Put today's portion of refusals into «К возврату». */
export async function queueReturns(pool, tenantId, rules, now = new Date()) {
  return tx(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-returns:${tenantId}`])
    const funnel = await returnFunnel(db, tenantId)
    if (!funnel) return 0
    const { rows: [{ n }] } = await db.query(
      `SELECT count(*)::int AS n FROM crm_leads WHERE tenant_id = $1 AND pipeline_id = $2 AND parent_lead_id IS NOT NULL
         AND (created_at AT TIME ZONE 'Asia/Tashkent')::date = $3::date`, [tenantId, funnel.id, tashkentDay(now)])
    const left = rules.return_leads.params.perDay - n
    if (left <= 0) return 0
    let made = 0
    const taken = new Set()
    for (const old of await dueRefusals(db, tenantId, rules, left, now)) {
      if (taken.has(old.contact_id)) continue
      taken.add(old.contact_id)
      const { rows: [manager] } = await db.query(
        `SELECT e.id FROM employees e WHERE e.id = $1 AND ${ACTIVE.replace('$ROLES', '$2')}`, [old.responsible_id, [...CRM_ROLES]])
      const { rows: [lead] } = await db.query(
        `INSERT INTO crm_leads (tenant_id, title, contact_id, pipeline_id, stage_id, responsible_id, source, origin_source, branch_id, course_id,
                                format, language, amount, parent_lead_id, created_at, stage_changed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15) RETURNING *`,
        [tenantId, old.title, old.contact_id, funnel.id, funnel.stages.to_return.id, manager?.id || null, old.source, old.origin_source || old.source,
         old.branch_id, old.course_id, old.format, old.language, old.amount, old.id, now])
      await addActivity(db, tenantId, { leadId: lead.id, contactId: lead.contact_id, type: 'stage_change', meta: { from: null, to: lead.stage_id, system: true }, createdAt: now })
      const closed = day(tashkentDay(new Date(old.closed_at)))
      await systemNote(db, tenantId, lead, old.return_on
        ? `Пора вернуться к клиенту: отказ «${old.reason}» от ${closed}, клиент назвал дату ${day(old.return_on)}`
        : `Пора вернуться к клиенту: отказ «${old.reason}» от ${closed}`, { rule: 'return_leads' })
      made++
    }
    return made
  })
}

/** The client named a day and it has come. */
export async function wakePostponed(pool, tenantId, rules, now = new Date()) {
  const { rows } = await pool.query(
    `SELECT l.id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND p.code = 'return' AND s.code = 'postponed' AND l.return_on <= $2::date`, [tenantId, tashkentDay(now)])
  for (const { id } of rows) {
    await tx(pool, async (db) => {
      const lead = await lockLead(db, tenantId, id)
      const funnel = await returnFunnel(db, tenantId)
      if (!funnel || lead?.stage_code !== 'postponed') return
      await moveStage(db, tenantId, lead, funnel.stages.in_work, { body: `Клиент просил вернуться ${day(lead.return_on)}: сделка снова в работе`, meta: { rule: 'return_leads' } })
      if (lead.responsible_id) {
        await systemTask(db, tenantId, {
          key: `return:${id}:${lead.return_on}`, leadId: id, contactId: lead.contact_id, assigneeId: lead.responsible_id,
          text: 'Связаться с клиентом: он просил вернуться сегодня', dueAt: nextWorkTime(new Date(now.getTime() + 3_600_000), workHours(rules)),
        })
      }
    })
  }
  return rows.length
}

/** Calls and messages of a return: «В работе» → «На связи», or enough attempts. */
export async function onReturnTouch(db, tenantId, a, rules, reachedOut) {
  if (a.type === 'note') return
  const answered = a.type === 'call' ? a.meta?.answered === true : a.direction === 'in'
  if (!reachedOut && !answered) return
  const lead = await lockLead(db, tenantId, a.lead_id)
  if (lead?.funnel !== 'return' || lead.kind !== 'open') return
  const funnel = await returnFunnel(db, tenantId)
  if (!funnel) return
  if (answered) {
    if (['to_return', 'in_work'].includes(lead.stage_code)) {
      await moveStage(db, tenantId, lead, funnel.stages.contacted, { body: 'Клиент ответил', meta: { rule: 'return_leads' } })
    }
    return
  }
  if (!['to_return', 'in_work'].includes(lead.stage_code)) return
  const attempts = await attemptsOf(db, lead.id)
  const { maxAttempts } = rules.return_leads.params
  if (attempts >= maxAttempts) {
    await moveStage(db, tenantId, lead, funnel.stages.lost, { body: `Окончательный отказ: ${attempts} попыток связаться без ответа`, meta: { rule: 'return_leads' } })
    await db.query(`UPDATE crm_tasks SET done_at = now(), result = 'Закрыто системой' WHERE lead_id = $1 AND done_at IS NULL AND system_key IS NOT NULL`, [lead.id])
  } else if (lead.stage_code === 'to_return') {
    await moveStage(db, tenantId, lead, funnel.stages.in_work, { body: 'Возврат взят в работу: был звонок или сообщение', meta: { rule: 'return_leads' } })
  }
}

/** Calls and messages to the client in this deal; what is written in a chat on one day is one attempt. */
export async function attemptsOf(db, leadId) {
  const { rows: [{ n }] } = await db.query(
    `SELECT (count(*) FILTER (WHERE message_id IS NULL)
           + count(DISTINCT (created_at AT TIME ZONE 'Asia/Tashkent')::date) FILTER (WHERE message_id IS NOT NULL))::int AS n
       FROM crm_activities WHERE lead_id = $1 AND direction = 'out' AND (type = 'call' OR (type = 'message' AND author_id IS NOT NULL))`, [leadId])
  return n
}

/**
 * «Вернули в продажу» chosen in a return: a new deal in «Квалифицирован».
 * With an open sales deal of the client there is nothing to create.
 */
export async function bringBack(db, tenantId, back, authorId) {
  const sales = await codedPipeline(db, tenantId, 'sales')
  if (!sales?.stages.qualified) return null
  if (back.contact_id) {
    const { rows: [open] } = await db.query(
      `SELECT l.id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
        WHERE l.contact_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND s.kind = 'open' LIMIT 1`, [back.contact_id, sales.id])
    if (open) return open.id
  }
  const { rows: [lead] } = await db.query(
    `INSERT INTO crm_leads (tenant_id, title, contact_id, pipeline_id, stage_id, responsible_id, source, origin_source, branch_id, course_id,
                            format, language, amount, tags, parent_lead_id, created_by, assigned_at)
     VALUES ($1, $2, $3, $4, $5, $6, 'return', $7, $8, $9, $10, $11, $12, $13, $14, $15, now()) RETURNING *`,
    [tenantId, back.title, back.contact_id, sales.id, sales.stages.qualified.id, back.responsible_id || authorId, back.origin_source || back.source,
     back.branch_id, back.course_id, back.format, back.language, back.amount, [RETURN_TAG], back.id, authorId])
  await addActivity(db, tenantId, { leadId: lead.id, contactId: lead.contact_id, type: 'stage_change', authorId, meta: { from: null, to: lead.stage_id } })
  await systemNote(db, tenantId, lead, 'Клиент вернулся: новая сделка из «Возврата лидов»', { rule: 'return_leads' })
  await systemNote(db, tenantId, back, 'Вернули в продажу: создана новая сделка', { rule: 'return_leads', leadId: lead.id })
  return lead.id
}

/**
 * The client came back by themselves while waiting in the return funnel:
 * that deal is won, the new one continues the chain. Returns the new deal row.
 */
export async function cameBackAlone(db, tenantId, lead) {
  if (!lead.contact_id) return lead
  const { rows: [open] } = await db.query(
    `SELECT l.id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
      WHERE l.tenant_id = $1 AND l.contact_id = $2 AND l.deleted_at IS NULL AND p.code = 'return' AND s.kind = 'open' LIMIT 1`, [tenantId, lead.contact_id])
  const funnel = open && await returnFunnel(db, tenantId)
  if (!funnel) return lead
  const back = await lockLead(db, tenantId, open.id)
  if (!back || back.kind !== 'open') return lead
  await moveStage(db, tenantId, back, funnel.stages.won, { body: 'Клиент обратился сам: создана новая сделка', meta: { rule: 'return_leads', leadId: lead.id } })
  await db.query(`UPDATE crm_tasks SET done_at = now(), result = 'Клиент обратился сам' WHERE lead_id = $1 AND done_at IS NULL AND system_key IS NOT NULL`, [back.id])
  const { rows: [row] } = await db.query(
    `UPDATE crm_leads SET parent_lead_id = $2, origin_source = $3, branch_id = coalesce(branch_id, $4), course_id = coalesce(course_id, $5),
       tags = array_append(array_remove(tags, $6), $6) WHERE id = $1 RETURNING *`,
    [lead.id, back.id, back.origin_source || back.source, back.branch_id, back.course_id, RETURN_TAG])
  await systemNote(db, tenantId, lead, 'Клиент из «Возврата лидов» обратился сам', { rule: 'return_leads' })
  await notify(db, tenantId, back.responsible_id, { type: 'came_back', leadId: lead.id, key: `back:${lead.id}`, data: { title: back.contact_name || back.title } })
  return row
}

/** What the manager should know before calling: the refusal, how many times, what was tried. */
export async function returnHistory(db, lead) {
  const { rows: chain } = await db.query(
    `WITH RECURSIVE up AS (SELECT l.*, 0 AS depth FROM crm_leads l WHERE l.id = $1
       UNION ALL SELECT p.*, up.depth + 1 FROM crm_leads p JOIN up ON p.id = up.parent_lead_id WHERE up.depth < 20)
     SELECT up.id, up.title, up.loss_reason, up.closed_at, up.created_at, up.course_id, up.amount, up.source, up.depth, pl.code AS funnel, r.code AS reason_code
       FROM up JOIN crm_pipelines pl ON pl.id = up.pipeline_id LEFT JOIN crm_loss_reasons r ON r.id = up.loss_reason_id WHERE up.depth > 0 ORDER BY up.depth`, [lead.id])
  const refusal = chain.find(x => x.funnel === 'sales')
  if (!refusal) return null
  const { rows: said } = await db.query(
    `SELECT body, created_at FROM crm_activities WHERE lead_id = $1 AND type = 'note' AND coalesce(body, '') <> '' ORDER BY created_at DESC LIMIT 3`, [refusal.id])
  return {
    leadId: refusal.id, reason: refusal.loss_reason, reasonCode: refusal.reason_code, closedAt: refusal.closed_at,
    courseId: refusal.course_id, amount: refusal.amount, times: chain.filter(x => x.funnel === 'return').length,
    notes: said.map(n => ({ body: n.body, at: n.created_at })),
  }
}
