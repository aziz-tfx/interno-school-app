// Builds the Fastify app. Kept separate from index.js so tests can create an
// app against a test database without opening a port.

import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import Fastify from 'fastify'
import cors from '@fastify/cors'
import helmet from '@fastify/helmet'
import jwt from '@fastify/jwt'
import rateLimit from '@fastify/rate-limit'
import { authenticate } from './auth.js'
import { HttpError } from './lib/errors.js'
import { createRealtime } from './realtime.js'
import { pruneTombstones } from './documents.js'
import { createAmoLive } from './amoLive.js'
import realtimeRoutes from './realtime.js'
import authRoutes from './routes/auth.js'
import collectionRoutes from './routes/collections.js'
import crmRoutes from './routes/crm/index.js'
import crmExtraRoutes from './routes/crm/extra.js'
import crmContactRoutes from './routes/crm/contacts.js'
import crmSettingsRoutes from './routes/crm/settings.js'
import crmEraseRoutes from './routes/crm/erase.js'
import crmAutomationRoutes from './routes/crm/automation.js'
import crmLessonRoutes from './routes/crm/lessons.js'
import crmTodayRoutes from './routes/crm/today.js'
import crmPaymentRoutes from './routes/crm/payments.js'
import crmTelephonyRoutes from './routes/crm/telephony.js'
import crmReportRoutes from './routes/crm/reports.js'
import crmTransferRoutes from './routes/crm/transfer.js'
import pbxRoutes from './routes/pbx.js'
import ownPbxRoutes from './routes/ownPbx.js'
import crmPhoneRoutes from './routes/crm/phone.js'
import crmPhoneSetupRoutes from './routes/crm/phoneSetup.js'
import { createPoker, initOwnPbx } from './crm/pbx/own.js'
import { createCallCatcher } from './crm/telephony.js'
import crmChatRoutes from './routes/crm/chats.js'
import crmChannelRoutes from './routes/crm/channels.js'
import channelRoutes from './routes/channels.js'
import publicRoutes from './routes/public.js'
import telegramRoutes from './routes/telegram.js'
import adminRoutes from './routes/admin.js'
import workdayRoutes from './routes/workday.js'
import vercelRoutes from './routes/vercel.js'
import scheduleSheetRoutes from './routes/scheduleSheet.js'
import timeclockRoutes from './routes/timeclock.js'
import { createChatWorker } from './crm/chatWorker.js'
import { initTenantConfig } from './vercel/_lib/tenantConfig.js'
import { sendTelegram, setTelegramWebhook, setTelegramMenuButton } from './telegram.js'

