// The clock of the automation rules: looks every minute at what time itself
// changes. Each check asks its own switch, repeats safely and re-reads a deal
// under a lock before touching it, so two rules (or two servers during a
// deploy) never act on the same state twice.

import { stuckSince, NORM_STAGES } from '../../shared/crmRules.js'
import { addWorkMinutes } from '../../shared/workTime.js'
import { AUTOMATION_KEYS, loadRules, workHours, sinceRule } from './rules.js'
import { closeLine, distributeWaiting, passOnSilent } from './distribution.js'
import { remindLessons, remindUnmarked } from './lessons.js'
import { queueReturns, wakePostponed } from './returns.js'
import { headOf, systemTask } from './plans.js'
import { systemNote } from './moves.js'
import { tx } from '../db.js'

/** Deals standing on a stage longer than its norm: one task per stay, unless something is planned. */
export async function findStuck(pool, tenantId, rules, now = new Date()) {
  const { params } = rules.stuck
  const hours = workHours(rules)
  const { rows } = await pool.query(
    `SELECT l.id, l.contact_id, l.responsible_id, l.branch_id, l.stage_changed_at, s.code, s.name FROM crm_leads l
       JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND p.code = 'sales' AND s.code = ANY($2::text[]) AND l.stage_changed_at >= $3
        AND l.stage_changed_at <= $4 AND NOT EXISTS (SELECT 1 FROM crm_tasks t WHERE t.lead_id = l.id AND t.done_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM crm_tasks t WHERE t.tenant_id = l.tenant_id AND t.system_key = 'stuck:' || l.id || ':' || floor(extract(epoch FROM l.stage_changed_at)))
      ORDER BY l.stage_changed_at LIMIT 500`,
    [tenantId, NORM_STAGES, params.since || now, new Date(now.getTime() - 86_400_000)])
  let made = 0
  for (const l of rows) {
    if (!sinceRule(rules.stuck, l.stage_changed_at) || stuckSince(l.code, l.stage_changed_at, params, hours) > now) continue
    await tx(pool, async (db) => {
      const set = await systemTask(db, tenantId, {
        key: `stuck:${l.id}:${Math.floor(new Date(l.stage_changed_at).getTime() / 1000)}`, leadId: l.id, contactId: l.contact_id,
        assigneeId: l.responsible_id || await headOf(db, tenantId, l.branch_id),
        text: `Сделка стоит на этапе «${l.name}» дольше нормы (${params[l.code]} дн.): решить, что дальше`, dueAt: addWorkMinutes(now, 120, hours),
      })
      if (!set) return
      await systemNote(db, tenantId, l, `Дольше нормы на этапе «${l.name}» (${params[l.code]} дн.): поставлена задача`, { rule: 'stuck' })
      made++
    })
  }
  return made
}

/** Everything of one school. `slow` — also what needs no minute precision. */
export async function runRules(pool, tenantId, { now = new Date(), slow = true, deps = {}, log = null } = {}) {
  const rules = await loadRules(pool, tenantId)
  const done = {}
  const step = async (name, on, fn) => {
    if (!on) return
    try { const r = await fn(); if (r && (typeof r === 'number' || r.sent || r.tasks)) done[name] = r } catch (err) { log?.error({ err, tenantId }, `crm rules: ${name} failed`) }
  }
  await step('offline', rules.distribution.enabled, () => closeLine(pool, tenantId, rules, now))
  await step('distributed', rules.distribution.enabled, () => tx(pool, db => distributeWaiting(db, tenantId, rules, now)))
  await step('passedOn', rules.distribution.enabled && rules.no_answer.enabled, () => passOnSilent(pool, tenantId, rules, now))
  await step('lessonReminders', rules.lessons.enabled, () => remindLessons(pool, tenantId, rules, { now, ...deps, log }))
  if (slow) {
    await step('unmarkedLessons', rules.lessons.enabled, () => remindUnmarked(pool, tenantId, rules, now))
    await step('postponed', rules.return_leads.enabled, () => wakePostponed(pool, tenantId, rules, now))
    await step('returns', rules.return_leads.enabled, () => queueReturns(pool, tenantId, rules, now))
    await step('stuck', rules.stuck.enabled, () => findStuck(pool, tenantId, rules, now))
  }
  return done
}

export function startRulesScheduler(pool, deps, log, { everyMs = 60_000 } = {}) {
  let busy = false
  let turn = 0
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      const { rows } = await pool.query('SELECT DISTINCT tenant_id FROM crm_rules WHERE enabled AND key = ANY($1::text[])', [AUTOMATION_KEYS])
      const slow = turn++ % 10 === 0
      for (const { tenant_id: tenantId } of rows) {
        const done = await runRules(pool, tenantId, { slow, deps: deps || {}, log })
        if (Object.keys(done).length) log.info({ tenantId, done }, 'crm rules')
      }
    } catch (err) { log.error({ err }, 'crm rules: check failed') } finally { busy = false }
  }
  setTimeout(tick, 30_000).unref()
  setInterval(tick, everyMs).unref()
}
