// Brings the school's calls into the CRM (crm/calls.js keeps them):
//
//   every 5 minutes   the new part of the provider's history — always, with or
//                     without events, so nothing is lost when they don't come
//   at once           an event shows a call while it goes on; when it ends the
//                     history is asked again (rule `calls`)
//
//   unknown number    an incoming call creates a deal in «Неразобранное» when the
//                     school turned that on (tenant_integrations.onpbx.autoLeads)
//
// Each call is stored once, so overlapping windows and re-runs are harmless.

import { tx } from '../db.js'
import { hmac } from '../lib/secretBox.js'
import { loadRules } from './rules.js'
import { adoptCalls, extensions, saveCall } from './calls.js'
import { schoolPbx } from './pbx/index.js'
import { loadTenantIntegration } from '../vercel/_lib/tenantConfig.js'

const OVERLAP_SEC = 10 * 60
const LONGEST_SEC = 3 * 3600 // the history is asked by the start of a call, and a call is there only after its end
const FIRST_WINDOW_SEC = 24 * 3600
const CATCH_UP_SEC = 7 * 24 * 3600 // unknown numbers of the last week, when the log is first turned on
const LIVE_HOURS = 3 // no end came for it: forgotten
const AFTER_END_MS = [5_000, 45_000, 120_000] // a call gets into the history within about a minute

/** @returns {{ calls, stored, skipped, leadsCreated }} */
export async function storeCalls(pool, tenantId, provider, calls, { autoLeads = false } = {}) {
  const stats = { calls: calls.length, stored: 0, skipped: 0, leadsCreated: 0 }
  const options = { byExt: await extensions(pool, tenantId), rules: await loadRules(pool, tenantId), autoLeads }
  for (const call of calls) {
    const r = await tx(pool, db => saveCall(db, tenantId, provider, call, options))
    if (r.stored) stats.stored++; else stats.skipped++
    if (r.leadCreated) stats.leadsCreated++
  }
  return stats
}

/**
 * Fetch the calls since the last sync and store them. The window start is
 * kept in scheduled_runs ('onpbx-sync:<tenant>'), with some overlap so a
 * call that showed up in the history late isn't missed. What counts is when
 * a call ended: a long one started well before the last sync.
 */
export async function syncCalls(pool, tenantId, { pbx, autoLeads, now = new Date() }) {
  const runKey = `onpbx-sync:${tenantId}`
  const nowTs = Math.floor(now.getTime() / 1000)
  const { rows: [last] } = await pool.query('SELECT last_date, ran_at FROM scheduled_runs WHERE name = $1', [runKey])
  const { calls: rule } = await loadRules(pool, tenantId)
  const justOn = rule.enabled && last && Date.parse(rule.params.since || '') > Date.parse(last.last_date)
  const since = last ? Math.floor(Date.parse(last.last_date) / 1000) - OVERLAP_SEC : nowTs - FIRST_WINDOW_SEC
  const endedFrom = justOn ? Math.min(since, nowTs - CATCH_UP_SEC) : since
  const startedFrom = justOn ? Math.min(since - LONGEST_SEC, nowTs - CATCH_UP_SEC) : since - LONGEST_SEC
  const calls = (await pbx.history(pbx.cfg, startedFrom, nowTs)).filter(c => !(c.endedAt < endedFrom * 1000))
  const stats = await storeCalls(pool, tenantId, pbx.name, calls, { autoLeads })
  await pool.query(
    `DELETE FROM crm_calls WHERE tenant_id = $1 AND status IN ('ringing', 'talking') AND (started_at < $2::timestamptz - $3 * interval '1 hour' OR ended_at < $2::timestamptz - interval '30 minutes')`,
    [tenantId, now, LIVE_HOURS])
  await pool.query(
    `INSERT INTO scheduled_runs (name, last_date) VALUES ($1, $2)
     ON CONFLICT (name) DO UPDATE SET last_date = EXCLUDED.last_date, ran_at = now()`,
    [runKey, now.toISOString()]
  )
  return stats
}

