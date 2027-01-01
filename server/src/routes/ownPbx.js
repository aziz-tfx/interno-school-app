// What the school's own telephony server asks and tells (crm/pbx/own.js). No
// login: every request is signed with the secret of that school.
//
//   GET  /api/pbx/own/:tenantId/config   numbers, people on the line, limits…
//   POST /api/pbx/own/:tenantId/route    whose client is calling; the number to call from
//   POST /api/pbx/own/:tenantId/events   calls, expired recordings, problems

import { bridgeConfig, ownPbx, routeCall, takeEvents } from '../crm/pbx/own.js'
import { createChecker } from '../crm/pbx/sign.js'
import { loadRules } from '../crm/rules.js'
import { badRequest, forbidden } from '../lib/errors.js'

export default async function ownPbxRoutes(app, { pool }) {
  // the signature is counted over the bytes as they came
  app.removeContentTypeParser('application/json')
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (req, body, done) => done(null, body))
  const check = createChecker()

  const signedIn = async (req) => {
    const tenantId = String(req.params.tenantId)
    const pbx = await ownPbx(pool, tenantId)
    const body = Buffer.isBuffer(req.body) ? req.body : ''
    if (!pbx?.secret || !check(pbx.secret, { method: req.method, path: req.raw.url, headers: req.headers, body })) throw forbidden('Подпись не подходит')
    let data = null
    if (body.length) try { data = JSON.parse(body.toString('utf8')) } catch { throw badRequest('Неверный JSON') }
    return { tenantId, pbx, data }
  }
  const quiet = { logLevel: 'warn' } // every 30 seconds, and client numbers aren't for the log

  app.get('/api/pbx/own/:tenantId/config', quiet, async (req) => {
    const { tenantId, pbx } = await signedIn(req)
    await pool.query('UPDATE crm_pbx SET seen_at = now() WHERE id = $1', [tenantId])
    return bridgeConfig(pool, tenantId, pbx, await loadRules(pool, tenantId))
  })

  app.post('/api/pbx/own/:tenantId/route', quiet, async (req) => {
    const { tenantId, pbx, data } = await signedIn(req)
    return routeCall(pool, tenantId, pbx, data || {})
  })

  app.post('/api/pbx/own/:tenantId/events', quiet, async (req) => {
    const { tenantId, pbx, data } = await signedIn(req)
    await takeEvents(pool, tenantId, pbx, Array.isArray(data?.events) ? data.events.slice(0, 200) : [], req.log)
    return { ok: true }
  })
}
