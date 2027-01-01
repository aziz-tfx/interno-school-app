// «Своя АТС» in the settings — the owner and the administrator only:
//
//   GET    /api/crm/phone/setup           { connected, url, seenAt, config, staff, health }
//   POST   /api/crm/phone/setup/connect   { url } → { code } for the installer, shown once; the old one stops
//   PATCH  /api/crm/phone/setup           numbers, people, limits…: shared/pbxConfig.js
//   DELETE /api/crm/phone/setup           forget the server; the rule must be off
//   GET    /api/crm/phone/setup/health    is the server well, who is registered, what was spent today
//   GET | PUT | DELETE /api/crm/phone/setup/sounds/:slot   greeting, music…; PUT — the file itself

import { randomBytes } from 'node:crypto'
import { tx } from '../../db.js'
import { audit } from '../../lib/audit.js'
import { badRequest, HttpError, notFound } from '../../lib/errors.js'
import { PBX_DEFAULTS, patchPbxConfig, SOUND_SLOTS } from '../../../shared/pbxConfig.js'
import { CRM_ROLES } from '../../crm/access.js'
import { callPbx, connectionCode, ownPbx, ownPbxOn, sealSecret } from '../../crm/pbx/own.js'
import { PbxError } from '../../crm/pbx/onlinepbx.js'
import { EMPLOYEE_ACTIVE } from '../../crm/plans.js'
import { crmGuards } from './guard.js'

const MAX_SOUND = 25 * 1024 * 1024

