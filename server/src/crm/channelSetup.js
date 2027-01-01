// Connecting Instagram and Telegram, and watching that they stay connected.

import { randomBytes } from 'node:crypto'
import { badRequest, HttpError } from '../lib/errors.js'
import { hmac, open, seal } from '../lib/secretBox.js'
import { loadTelegramConfig, sendTelegram } from '../telegram.js'
import { notify } from './notices.js'
import { EMPLOYEE_ACTIVE } from './plans.js'
import { ChannelError } from './channels/common.js'
import * as telegram from './channels/telegram.js'
import * as instagram from './channels/instagram.js'
import { ADAPTERS } from './chats.js'

const DAY = 86_400_000
const RENEW_BEFORE = 20 * DAY
const WARN_BEFORE = 7 * DAY

// ─── Addresses ───────────────────────────────────────────────────────────

const api = (config) => {
  if (!config.publicUrl) throw badRequest('На сервере не задан API_DOMAIN')
  return config.publicUrl
}
export const telegramHook = (config, channelId) => `${api(config)}/api/channels/telegram/${channelId}`
export const telegramSecret = (config, channelId) => hmac(config.jwtSecret, `telegram-channel:${channelId}`).slice(0, 48)
export const instagramHook = (config, tenantId) => `${api(config)}/api/channels/instagram/${encodeURIComponent(tenantId)}`
export const instagramRedirect = (config) => `${api(config)}/api/channels/instagram/callback`

// ─── The school's Meta app ───────────────────────────────────────────────

export async function metaApp(db, config, tenantId) {
  const { rows: [r] } = await db.query('SELECT * FROM crm_meta_apps WHERE tenant_id = $1', [tenantId])
  return r ? { appId: r.app_id, configId: r.config_id, secret: open(config.jwtSecret, r.secret), verifyToken: r.verify_token } : null
}

