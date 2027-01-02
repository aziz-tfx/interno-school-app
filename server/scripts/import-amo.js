// Import amoCRM data into the CRM tables.
//
//   npm run import:amo -- --tenant=default                  everything (hours on a big account)
//   npm run import:amo -- --tenant=default --changed        only what changed since the last
//                                                           successful run (minutes)
//   npm run import:amo -- --tenant=default --since=2026-10-26
//   [--events-since=2025-01-01]  full run without stage history before that date
//
// One import per school at a time: a second one exits (Postgres advisory lock).
// The same transfer with progress and a report of differences: «Настройки CRM →
// Переход с amoCRM» on the site (src/crm/transfer/runs.js).
//
// Credentials come from tenant_integrations.<tenant>.data.amocrm (imported
// from Firestore by import:firestore — the same block the Vercel functions
// use), or from AMO_SUBDOMAIN + AMO_ACCESS_TOKEN env vars.
//
// Expired token: refreshed with the refresh token and saved to
// tenant_integrations — the copy the app (amo pages, AI agent) uses too, so
// nobody is left holding the invalidated old pair.
//
// Run import:firestore FIRST: leads are linked to employees (amoUserId) and
// students (by phone) that must already be in Postgres.

import { createPool } from '../src/db.js'
import { migrate } from '../src/migrate.js'
import { importFromAmo } from '../src/crm/amoImport.js'
import { createAmoReader, slowDown } from '../src/crm/transfer/amoReader.js'
import { assertTransferAllowed, LAST_IMPORT, lastImportAt, rememberImport, transferMode } from '../src/crm/transfer/mode.js'
import { schoolAmo } from '../src/crm/transfer/runs.js'
import { initTenantConfig } from '../src/vercel/_lib/tenantConfig.js'

const args = Object.fromEntries(process.argv.slice(2).map(a => a.replace(/^--/, '').split('=')))
const tenantId = args.tenant || 'default'

const pool = createPool(process.env.DATABASE_URL)
initTenantConfig(pool)

slowDown() // amo's limit is shared with the running server
const RUN_KEY = LAST_IMPORT(tenantId)

const lock = await pool.connect()
try {
  await migrate(pool, () => {})
  const { rows: [{ ok }] } = await lock.query('SELECT pg_try_advisory_lock(hashtext($1)) AS ok', [RUN_KEY])
  if (!ok) throw new Error('Импорт amoCRM для этой школы уже идёт — дождитесь его окончания (docker ps | grep api-run).')

  assertTransferAllowed(await transferMode(pool, tenantId))
  const cfg = await schoolAmo(tenantId)
  if (!cfg.subdomain || !cfg.accessToken) {
    throw new Error(`No amoCRM credentials for tenant "${tenantId}" (tenant_integrations or AMO_* env vars)`)
  }
  let since = args.since ? new Date(args.since) : null
  if (since && Number.isNaN(since.getTime())) throw new Error(`--since: не дата: ${args.since}`)
  if ('changed' in args) {
    since = await lastImportAt(pool, tenantId)
    if (!since) console.log('no earlier import found — importing everything')
  }
  const startedAt = new Date()
  console.log(`importing ${cfg.subdomain}.amocrm.ru → tenant ${tenantId}${since ? ` (changes since ${since.toISOString()})` : ''}`)
  const stats = await importFromAmo({
    pool, tenantId, amo: createAmoReader(cfg, { log: (m) => console.log(m) }), since, eventsSince: args['events-since'], log: (m) => console.log(m),
  })
  // remembered for the next --changed run; overlapping with this run is harmless (upserts)
  await rememberImport(pool, tenantId, startedAt)
  console.log('done', stats)
} catch (err) {
  console.error(err.message)
  process.exitCode = 1
} finally {
  lock.release()
  await pool.end()
}