// telegram: injectable so tests don't call the real Bot API
// launchTransfer: likewise, so tests don't start processes that read amoCRM
export async function buildApp({ config, pool, launchTransfer, telegram = { send: sendTelegram, setWebhook: setTelegramWebhook, setMenuButton: setTelegramMenuButton } }) {
  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: true, // behind Caddy: real client IP for rate limits
    bodyLimit: 2 * 1024 * 1024,
  })

  await app.register(helmet, { contentSecurityPolicy: false }) // JSON API, no HTML
  await app.register(cors, {
    origin: config.corsOrigins.length ? config.corsOrigins : false,
    credentials: false,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    // The app is on another origin, so the browser asks permission (OPTIONS)
    // before every call with a login token. Without this it asked again each
    // 5 seconds — two round trips for almost every request.
    maxAge: 86400,
  })
  // Per IP — a whole office sits behind one NAT address, so keep it generous.
  await app.register(rateLimit, { global: true, max: 3000, timeWindow: '1 minute' })
  await app.register(jwt, { secret: config.jwtSecret })
  app.decorate('authenticate', authenticate(pool))
  app.decorateRequest('crm', null) // { rules, scope } — routes/crm/guard.js

  // 4xx: the message is meant for the user. 5xx: log it, show nothing internal —
  // but our own HttpError (an outside service is away) says what a person may read.
  app.setErrorHandler((err, req, reply) => {
    const status = err.statusCode || 500
    if (status >= 500) {
      req.log.error({ err }, 'request failed')
      return reply.code(status).send({ error: err instanceof HttpError ? err.message : 'Внутренняя ошибка сервера' })
    }
    return reply.code(status).send({ error: err.message })
  })

  const realtime = createRealtime({ databaseUrl: config.databaseUrl, pool, log: app.log })
  app.decorate('realtime', realtime)
  app.addHook('onReady', () => realtime.start())
  app.addHook('preClose', () => realtime.stop()) // open SSE streams would block close()

  // Incremental sync keeps a note of deleted documents; old ones can go.
  const prune = () => pruneTombstones(pool).catch(err => app.log.error({ err }, 'pruning tombstones failed'))
  const pruneTimer = setInterval(prune, 24 * 3600_000)
  pruneTimer.unref()
  app.addHook('onReady', prune)
  app.addHook('onClose', () => clearInterval(pruneTimer))

  // Also what deploy/autodeploy.sh last did and the public key to encrypt
  // keys for this server with — so both can be checked from outside.
  app.get('/api/health', async () => {
    await pool.query('SELECT 1')
    const [deploy, opsKey, diag] = await Promise.all([
      readFile(join(config.stateDir, 'deploy.json'), 'utf8').then(JSON.parse).catch(() => undefined),
      readFile(join(config.stateDir, 'ops-key.pub.pem'), 'utf8').catch(() => undefined),
      // written by a deploy/ops task: only set/not set, statuses and counts
      readFile(join(config.stateDir, 'diag.json'), 'utf8').then(JSON.parse).catch(() => undefined),
    ])
    return { ok: true, deploy, opsKey, diag }
  })

  initTenantConfig(pool) // the former Vercel functions read settings and documents through it
  const amoLive = createAmoLive({ pool })
  app.addHook('onClose', () => amoLive.stop())
  // chats in the background; index.js starts its timers, here only what a request wakes
  app.decorate('chats', createChatWorker({ pool, config, log: app.log, telegram }))
  app.addHook('onClose', () => app.chats.stop())
  // when a call ends, its result is fetched from the telephony's history
  app.decorate('calls', createCallCatcher({ pool, log: app.log }))
  app.addHook('onClose', () => app.calls.stop())
  // the school's own telephony learns at once who is on the line and what the owner changed
  initOwnPbx(config)
  app.decorate('ownPbx', createPoker({ pool, log: app.log }))
  const unwatch = realtime.watch((evt) => { if (['crm_agent_status', 'crm_pbx', 'employees', 'branches'].includes(evt.table)) app.ownPbx.poke(evt.tenant) })
  app.addHook('onClose', () => { unwatch(); app.ownPbx.stop() })
  const deps = { pool, config, realtime, telegram, amoLive }
  await app.register(authRoutes, deps)
  await app.register(collectionRoutes, deps)
  await app.register(realtimeRoutes, deps)
  await app.register(crmRoutes, deps)
  await app.register(crmExtraRoutes, deps)
  await app.register(crmContactRoutes, deps)
  await app.register(crmSettingsRoutes, deps)
  await app.register(crmEraseRoutes, deps)
  await app.register(crmTodayRoutes, deps)
  await app.register(crmPaymentRoutes, deps)
  await app.register(crmAutomationRoutes, deps)
  await app.register(crmLessonRoutes, deps)
  await app.register(crmTelephonyRoutes, deps)
  await app.register(crmReportRoutes, deps)
  await app.register(crmTransferRoutes, { ...deps, launchTransfer })
  await app.register(crmChatRoutes, deps)
  await app.register(crmChannelRoutes, deps)
  await app.register(channelRoutes, deps)
  await app.register(pbxRoutes, deps)
  await app.register(ownPbxRoutes, deps)
  await app.register(crmPhoneRoutes, deps)
  await app.register(crmPhoneSetupRoutes, deps)
  await app.register(publicRoutes, deps)
  await app.register(telegramRoutes, deps)
  await app.register(adminRoutes, deps)
  await app.register(workdayRoutes, deps)
  await app.register(vercelRoutes, deps)
  await app.register(scheduleSheetRoutes, deps)
  await app.register(timeclockRoutes, deps)

  return app
}
