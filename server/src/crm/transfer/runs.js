// A check or a transfer started from the settings page. It reads amoCRM for
// minutes, so it runs in its own process (scripts/amo-transfer.js): the API
// stays quick and its memory is not used up. The state is the row in
// crm_transfer_runs; the process writes a beat there, and a run whose process
// died (a deploy restarts the server) is started again by the tick.

import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { HttpError } from '../../lib/errors.js'
import { tx } from '../../db.js'
import { resolveAmo } from '../../vercel/_lib/tenantConfig.js'
import { importFromAmo } from '../amoImport.js'
import { amoEmployees, createAmoReader, matchUsers, pages } from './amoReader.js'
import { checkTransfer } from './check.js'
import { assertTransferAllowed, LAST_IMPORT, lastImportAt, rememberImport, transferMode } from './mode.js'

const SCRIPT = fileURLToPath(new URL('../../../scripts/amo-transfer.js', import.meta.url))
const HEAP_MB = 768
const BEAT_MS = 5000
const STALE = '90 seconds'
const MAX_ATTEMPTS = 3
const KEEP_RUNS = 5 // of each kind, with their lists

export const mapRun = (r) => r && {
  id: r.id, kind: r.kind, whole: r.whole, status: r.status, progress: r.progress, result: r.result, error: r.error,
  createdAt: r.created_at, startedAt: r.started_at, finishedAt: r.finished_at, createdBy: r.created_by,
}

export const schoolAmo = (tenantId) => resolveAmo({ query: { tenantId }, headers: {} })

/** Puts a run into the queue; the caller launches it. */
export async function queueRun(pool, tenantId, { kind, whole = false, userId }) {
  const amo = await schoolAmo(tenantId)
  if (!amo.subdomain || !amo.accessToken) throw new HttpError(409, 'amoCRM не подключён: нет адреса или ключа доступа в «Интеграциях»')
  assertTransferAllowed(await transferMode(pool, tenantId))
  const { rows: [run] } = await pool.query(
    `INSERT INTO crm_transfer_runs (tenant_id, kind, whole, created_by) VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id) WHERE status IN ('queued', 'running') DO NOTHING RETURNING *`, [tenantId, kind, kind === 'import' && whole, userId])
  if (!run) throw new HttpError(409, 'Проверка или перенос уже идёт')
  return run
}

/** Starts the process of a run; what it writes goes to the server's log. */
export function launch(run, log = console) {
  const child = spawn(process.execPath, [`--max-old-space-size=${HEAP_MB}`, SCRIPT, run.id], { stdio: ['ignore', 'inherit', 'inherit'] })
  child.on('error', err => log.error({ err, run: run.id }, 'amo transfer: the process did not start'))
  return child
}

export async function cancelRun(pool, tenantId, id) {
  const { rowCount } = await pool.query(
    `UPDATE crm_transfer_runs SET status = 'cancelled', finished_at = now() WHERE id = $1 AND tenant_id = $2 AND status IN ('queued', 'running')`, [id, tenantId])
  return rowCount > 0
}

/** Runs without a beat: again, or given up after a few tries. */
export async function reviveRuns(pool, start, log = console) {
  const { rows } = await pool.query(
    `UPDATE crm_transfer_runs SET status = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'error' ELSE 'queued' END, beat_at = now(),
        error = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN 'Работа несколько раз прервалась. Запустите её ещё раз' END,
        finished_at = CASE WHEN attempts >= ${MAX_ATTEMPTS} THEN now() END
      WHERE status IN ('queued', 'running') AND beat_at < now() - interval '${STALE}' RETURNING *`)
  for (const run of rows) if (run.status === 'queued') { log.warn?.({ run: run.id }, 'amo transfer: started again'); start(run) }
  return rows.length
}

class Stopped extends Error {}

/** Which amo manager is which employee, as one line to compare. */
async function matchedManagers(pool, tenantId, reader) {
  const users = []
  for await (const batch of pages(reader, '/api/v4/users', 'users')) users.push(...batch)
  return [...matchUsers(users, await amoEmployees(pool, tenantId))].map(([amo, id]) => `${amo}:${id}`).sort().join(' ')
}
const lastManagers = async (pool, tenantId) => (await pool.query(
  `SELECT result->>'managers' AS m FROM crm_transfer_runs WHERE tenant_id = $1 AND kind = 'import' AND status = 'done' ORDER BY finished_at DESC LIMIT 1`, [tenantId])).rows[0]?.m

/**
 * Does the work of one run: the body of scripts/amo-transfer.js.
 * @param amo  only for tests: a reader instead of the school's amoCRM
 */
