// One check or transfer started from «Настройки CRM → Переход с amoCRM».
// Launched by the server itself (src/crm/transfer/runs.js):
//   node scripts/amo-transfer.js <run id>

import { createPool } from '../src/db.js'
import { performRun } from '../src/crm/transfer/runs.js'
import { slowDown } from '../src/crm/transfer/amoReader.js'
import { initTenantConfig } from '../src/vercel/_lib/tenantConfig.js'

const pool = createPool(process.env.DATABASE_URL)
initTenantConfig(pool)
slowDown()
try {
  await performRun(pool, process.argv[2], { log: (m) => console.log(`amo transfer: ${m}`) })
} catch (err) {
  console.error('amo transfer:', err.message)
  process.exitCode = 1
} finally {
  await pool.end()
}
