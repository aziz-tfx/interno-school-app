// What Meta and Telegram call, without a login. Each address checks its own
// proof; a message is stored and answered with 200 at once, and worked through
// in the background (crm/chatWorker.js) — slow answers make them switch us off.
//
//   GET  /api/channels/instagram/:tenantId   Meta checks the address (the verify word)
//   POST /api/channels/instagram/:tenantId   events, signed with the App Secret
//   GET  /api/channels/instagram/callback    the way back from Meta's login window
//   POST /api/channels/telegram/:channelId   updates of a bot (the secret header)
//   GET  /api/channels/files?t=…            a file for Instagram to take, one hour

import { createHmac } from 'node:crypto'
import { readStored, openFileUrl } from '../crm/chatFiles.js'
import { safeMime } from '../crm/channels/common.js'
import { storeEvent } from '../crm/chats.js'
import { connectInstagram, metaApp, telegramSecret } from '../crm/channelSetup.js'
import { EMPLOYEE_ACTIVE } from '../crm/plans.js'
import { loadRules } from '../crm/rules.js'
import { audit } from '../lib/audit.js'
import { readToken, sameText } from '../lib/secretBox.js'
import { forbidden, notFound } from '../lib/errors.js'
import { isUuid } from '../crm/leadQuery.js'

export default async function channelRoutes(app, { pool, config }) {
  // the signature is counted over the bytes as they came
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => done(null, body))
  const json = (buf) => { try { return JSON.parse(buf.toString('utf8')) } catch { return null } }

  app.get('/api/channels/instagram/:tenantId', async (req, reply) => {
    const meta = await metaApp(pool, config, String(req.params.tenantId))
    const q = req.query
    if (q['hub.mode'] !== 'subscribe' || !meta || !sameText(q['hub.verify_token'], meta.verifyToken)) throw forbidden('Неверное слово проверки')
    return reply.type('text/plain').send(String(q['hub.challenge'] || ''))
  })

  app.post('/api/channels/instagram/:tenantId', async (req) => {
    const tenantId = String(req.params.tenantId)
    const meta = await metaApp(pool, config, tenantId)
    const given = String(req.headers['x-hub-signature-256'] || '')
    if (!meta?.secret || !Buffer.isBuffer(req.body) || !sameText(given, `sha256=${createHmac('sha256', meta.secret).update(req.body).digest('hex')}`)) throw forbidden('Неверная подпись')
    const payload = json(req.body)
    if (payload?.object === 'instagram') {
      await storeEvent(pool, { tenantId, type: 'instagram', payload })
      app.chats.kick('events')
    }
    return { ok: true }
  })

  app.post('/api/channels/telegram/:channelId', async (req) => {
    const id = String(req.params.channelId)
    if (!isUuid(id) || !sameText(req.headers['x-telegram-bot-api-secret-token'], telegramSecret(config, id))) throw forbidden()
    const { rows: [c] } = await pool.query(`SELECT tenant_id FROM crm_channels WHERE id = $1 AND type = 'telegram' AND status <> 'off'`, [id])
    const payload = Buffer.isBuffer(req.body) ? json(req.body) : null
    if (c && payload) {
      await storeEvent(pool, { tenantId: c.tenant_id, channelId: id, type: 'telegram', payload })
      app.chats.kick('events')
    }
    return { ok: true }
  })

  // A person returns here from Meta with a one-time code; `state` is our own
  // signed note of who went there and from which page.
  app.get('/api/channels/instagram/callback', async (req, reply) => {
    const state = readToken(config.jwtSecret, 'instagram-connect', req.query.state)
    if (!state) throw forbidden('Ссылка устарела. Вернитесь в CRM и нажмите «Подключить Instagram» ещё раз')
    const back = (params) => reply.redirect(`${state.back}/crm/settings/channels?${new URLSearchParams(params)}`)
    const { rows: [e] } = await pool.query(
      `SELECT e.id, e.tenant_id, e.data->>'name' AS name, e.data->>'role' AS role FROM employees e WHERE e.id = $1 AND e.tenant_id = $2 AND ${EMPLOYEE_ACTIVE} AND e.data->>'role' IN ('owner', 'admin')`, [state.user, state.tenant])
    if (!e || !(await loadRules(pool, state.tenant)).chats.enabled) throw forbidden()
    if (!req.query.code) return back({ channelError: 'cancelled' })
    try {
      const list = await connectInstagram(pool, config, state.tenant, String(req.query.code), e.id)
      for (const c of list) {
        await audit(pool, state.tenant, { employeeId: e.id, name: e.name, role: e.role }, { action: 'create', collection: 'crm_channels', documentId: c.id, after: { name: c.name }, description: `CRM: подключён Instagram ${c.name}` })
      }
      return back({ connected: String(list.length) })
    } catch (err) {
      req.log.error({ err, tenantId: state.tenant }, 'chats: Instagram not connected')
      return back({ channelError: err.statusCode ? err.message : 'Не получилось подключить Instagram' })
    }
  })

  app.get('/api/channels/files', async (req, reply) => {
    const t = openFileUrl(config, req.query.t)
    if (!t) throw notFound('Ссылка устарела')
    const { rows: [f] } = await pool.query('SELECT name, mime FROM crm_files WHERE id = $1 AND tenant_id = $2 AND message_id IS NOT NULL', [t.f, t.t])
    const data = f && await readStored(config, t.t, t.f).catch(() => null)
    if (!data) throw notFound('Файл не найден')
    return reply.header('Content-Type', safeMime(f.mime)).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(data)
  })
}