export async function performRun(pool, runId, { amo = null, log = () => {} } = {}) {
  const { rows: [run] } = await pool.query(
    `UPDATE crm_transfer_runs SET status = 'running', attempts = attempts + 1, started_at = coalesce(started_at, now()), beat_at = now(), error = NULL
      WHERE id = $1 AND status = 'queued' RETURNING *`, [runId])
  if (!run) return null
  const tenantId = run.tenant_id
  let progress = {}
  let stopped = false
  const beat = async () => {
    const { rows: [r] } = await pool.query(
      `UPDATE crm_transfer_runs SET beat_at = now(), progress = $2 WHERE id = $1 AND status = 'running' RETURNING 1 AS ok`, [runId, progress])
    if (!r) stopped = true
  }
  const timer = setInterval(() => beat().catch(err => log(`beat failed: ${err.message}`)), BEAT_MS)
  const onProgress = (phase, n) => { progress = { phase, n }; if (stopped) throw new Stopped() }
  const check = async () => { if (stopped) throw new Stopped() }

  // the same lock the command line takes: one reader of a school's amoCRM at a time
  const lock = await pool.connect()
  let locked = false
  try {
    locked = (await lock.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [LAST_IMPORT(tenantId)])).rows[0].ok
    if (!locked) throw new Error('Импорт уже запущен на сервере. Дождитесь его окончания')
    const reader = amo || createAmoReader(await schoolAmo(tenantId), { check, log })
    let result
    let items = []
    if (run.kind === 'check') {
      ({ result, items } = await checkTransfer({ pool, tenantId, amo: reader, onProgress }))
    } else {
      assertTransferAllowed(await transferMode(pool, tenantId))
      const startedAt = new Date()
      const managers = await matchedManagers(pool, tenantId, reader)
      // amo doesn't mark deals as changed when a manager is matched here: then everything is read again
      const rematched = (await lastManagers(pool, tenantId)) ?? managers
      const since = run.whole || rematched !== managers ? null : await lastImportAt(pool, tenantId)
      result = { ...await importFromAmo({ pool, tenantId, amo: reader, since, log, onProgress }), since, managers }
      await rememberImport(pool, tenantId, startedAt) // overlapping with this run is harmless
    }
    await tx(pool, async (db) => {
      const { rows: [alive] } = await db.query(`SELECT 1 FROM crm_transfer_runs WHERE id = $1 AND status = 'running' FOR UPDATE`, [runId])
      if (!alive) return
      await saveItems(db, run, items)
      await db.query(`UPDATE crm_transfer_runs SET status = 'done', result = $2, progress = '{}', finished_at = now() WHERE id = $1`, [runId, result])
      await db.query(
        `DELETE FROM crm_transfer_runs WHERE tenant_id = $1 AND kind = $2 AND status NOT IN ('queued', 'running')
            AND id NOT IN (SELECT id FROM crm_transfer_runs WHERE tenant_id = $1 AND kind = $2 ORDER BY created_at DESC LIMIT ${KEEP_RUNS})`, [tenantId, run.kind])
    })
    return result
  } catch (err) {
    if (err instanceof Stopped) return null
    log(`failed: ${err.stack || err}`)
    await pool.query(`UPDATE crm_transfer_runs SET status = 'error', error = $2, finished_at = now() WHERE id = $1 AND status = 'running'`, [runId, readable(err)])
    return null
  } finally {
    clearInterval(timer)
    if (locked) await lock.query('SELECT pg_advisory_unlock(hashtext($1))', [LAST_IMPORT(tenantId)]).catch(() => {})
    lock.release()
  }
}

/** Our own messages are in Russian; anything else says nothing to the person and stays in the log. */
const readable = (err) => (/[а-яё]/i.test(err.message) ? err.message : 'Внутренняя ошибка. Подробности в журнале сервера')

const COLUMNS = { kind: 'text', name: 'text', amoLead: 'bigint', amoContact: 'bigint', leadId: 'uuid', contactId: 'uuid', studentId: 'text', inAmo: 'text', inCrm: 'text', side: 'text' }
const columnName = (key) => key.replace(/[A-Z]/g, c => `_${c.toLowerCase()}`)
async function saveItems(db, run, items) {
  await db.query('DELETE FROM crm_transfer_items WHERE run_id = $1', [run.id])
  const keys = Object.keys(COLUMNS)
  for (let i = 0; i < items.length; i += 2000) {
    const part = items.slice(i, i + 2000)
    await db.query(
      `INSERT INTO crm_transfer_items (run_id, tenant_id, ${keys.map(columnName).join(', ')})
       SELECT $1, $2, u.* FROM unnest(${keys.map((k, n) => `$${n + 3}::${COLUMNS[k]}[]`).join(', ')}) AS u`,
      [run.id, run.tenant_id, ...keys.map(k => part.map(item => (k === 'name' ? item.name || '' : item[k] ?? null)))])
  }
}

const TICK_MS = 60_000
export function startTransferTicker(pool, log) {
  const tick = () => reviveRuns(pool, run => launch(run, log), log).catch(err => log.error({ err }, 'amo transfer: tick failed'))
  setInterval(tick, TICK_MS).unref()
  setTimeout(tick, 10_000).unref()
}
