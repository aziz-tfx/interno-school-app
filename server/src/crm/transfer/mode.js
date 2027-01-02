// Where the school works while it moves from amoCRM (docs/ТЗ_CRM.md, 16):
//
//   amo    in amoCRM; the CRM is its copy, every transfer brings amo's state
//   pilot  the chosen branches work in the CRM: a transfer brings their new
//          deals but doesn't touch the ones already here
//   crm    everybody in the CRM: nothing is transferred from amo any more
//
// Kept with the other switches (crm/rules.js, key `transfer`). It changes no
// integration: Instagram, Telegram, telephony and the site are switched by the
// owner, docs/crm-switch.md.

import { HttpError } from '../../lib/errors.js'
import { branchKey } from '../../../shared/branchMatch.js'
import { loadRules } from '../rules.js'

export const MODES = ['amo', 'pilot', 'crm']
export const LAST_IMPORT = (tenantId) => `amo-import:${tenantId}`

export function modeOf(rules) {
  const { mode = 'amo', branches = [], since = null } = rules.transfer.params
  return { mode, branches: mode === 'pilot' ? branches : [], since }
}

export const transferMode = async (db, tenantId) => modeOf(await loadRules(db, tenantId))

export function assertTransferAllowed({ mode }) {
  if (mode === 'crm') throw new HttpError(409, 'Школа уже работает в CRM: перенос из amoCRM вернул бы старые данные поверх новых')
}

/** (deal's branch, manager's branch) → does the deal belong to the pilot? */
export async function pilotCheck(db, tenantId, { mode, branches }) {
  if (mode !== 'pilot' || !branches.length) return () => false
  const { rows } = await db.query(`SELECT id, data->>'name' AS name, data->>'slug' AS slug FROM branches WHERE tenant_id = $1`, [tenantId])
  const pilot = new Set(branches.map(b => branchKey(b, rows)))
  // every branch is in: deals nobody has given a branch yet are worked on here too
  if (rows.every(b => pilot.has(branchKey(b.id, rows)))) return () => true
  return (branch, managerBranch) => { const ref = branch || managerBranch; return !!ref && pilot.has(branchKey(ref, rows)) }
}

/** When the last successful transfer began; runs older than this record — a day before the newest change it brought. */
export async function lastImportAt(db, tenantId) {
  const { rows: [run] } = await db.query('SELECT last_date FROM scheduled_runs WHERE name = $1', [LAST_IMPORT(tenantId)])
  if (run) return new Date(run.last_date)
  const { rows: [r] } = await db.query('SELECT max(stage_changed_at) AS at FROM crm_leads WHERE tenant_id = $1 AND amo_id IS NOT NULL', [tenantId])
  return r?.at ? new Date(r.at.getTime() - 86_400_000) : null
}

export const rememberImport = (db, tenantId, at) => db.query(
  `INSERT INTO scheduled_runs (name, last_date) VALUES ($1, $2)
   ON CONFLICT (name) DO UPDATE SET last_date = EXCLUDED.last_date, ran_at = now()`, [LAST_IMPORT(tenantId), at.toISOString()])
