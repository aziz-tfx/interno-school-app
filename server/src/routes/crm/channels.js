// Settings of the chats: accounts and the school's Meta app. Owner and admin
// only. Keys go in and never come out.
//
//   GET    /api/crm/channels
//   POST   /api/crm/channels/telegram             { token, confirm }
//   PUT    /api/crm/channels/instagram/app        { appId, configId, secret }
//   POST   /api/crm/channels/instagram/login      { origin } → { url } of Meta's login window
//   PATCH  /api/crm/channels/:id                  { canSend, humanAgent }
//   POST   /api/crm/channels/:id/check
//   DELETE /api/crm/channels/:id                  disconnect; the chats stay

import { audit } from '../../lib/audit.js'
import { badRequest, notFound } from '../../lib/errors.js'
import { signToken } from '../../lib/secretBox.js'
import { isUuid } from '../../crm/leadQuery.js'
import { getChannel } from '../../crm/chats.js'
import { checkChannel, connectTelegram, disconnectChannel, instagramHook, instagramRedirect, metaApp, saveMetaApp } from '../../crm/channelSetup.js'
import { loginUrl } from '../../crm/channels/instagram.js'
import { crmGuards } from './guard.js'

const view = (c) => ({
  id: c.id, type: c.type, name: c.name, canSend: c.can_send, humanAgent: !!c.settings.humanAgent, status: c.status, lastError: c.last_error, lastErrorAt: c.last_error_at,
  lastInboundAt: c.last_inbound_at, checkedAt: c.checked_at, expiresAt: c.token_expires_at, createdAt: c.created_at,
})

export default async function crmChannelRoutes(app, { pool, config }) {
  const { owner } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId
  const enabled = (req) => { if (!req.crm.rules.chats.enabled) throw badRequest('Сначала включите «Чаты»') }
  const channel = async (req) => {
    const c = isUuid(req.params.id) ? await getChannel(pool, config, req.params.id) : null
    if (!c || c.tenant_id !== T(req) || c.status === 'off') throw notFound('Канал не найден')
    return c
  }
  const log = (req, action, c, description) =>
    audit(pool, T(req), req.user, { action, collection: 'crm_channels', documentId: c.id, after: { name: c.name, canSend: c.can_send }, description: `CRM: ${description} ${c.name}` })

  app.get('/api/crm/channels', owner, async (req) => {
    const { rows } = await pool.query(`SELECT * FROM crm_channels WHERE tenant_id = $1 AND status <> 'off' ORDER BY type, created_at`, [T(req)])
    const meta = await metaApp(pool, config, T(req))
    return {
      channels: rows.map(view),
      meta: {
        appId: meta?.appId || '', configId: meta?.configId || '', hasSecret: !!meta?.secret, verifyToken: meta?.verifyToken || null,
        ...(config.publicUrl && { webhookUrl: instagramHook(config, T(req)), redirectUrl: instagramRedirect(config) }),
      },
    }
  })

  app.post('/api/crm/channels/telegram', {
    ...owner, schema: { body: { type: 'object', required: ['token'], properties: { token: { type: 'string', maxLength: 200 }, confirm: { type: 'boolean' } } } },
  }, async (req) => {
    enabled(req)
    const out = await connectTelegram(pool, config, T(req), req.body, req.user.employeeId)
    if (out.needsConfirm) return out
    await log(req, 'create', out.channel, 'подключён Telegram-бот')
    return { channel: view(out.channel) }
  })

  app.put('/api/crm/channels/instagram/app', {
    ...owner,
    schema: { body: { type: 'object', required: ['appId', 'configId'], properties: {
      appId: { type: 'string', pattern: '^\\d{5,30}$' }, configId: { type: 'string', pattern: '^\\d{5,30}$' }, secret: { type: 'string', maxLength: 200 },
    } } },
  }, async (req) => {
    enabled(req)
    await saveMetaApp(pool, config, T(req), { appId: req.body.appId, configId: req.body.configId, secret: req.body.secret?.trim() }, req.user.employeeId)
    await audit(pool, T(req), req.user, { action: 'update', collection: 'crm_meta_apps', documentId: T(req), after: { appId: req.body.appId }, description: 'CRM: изменены данные приложения Meta' })
    return { ok: true }
  })

  app.post('/api/crm/channels/instagram/login', { ...owner, schema: { body: { type: 'object', required: ['origin'], properties: { origin: { type: 'string', maxLength: 200 } } } } }, async (req) => {
    enabled(req)
    const { origin } = req.body
    // only back to our own site, where the person came from
    if (!config.corsOrigins.some(o => (o instanceof RegExp ? o.test(origin) : o === origin)) && origin !== config.appUrl) throw badRequest('Неизвестный адрес сайта')
    const meta = await metaApp(pool, config, T(req))
    if (!meta?.secret) throw badRequest('Сначала сохраните данные приложения Meta')
    const state = signToken(config.jwtSecret, 'instagram-connect', { tenant: T(req), user: req.user.employeeId, back: origin }, 15 * 60_000)
    return { url: loginUrl(meta, { redirectUri: instagramRedirect(config), state }) }
  })

  app.patch('/api/crm/channels/:id', { ...owner, schema: { body: { type: 'object', properties: { canSend: { type: 'boolean' }, humanAgent: { type: 'boolean' } } } } }, async (req) => {
    const c = await channel(req)
    const { canSend, humanAgent } = req.body
    const { rows: [row] } = await pool.query(
      `UPDATE crm_channels SET can_send = coalesce($2, can_send), settings = CASE WHEN $3::boolean IS NULL THEN settings ELSE settings || jsonb_build_object('humanAgent', $3::boolean) END WHERE id = $1 RETURNING *`,
      [c.id, canSend ?? null, humanAgent ?? null])
    if (canSend !== undefined && canSend !== c.can_send) await log(req, 'update', row, canSend ? 'включена отправка в' : 'выключена отправка в')
    return view(row)
  })

  app.post('/api/crm/channels/:id/check', owner, async (req) => {
    const c = await channel(req)
    const result = await checkChannel(app.chats.deps, c)
    return { ...result, channel: view((await pool.query('SELECT * FROM crm_channels WHERE id = $1', [c.id])).rows[0]) }
  })

  app.delete('/api/crm/channels/:id', owner, async (req) => {
    const c = await channel(req)
    await disconnectChannel(pool, config, c, req.log)
    await log(req, 'delete', { ...c, can_send: false }, 'отключён канал')
    return { ok: true }
  })
}
