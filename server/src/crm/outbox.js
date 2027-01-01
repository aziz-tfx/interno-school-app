// The event queue (outbox_events): what must follow a change of payments is
// done here, not in the request that changed them. Events are written in the
// same transaction as the change (trigger in 010_crm_foundation.sql), so none
// is lost; handlers give the same result however many times they run.

import { tx } from '../db.js'
import { syncStudentDeal } from './sales.js'
import { syncStudentPlan } from './plans.js'
import { distributeWaiting } from './distribution.js'
import { loadRules } from './rules.js'
import { eraseRecordings } from './pbx/own.js'

const HANDLERS = {
  // each of the two checks its own switch
  'student.money': async (db, tenantId, entityId) => {
    await syncStudentDeal(db, tenantId, entityId)
    await syncStudentPlan(db, tenantId, entityId)
  },
  // somebody came on the line: the requests that waited are given out
  'crm.line': async (db, tenantId) => distributeWaiting(db, tenantId, await loadRules(db, tenantId)),
}
const APART = 'pbx.erase' // asks another server, which may be slow or away: payments must not wait for it
const BATCH = 200
const KEEP_DAYS = 7

/** Handle one entity's pending events; false when nothing is due. */
async function processNext(pool, log) {
  let event = null
  try {
    return await tx(pool, async (db) => {
      const { rows: [next] } = await db.query(
        `SELECT id, tenant_id, topic, entity_id FROM outbox_events
          WHERE done_at IS NULL AND next_attempt_at <= now() AND topic <> '${APART}'
          ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`)
      if (!next) return false
      event = next
      // Everything already queued for the same student is covered by this run;
      // what arrives later stays pending.
      const { rows: same } = await db.query(
        `SELECT id FROM outbox_events WHERE tenant_id = $1 AND topic = $2 AND entity_id = $3 AND done_at IS NULL
          FOR UPDATE SKIP LOCKED`, [next.tenant_id, next.topic, next.entity_id])
      const handler = HANDLERS[next.topic]
      if (!handler) throw new Error(`no handler for ${next.topic}`)
      await handler(db, next.tenant_id, next.entity_id)
      await db.query('UPDATE outbox_events SET done_at = now() WHERE id = ANY($1::bigint[])', [same.map(r => r.id)])
      return true
    })
  } catch (err) {
    if (!event) throw err
    log?.error({ err, event }, 'crm queue: event failed')
    // 1, 2, 4 … 60 minutes
    await pool.query(
      `UPDATE outbox_events SET attempts = attempts + 1, last_error = $2,
         next_attempt_at = now() + make_interval(mins => least(60, power(2, least(attempts, 6)))::int)
        WHERE id = $1`, [event.id, String(err.message).slice(0, 500)])
    return true
  }
}

/** Work through what is due now. Returns the number of handled entities. */
export async function drainOutbox(pool, log, limit = BATCH) {
  let n = 0
  while (n < limit && await processNext(pool, log)) n++
  return n
}

/** Recordings to erase on the school's own telephony: all that wait, one request per school. */
export async function drainErasures(pool, log) {
  const { rows } = await pool.query(
    `SELECT tenant_id, (array_agg(id ORDER BY id))[1:500] AS ids, (array_agg(entity_id ORDER BY id))[1:500] AS calls FROM outbox_events
      WHERE done_at IS NULL AND next_attempt_at <= now() AND topic = '${APART}' GROUP BY tenant_id`)
  for (const r of rows) {
    try {
      await eraseRecordings(pool, r.tenant_id, [...new Set(r.calls)])
      await pool.query('UPDATE outbox_events SET done_at = now() WHERE id = ANY($1::bigint[])', [r.ids])
    } catch (err) {
      log?.error({ err: err.message, tenantId: r.tenant_id }, 'crm queue: recordings not erased yet')
      await pool.query(
        `UPDATE outbox_events SET attempts = attempts + 1, last_error = $2, next_attempt_at = now() + make_interval(mins => least(60, power(2, least(attempts, 6)))::int)
          WHERE id = ANY($1::bigint[])`, [r.ids, String(err.message).slice(0, 500)])
    }
  }
}

/** The worker of this process: a cheap look at the queue every two seconds. */
export function startOutboxWorker(pool, log, { everyMs = 2000 } = {}) {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try { await drainOutbox(pool, log) } catch (err) {
      log.error({ err }, 'crm queue failed')
    } finally { busy = false }
  }
  let erasing = false
  const erase = async () => {
    if (erasing) return
    erasing = true
    try { await drainErasures(pool, log) } catch (err) { log.error({ err }, 'crm queue: erasures failed') } finally { erasing = false }
  }
  const prune = () => pool.query(`DELETE FROM outbox_events WHERE done_at < now() - make_interval(days => ${KEEP_DAYS})`)
    .catch(err => log.error({ err }, 'crm queue: pruning failed'))
  setInterval(tick, everyMs).unref()
  setInterval(erase, 15_000).unref()
  setInterval(prune, 6 * 3600_000).unref()
}