/** Sync calls for one school; null when telephony isn't set up there. */
export async function syncTenantCalls(pool, tenantId) {
  const pbx = await schoolPbx(tenantId)
  if (!pbx) return null
  const { autoLeads } = await loadTenantIntegration(tenantId, 'onpbx')
  // one sync per school at a time (timer + "sync now" button + events)
  const client = await pool.connect()
  try {
    const { rows: [{ ok }] } = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [`onpbx-sync:${tenantId}`])
    if (!ok) return { busy: true }
    try {
      return await syncCalls(pool, tenantId, { pbx, autoLeads: autoLeads === true })
    } finally {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`onpbx-sync:${tenantId}`])
    }
  } finally {
    client.release()
  }
}

/** Every school that may have telephony: the ones with a tenants row, plus the original one. */
export async function syncAllCalls(pool, log) {
  const { rows } = await pool.query(`SELECT id FROM tenants WHERE coalesce(data->>'status', 'active') = 'active'`)
  const ids = [...new Set([...rows.map(r => r.id), 'default'])]
  // the own telephony tells the end of a call itself; one whose end never came is forgotten
  await pool.query(`DELETE FROM crm_calls WHERE provider = 'own' AND status IN ('ringing', 'talking') AND started_at < now() - interval '${LIVE_HOURS} hours'`)
  for (const id of ids) {
    try {
      const stats = await syncTenantCalls(pool, id)
      if (stats?.stored || stats?.leadsCreated) log.info({ tenantId: id, stats }, 'calls synced')
      await tx(pool, db => adoptCalls(db, id))
    } catch (err) {
      log.warn({ tenantId: id, err: err.message }, 'calls: sync failed')
    }
  }
}

// ─── Instant events ──────────────────────────────────────────────────────

/** The secret part of the address OnlinePBX posts to: it signs nothing itself. A new API key changes it. */
export const eventToken = (config, tenantId, cfg) => hmac(config.jwtSecret, `pbx-events:${tenantId}:${cfg.domain}:${cfg.apiKey}`).slice(0, 48)
export const eventRun = (tenantId) => `pbx-event:${tenantId}`

/** An event already known to be from the school's telephony. True — a call has ended. */
export async function handleEvent(pool, tenantId, pbx, { done, call }) {
  await pool.query(
    `INSERT INTO scheduled_runs (name, last_date) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET last_date = EXCLUDED.last_date, ran_at = now()`,
    [eventRun(tenantId), new Date().toISOString()])
  if (done) {
    await pool.query(
      `UPDATE crm_calls SET ended_at = now() WHERE tenant_id = $1 AND provider = $2 AND external_id = $3 AND status IN ('ringing', 'talking') AND ended_at IS NULL`, [tenantId, pbx.name, call.id])
    return true
  }
  const rules = await loadRules(pool, tenantId)
  const byExt = await extensions(pool, tenantId)
  await tx(pool, db => saveCall(db, tenantId, pbx.name, call, { byExt, rules }))
  return false
}

/** After a call ends the history is read a few times soon after; several calls share one reading. */
export function createCallCatcher({ pool, log, delays = AFTER_END_MS }) {
  const timers = new Map() // tenant → Set of timers
  return {
    ended(tenantId) {
      const mine = timers.get(tenantId) || new Map()
      timers.set(tenantId, mine)
      for (const ms of delays) {
        if (mine.has(ms)) continue // not put off: in a busy hour it would never come
        const timer = setTimeout(() => {
          mine.delete(ms)
          syncTenantCalls(pool, tenantId).catch(err => log.warn({ tenantId, err: err.message }, 'calls: sync after a call failed'))
        }, ms)
        timer.unref()
        mine.set(ms, timer)
      }
    },
    stop() { for (const mine of timers.values()) for (const t of mine.values()) clearTimeout(t); timers.clear() },
  }
}
