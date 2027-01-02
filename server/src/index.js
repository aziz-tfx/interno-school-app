import { loadConfig } from './config.js'
import { createPool } from './db.js'
import { migrate } from './migrate.js'
import { buildApp } from './app.js'
import { startAutomationScheduler, claimDailyRun, tashkentClock } from './automations.js'
import { loadTelegramConfig, sendTelegram } from './telegram.js'
import { runFollowUps, runAgentHealthChecks } from './vercel/_lib/aiAgent.js'
import { startAmoMirror } from './vercel/_lib/amoMirror.js'
import { resolvePayme } from './vercel/_lib/tenantConfig.js'
import { syncAllCalls } from './crm/telephony.js'
import { startOutboxWorker } from './crm/outbox.js'
import { startPlansScheduler } from './crm/plansDaily.js'
import { startRulesScheduler } from './crm/watch.js'
import { startTransferTicker } from './crm/transfer/runs.js'
import { pullAllDevices } from './routes/timeclock.js'

// A background job (amoCRM mirror, AI agent sweep, calls sync…) whose promise
// fails without a .catch would otherwise end the process — taking the whole
// API, every school and every open tab down with it. Log it and keep serving.
process.on('unhandledRejection', (err) => {
  console.error('unhandled rejection:', err?.stack || err)
})

const config = loadConfig()
const pool = createPool(config.databaseUrl)

// Migrations run on every start, so a deploy is just "pull + restart".
await migrate(pool, (msg) => console.log(msg))

const app = await buildApp({ config, pool })

const reminders = config.automations ? {
  send: sendTelegram,
  loadTelegram: (tenantId) => loadTelegramConfig(pool, tenantId),
  loadPayme: (tenantId) => resolvePayme({ query: { tenantId } }),
} : null
if (reminders) {
  startAutomationScheduler(pool, reminders, app.log)
  app.log.info('daily automations: on (14:00 Asia/Tashkent)')
}

// AI sales agent: answer clients whose reply failed and nudge those who went
// silent. Each due conversation is claimed, so overlaps are harmless. Runs
// from the start (the agent lives only here now), so a restart — e.g. with a
// new amoCRM key — doesn't wait for the next client message to catch up.
const agentSweep = () => runFollowUps().catch((err) => app.log.error({ err }, 'AI agent follow-ups failed'))
setTimeout(agentSweep, 30_000).unref()
setInterval(agentSweep, 5 * 60_000).unref()

// AI agent self-check: amoCRM key (and its expiry), OpenAI and the model.
// Daily at 10:00 Tashkent (once, whatever the restarts) with key-expiry
// reminders; and 2 minutes after every start (a deploy, new keys) — that one
// only speaks up when something is broken.
setTimeout(() => {
  runAgentHealthChecks({ warnings: false }).catch((err) => app.log.error({ err }, 'AI agent health check failed'))
}, 2 * 60_000).unref()
setInterval(async () => {
  const { date, hour } = tashkentClock()
  if (hour < 10) return
  try {
    if (!(await claimDailyRun(pool, 'agent-health', date))) return
    const results = await runAgentHealthChecks()
    app.log.info({ results }, 'AI agent daily health check')
  } catch (err) {
    app.log.error({ err }, 'AI agent daily health check failed')
  }
}, 60_000).unref()

// amoCRM reports read a local copy that this keeps in step (amoMirror.js)
startAmoMirror(app.log)

// OnlinePBX calls into the CRM timeline (schools without OnlinePBX are skipped)
let syncingCalls = false
setInterval(async () => {
  if (syncingCalls) return
  syncingCalls = true
  try { await syncAllCalls(pool, app.log) } finally { syncingCalls = false }
}, 5 * 60_000).unref()

// Payments move CRM deals: «Бронь», «Успешно» and back (crm/outbox.js)
startOutboxWorker(pool, app.log)
// Payment schedules: what a new day changes, reminders to students (crm/plansDaily.js)
startPlansScheduler(pool, reminders, app.log)
// Distribution, no answer, lessons, returns, stuck deals (crm/watch.js)
startRulesScheduler(pool, reminders, app.log)

// A check or transfer from amoCRM cut short by a restart goes on (crm/transfer/runs.js)
startTransferTicker(pool, app.log)

// Instagram and Telegram chats: what came in, answers, the agent (crm/chatWorker.js)
app.chats.start()

// Face terminals the server can reach: fetch recognitions the push missed
// (office internet down, server restarting). Terminals without an address
// rely on the push alone.
let pullingTerminals = false
setInterval(async () => {
  if (pullingTerminals) return
  pullingTerminals = true
  try { await pullAllDevices(pool, app.log) } catch (err) {
    app.log.error({ err }, 'timeclock: terminal catch-up failed')
  } finally { pullingTerminals = false }
}, 10 * 60_000).unref()

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await app.close()
    await pool.end()
    process.exit(0)
  })
}

await app.listen({ port: config.port, host: config.host })
