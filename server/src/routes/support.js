// Support bot (src/support/bot.js):
//
//   POST   /api/support/webhook?tenantId=   updates from Telegram
//   GET    /api/support/settings            state for «Интеграции → Бот поддержки»
//   PUT    /api/support/settings { botToken }  check the token and connect the bot
//   DELETE /api/support/settings            disconnect it (conversations are kept)
//
// Settings are for the school's owner / admin. The token goes in and never
// comes back out.

import { isAdmin } from '../collections.js'
import { forbidden, badRequest } from '../lib/errors.js'
import { newDocId } from '../lib/ids.js'
import { loadTelegramConfig, webhookSecret } from '../telegram.js'
import { createBotApi } from '../support/botApi.js'

export default async function supportRoutes(app, { pool, config, botApi, support }) {
  const secretFor = (tenantId) => webhookSecret(config.jwtSecret, `support:${tenantId}`)

  app.post('/api/support/webhook', async (req, reply) => {
    const tenantId = String(req.query.tenantId || 'default')
    if (req.headers['x-telegram-bot-api-secret-token'] !== secretFor(tenantId)) {
      return reply.code(401).send({ error: 'unauthorized' })
    }
    await support.receive(tenantId, req.body)
    return { ok: true }
  })

  const adminOnly = {
    preHandler: [app.authenticate, async (req) => { if (!isAdmin(req.user)) throw forbidden() }],
  }
  const loadBot = async (tenantId) =>
    (await pool.query('SELECT * FROM support_bots WHERE tenant_id = $1', [tenantId])).rows[0]

  async function state(tenantId) {
    const bot = await loadBot(tenantId)
    if (!bot?.bot_token) return { connected: false }
    const { rows: groups } = await pool.query('SELECT title FROM support_groups WHERE tenant_id = $1 ORDER BY title', [tenantId])
    return {
      connected: true,
      botUsername: bot.bot_username,
      staffChat: bot.staff_chat_id ? { title: bot.staff_chat_title } : null,
      connectCode: bot.connect_code,
      groups: groups.map(g => g.title),
    }
  }

  app.get('/api/support/settings', adminOnly, (req) => state(req.user.tenantId))

  app.put('/api/support/settings', {
    ...adminOnly,
    schema: {
      body: { type: 'object', required: ['botToken'], properties: { botToken: { type: 'string', maxLength: 200 } } },
    },
  }, async (req) => {
    if (!config.publicUrl) throw badRequest('На сервере не задан API_DOMAIN')
    const { tenantId } = req.user
    const botToken = req.body.botToken.trim()
    if (!/^\d+:[\w-]+$/.test(botToken)) throw badRequest('Это не похоже на токен бота. Скопируйте его из @BotFather целиком.')
    // One bot has one webhook: this would silently cut the main bot off
    if (botToken === (await loadTelegramConfig(pool, tenantId)).botToken) {
      throw badRequest('Это токен основного бота школы. Создайте для поддержки отдельного бота в @BotFather.')
    }
    const { rows: [taken] } = await pool.query('SELECT 1 FROM support_bots WHERE bot_token = $1 AND tenant_id <> $2', [botToken, tenantId])
    if (taken) throw badRequest('Этот бот уже подключён к другой школе')

    const api = createBotApi(botApi, botToken)
    const me = await api('getMe')
    if (!me.ok) throw badRequest(`Telegram: ${me.description || 'неверный токен'}`)

    // Saved before the webhook is set: the first update may arrive at once
    const before = await loadBot(tenantId)
    if (before && before.bot_username !== me.result.username) {
      // another bot numbers its updates and private messages anew
      await pool.query('DELETE FROM support_updates WHERE tenant_id = $1', [tenantId])
      await pool.query('UPDATE support_messages SET client_message_id = NULL WHERE tenant_id = $1', [tenantId])
    }
    await pool.query(
      `INSERT INTO support_bots (tenant_id, bot_token, bot_username, connect_code) VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id) DO UPDATE SET bot_token = excluded.bot_token, bot_username = excluded.bot_username`,
      [tenantId, botToken, me.result.username, newDocId()])
    const hook = await api('setWebhook', {
      url: `${config.publicUrl}/api/support/webhook?tenantId=${encodeURIComponent(tenantId)}`,
      secret_token: secretFor(tenantId),
      allowed_updates: ['message', 'callback_query', 'my_chat_member'],
    })
    if (!hook.ok) {
      await pool.query('UPDATE support_bots SET bot_token = $2, bot_username = $3 WHERE tenant_id = $1',
        [tenantId, before?.bot_token ?? null, before?.bot_username ?? null])
      throw badRequest(`Telegram: ${hook.description || 'не удалось подключить бота'}`)
    }
    if (before?.bot_token && before.bot_username !== me.result.username) await createBotApi(botApi, before.bot_token)('deleteWebhook')
    await api('setMyCommands', {
      scope: { type: 'all_private_chats' },
      commands: [{ command: 'start', description: 'Меню / Menyu' }, { command: 'lang', description: 'Язык / Til' }],
    })
    await api('setMyCommands', {
      scope: { type: 'all_group_chats' },
      commands: [{ command: 'help', description: 'Поддержка / Yordam' }],
    })
    return state(tenantId)
  })

  app.delete('/api/support/settings', adminOnly, async (req) => {
    const bot = await loadBot(req.user.tenantId)
    if (bot?.bot_token) {
      const res = await createBotApi(botApi, bot.bot_token)('deleteWebhook')
      // a revoked token can't be used by anyone, so there is nothing to detach
      if (!res.ok && !/unauthorized|not found/i.test(res.description)) throw badRequest(`Telegram: ${res.description || 'не удалось отключить бота'}`)
      await pool.query('UPDATE support_bots SET bot_token = NULL WHERE tenant_id = $1', [req.user.tenantId])
    }
    return state(req.user.tenantId)
  })
}