export default async function crmPhoneSetupRoutes(app, { pool, config }) {
  const { owner } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_SOUND }, (req, body, done) => done(null, body))

  const need = async (req) => { const pbx = await ownPbx(pool, T(req)); if (!pbx) throw badRequest('Сначала подключите сервер АТС'); return pbx }
  const ask = async (req, ...request) => {
    try { return await callPbx(...request) } catch (err) {
      if (!(err instanceof PbxError)) throw err
      req.log.warn({ err: err.message, detail: err.detail }, 'own pbx')
      throw new HttpError(502, err.message)
    }
  }

  app.get('/api/crm/phone/setup', owner, async (req) => {
    const pbx = await ownPbx(pool, T(req))
    const { rows } = await pool.query(
      `SELECT e.id, e.data->>'name' AS name, e.data->>'role' AS role, e.data->>'branch' AS branch FROM employees e WHERE e.tenant_id = $1 AND ${EMPLOYEE_ACTIVE} ORDER BY 2`, [T(req)])
    return {
      connected: !!pbx, url: pbx?.url || null, seenAt: pbx?.seenAt || null, readable: !pbx || !!pbx.secret, config: pbx?.config || PBX_DEFAULTS,
      callsOn: req.crm.rules.calls.enabled, accessOn: req.crm.rules.access.enabled, staff: rows.filter(e => CRM_ROLES.has(e.role)),
    }
  })

  app.post('/api/crm/phone/setup/connect', {
    ...owner, schema: { body: { type: 'object', required: ['url'], properties: { url: { type: 'string', minLength: 3, maxLength: 300 } } } },
  }, async (req, reply) => {
    if (!config.publicUrl) throw badRequest('На сервере CRM не задан её адрес (API_DOMAIN)')
    const text = req.body.url.trim()
    let url
    try { url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`) } catch { throw badRequest('Укажите адрес сервера АТС, например pbx.вашсайт.uz') }
    if (url.protocol !== 'https:' && !config.pbxAllowPrivate) throw badRequest('Адрес сервера АТС должен начинаться с https://')
    if (url.username || url.password) throw badRequest('Укажите адрес сервера АТС, например pbx.вашсайт.uz')
    // the name may not be in the DNS yet, so only what is certainly wrong is refused here
    if (!config.pbxAllowPrivate && !/\.\p{L}[\p{L}\d-]+$/u.test(url.hostname) && !/\.xn--/.test(url.hostname)) throw badRequest('Нужно имя сервера, например pbx.вашсайт.uz')
    const secret = randomBytes(32).toString('base64url')
    await tx(pool, async (db) => {
      await db.query(
        `INSERT INTO crm_pbx (id, tenant_id, url, secret) VALUES ($1, $1, $2, $3)
         ON CONFLICT (id) DO UPDATE SET url = EXCLUDED.url, secret = EXCLUDED.secret, seen_at = NULL, updated_at = now()`, [T(req), url.origin, sealSecret(secret)])
      await audit(db, T(req), req.user, { action: 'update', collection: 'crm_pbx', documentId: T(req), after: { url: url.origin }, description: `Своя АТС: создан код подключения для ${url.hostname}` })
    })
    return reply.header('Cache-Control', 'no-store').send({ url: url.origin, code: connectionCode(config.publicUrl, T(req), secret, url.origin) })
  })

  app.patch('/api/crm/phone/setup', { ...owner, schema: { body: { type: 'object' } } }, async (req) => tx(pool, async (db) => {
    const { rows: [row] } = await db.query('SELECT config FROM crm_pbx WHERE id = $1 FOR UPDATE', [T(req)])
    if (!row) throw badRequest('Сначала подключите сервер АТС')
    let next
    try { next = patchPbxConfig(row.config, req.body) } catch (err) { throw badRequest(err.message) }
    const { rows: known } = await db.query('SELECT id FROM employees WHERE tenant_id = $1 AND id = ANY($2::text[])', [T(req), [...Object.keys(next.people), ...Object.values(next.duty)]])
    const ids = new Set(known.map(e => e.id))
    next.people = Object.fromEntries(Object.entries(next.people).filter(([id]) => ids.has(id)))
    next.duty = Object.fromEntries(Object.entries(next.duty).filter(([, id]) => ids.has(id) && next.people[id]))
    await db.query('UPDATE crm_pbx SET config = $2, updated_at = now() WHERE id = $1', [T(req), next])
    const changed = Object.keys(next).filter(k => JSON.stringify(next[k]) !== JSON.stringify({ ...PBX_DEFAULTS, ...row.config }[k]))
    if (changed.length) {
      const pick = (c) => Object.fromEntries(changed.map(k => [k, c[k]]))
      await audit(db, T(req), req.user, { action: 'update', collection: 'crm_pbx', documentId: T(req), before: pick({ ...PBX_DEFAULTS, ...row.config }), after: pick(next), description: 'Своя АТС: изменены настройки' })
    }
    return { config: next }
  }))

  app.delete('/api/crm/phone/setup', owner, async (req) => {
    if (ownPbxOn(req.crm.rules)) throw badRequest('Сначала выключите свою АТС')
    const { rowCount } = await pool.query('DELETE FROM crm_pbx WHERE id = $1', [T(req)])
    if (rowCount) await audit(pool, T(req), req.user, { action: 'delete', collection: 'crm_pbx', documentId: T(req), description: 'Своя АТС отключена от CRM' })
    return { ok: true }
  })

  app.get('/api/crm/phone/setup/health', owner, async (req) => {
    const pbx = await need(req)
    try { return { ok: true, ...await callPbx(pbx, 'GET', '/api/health') } } catch (err) {
      if (!(err instanceof PbxError)) throw err
      return { ok: false, error: err.message }
    }
  })

  const slotOf = (req) => { if (!SOUND_SLOTS.includes(req.params.slot)) throw notFound('Нет такого сообщения'); return `/api/sounds/${req.params.slot}` }
  app.get('/api/crm/phone/setup/sounds/:slot', owner, async (req, reply) => {
    const sound = await ask(req, await need(req), 'GET', slotOf(req), undefined, { raw: true, timeoutMs: 30_000 })
    return reply.header('Content-Type', 'audio/wav').header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(sound)
  })
  app.put('/api/crm/phone/setup/sounds/:slot', { ...owner, bodyLimit: MAX_SOUND }, async (req) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('Пустой файл')
    const list = await ask(req, await need(req), 'PUT', slotOf(req), req.body, { timeoutMs: 60_000 })
    await audit(pool, T(req), req.user, { action: 'update', collection: 'crm_pbx', documentId: T(req), description: 'Своя АТС: загружен звук', after: { slot: req.params.slot } })
    return list
  })
  app.delete('/api/crm/phone/setup/sounds/:slot', owner, async (req) => {
    const list = await ask(req, await need(req), 'DELETE', slotOf(req))
    await audit(pool, T(req), req.user, { action: 'delete', collection: 'crm_pbx', documentId: T(req), description: 'Своя АТС: удалён звук', after: { slot: req.params.slot } })
    return list
  })
}