export async function saveMetaApp(db, config, tenantId, { appId, configId, secret }, userId) {
  const now = await metaApp(db, config, tenantId)
  const key = secret || now?.secret
  if (!key) throw badRequest('Укажите App Secret')
  await db.query(
    `INSERT INTO crm_meta_apps (tenant_id, app_id, config_id, secret, verify_token, updated_by) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id) DO UPDATE SET app_id = EXCLUDED.app_id, config_id = EXCLUDED.config_id, secret = EXCLUDED.secret, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [tenantId, appId, configId, seal(config.jwtSecret, key), now?.verifyToken || randomBytes(16).toString('hex'), userId])
}

// ─── Connecting ──────────────────────────────────────────────────────────

/** Saves a channel, or brings back one that was connected before with its chats. */
async function saveChannel(db, config, tenantId, { type, externalId, name, creds, expiresAt = null, canSend = null }, userId) {
  const { rows: [busy] } = await db.query(
    `SELECT 1 FROM crm_channels WHERE type = $1 AND external_id = $2 AND tenant_id <> $3 AND status <> 'off'`, [type, externalId, tenantId])
  if (busy) throw new HttpError(409, 'Этот аккаунт уже подключён в другой школе')
  const { rows: [c] } = await db.query(
    `INSERT INTO crm_channels (tenant_id, type, external_id, name, credentials, token_expires_at, can_send, created_by, checked_at)
     VALUES ($1, $2, $3, $4, $5, $6, coalesce($7, false), $8, now())
     ON CONFLICT (tenant_id, type, external_id) DO UPDATE SET name = EXCLUDED.name, credentials = EXCLUDED.credentials, token_expires_at = EXCLUDED.token_expires_at,
       can_send = coalesce($7, crm_channels.can_send AND crm_channels.status <> 'off'), status = 'ok', settings = crm_channels.settings - 'taken', last_error = NULL, last_error_at = NULL, checked_at = now()
     RETURNING *`, [tenantId, type, externalId, name, seal(config.jwtSecret, creds), expiresAt, canSend, userId])
  await wakeAgent(db, c.id)
  return c
}

/** The channel works again: the agent looks at who has been waiting; whether it may answer, mayAnswer() decides. */
const wakeAgent = (db, channelId) => db.query(
  `UPDATE crm_conversations SET ai_due_at = now(), ai_attempts = 0 WHERE channel_id = $1 AND mode = 'ai' AND waiting_since > now() - interval '3 days' AND ai_due_at IS NULL`, [channelId])

/**
 * Take a bot's messages here. If another program (amoCRM) gets them now, says
 * so first: { needsConfirm, host } — connecting will take them from it.
 */
export async function connectTelegram(db, config, tenantId, { token, confirm = false }, userId) {
  token = String(token || '').trim()
  if (!/^\d+:[\w-]{20,}$/.test(token)) throw badRequest('Это не похоже на ключ бота. Его выдаёт @BotFather')
  const id = token.split(':')[0]
  const student = await loadTelegramConfig(db, tenantId)
  if (String(student.botToken || '').split(':')[0] === id) {
    throw badRequest('Это бот для учеников: через него идут уведомления и вход. Для чатов нужен отдельный бот')
  }
  let me, hook
  try { [me, hook] = [await telegram.identify(token), await telegram.webhookInfo(token)] } catch (err) { throw told(err) }
  let host = ''
  try { host = hook.url ? new URL(hook.url).host : '' } catch { /* not an address */ }
  if (host && host !== new URL(api(config)).host && !confirm) return { needsConfirm: true, name: me.name, host }
  // nobody else gets the bot's messages from now on, so it may answer
  const channel = await saveChannel(db, config, tenantId, { type: 'telegram', externalId: me.externalId, name: me.name, creds: { token }, canSend: true }, userId)
  try {
    await telegram.connect(token, { url: telegramHook(config, channel.id), secret: telegramSecret(config, channel.id) })
  } catch (err) { throw told(err) }
  return { channel }
}

/** After the login window: every account the key was given for. Returns the channels. */
export async function connectInstagram(db, config, tenantId, code, userId) {
  const app = await metaApp(db, config, tenantId)
  if (!app?.secret) throw badRequest('Сначала сохраните данные приложения Meta')
  try {
    const { token, expiresAt } = await instagram.exchangeCode(app, { code, redirectUri: instagramRedirect(config) })
    const list = await instagram.accounts(token)
    if (!list.length) throw badRequest('Meta не передала ни одного аккаунта Instagram. Повторите вход и отметьте аккаунт школы')
    const out = []
    for (const a of list) {
      await instagram.subscribe(token, a.id)
      // can_send stays off: amoCRM may still be answering in this account
      out.push(await saveChannel(db, config, tenantId, { type: 'instagram', externalId: a.id, name: `@${a.username}`, creds: { token }, expiresAt }, userId))
    }
    return out
  } catch (err) { throw told(err) }
}

/** A channel's refusal in words for the person at the settings. */
const told = (err) => (err instanceof ChannelError ? badRequest(err.code === 'token' ? 'Ключ не подходит: проверьте, что он скопирован целиком' : `Не получилось: ${err.detail}`) : err)

export async function disconnectChannel(db, config, channel, log) {
  await ADAPTERS[channel.type].disconnect(channel, { url: channel.type === 'telegram' ? telegramHook(config, channel.id) : null }).catch(err => log?.warn({ err: err.message, channelId: channel.id }, 'chats: disconnecting'))
  await db.query(`UPDATE crm_channels SET status = 'off', can_send = false, credentials = NULL WHERE id = $1`, [channel.id])
}

// ─── Watching ────────────────────────────────────────────────────────────

/**
 * Checks the key, renews one with a term, and tells the owner when the channel
 * stops working. `failure` — a refusal that has already come from the channel.
 * Returns { ok, error }.
 */
export async function checkChannel(deps, channel, { failure = null } = {}) {
  const { pool, config, log } = deps
  let err = failure
  let name = channel.name
  if (!err) {
    try {
      if (!channel.creds.token) throw new ChannelError('auth', 'token', 'ключ не читается')
      channel = await renewIfDue(deps, channel)
      name = (await ADAPTERS[channel.type].check(channel, { url: channel.type === 'telegram' ? telegramHook(config, channel.id) : null })).name || name
    } catch (e) {
      err = e instanceof ChannelError ? e : new ChannelError('retry', 'network', e.message)
      if (e !== err) log?.error({ err: e, channelId: channel.id }, 'chats: check failed')
    }
  }
  if (!err) {
    const { rows: [was] } = await pool.query(
      `UPDATE crm_channels c SET status = 'ok', name = $2, last_error = NULL, settings = c.settings - 'taken', checked_at = now()
         FROM (SELECT id, status FROM crm_channels WHERE id = $1 FOR UPDATE) old WHERE c.id = old.id AND old.status <> 'off' RETURNING old.status`, [channel.id, name])
    if (was?.status === 'error') await wakeAgent(pool, channel.id)
    return { ok: true }
  }
  // no answer once is not a broken channel
  const broken = err.kind === 'auth'
  const { rows: [was] } = await pool.query(
    `UPDATE crm_channels c SET status = CASE WHEN $3 THEN 'error' ELSE c.status END, last_error = $2, last_error_at = now(), checked_at = now(),
            settings = CASE WHEN $4 THEN c.settings || '{"taken": true}' ELSE c.settings END
       FROM (SELECT id, status FROM crm_channels WHERE id = $1 FOR UPDATE) old WHERE c.id = old.id AND old.status <> 'off' RETURNING old.status`, [channel.id, err.detail, broken, err.code === 'taken'])
  if (broken && was?.status === 'ok') {
    await tellOwners(deps, channel, { type: 'channel_error', key: `channel:${channel.id}:${Date.now()}`,
      text: `⚠️ <b>${LABEL[channel.type]} ${esc(channel.name)} отключился от CRM</b>\nСообщения клиентов не приходят и не уходят. Откройте CRM → «Настройки CRM» → «Каналы» и подключите заново.\n<code>${esc(err.detail)}</code>` })
  }
  return { ok: false, error: err.detail }
}

const LABEL = { instagram: 'Instagram', telegram: 'Telegram-бот' }
const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

async function renewIfDue(deps, channel) {
  const { pool, config, log } = deps
  const left = channel.token_expires_at ? new Date(channel.token_expires_at) - Date.now() : Infinity
  if (channel.type !== 'instagram' || left > RENEW_BEFORE) return channel
  try {
    const { token, expiresAt } = await instagram.renew(await metaApp(pool, config, channel.tenant_id), channel.creds.token)
    await pool.query('UPDATE crm_channels SET credentials = $2, token_expires_at = $3 WHERE id = $1', [channel.id, seal(config.jwtSecret, { token }), expiresAt])
    return { ...channel, creds: { token }, token_expires_at: expiresAt }
  } catch (err) {
    log?.warn({ err: err.message, channelId: channel.id }, 'chats: key not renewed')
    if (left < WARN_BEFORE) {
      const day = new Date(channel.token_expires_at).toLocaleDateString('ru-RU', { timeZone: 'Asia/Tashkent', day: 'numeric', month: 'long' })
      await tellOwners(deps, channel, { type: 'channel_expires', key: `channel-expires:${channel.id}:${new Date(channel.token_expires_at).toISOString().slice(0, 10)}`, data: { until: channel.token_expires_at },
        text: `⏳ <b>Ключ ${LABEL[channel.type]} ${esc(channel.name)} перестанет работать ${day}</b>\nПродлить его сам сервер не смог. Подключите аккаунт заново: CRM → «Настройки CRM» → «Каналы».` })
    }
    return channel
  }
}

/** The bell of owners and admins, and the school's Telegram where the agent's errors go. Said once per key. */
async function tellOwners({ pool, telegram: bot }, channel, { type, key, text, data = {} }) {
  const { rows } = await pool.query(
    `SELECT e.id FROM employees e WHERE e.tenant_id = $1 AND ${EMPLOYEE_ACTIVE} AND e.data->>'role' IN ('owner', 'admin')`, [channel.tenant_id])
  let fresh = false
  for (const { id } of rows) fresh = await notify(pool, channel.tenant_id, id, { type, key, data: { title: `${LABEL[channel.type]} ${channel.name}`, ...data } }) || fresh
  if (!fresh) return
  const { rows: [cfg] } = await pool.query(`SELECT data->'aiAgent' AS agent FROM tenant_integrations WHERE id = $1`, [channel.tenant_id])
  const tg = await loadTelegramConfig(pool, channel.tenant_id)
  const chat = cfg?.agent?.errorChatId || cfg?.agent?.notifyChatId || tg.chats.tashkent
  if (tg.botToken && chat) await (bot?.send || sendTelegram)(tg.botToken, chat, text)
}
