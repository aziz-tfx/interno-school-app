// What the telephony calls by itself, without a login:
//
//   POST /api/pbx/onlinepbx/:tenantId/:token   instant events of OnlinePBX (form fields)
//
// OnlinePBX is not known to sign its events, so the address itself is the
// secret: it is shown to the owner only and not written to the server's log.
// The worst a stranger with the address could do is to show a call that isn't
// there — results come from the history (crm/telephony.js).

import { schoolPbx, PROVIDERS } from '../crm/pbx/index.js'
import { eventRun, eventToken, handleEvent } from '../crm/telephony.js'
import { loadRules } from '../crm/rules.js'
import { sameText } from '../lib/secretBox.js'
import { forbidden } from '../lib/errors.js'

export default async function pbxRoutes(app, { pool, config }) {
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string', bodyLimit: 64 * 1024 },
    (req, body, done) => done(null, Object.fromEntries(new URLSearchParams(body))))

  app.post('/api/pbx/onlinepbx/:tenantId/:token', { logLevel: 'warn' }, async (req) => {
    const tenantId = String(req.params.tenantId)
    const pbx = await schoolPbx(tenantId)
    if (pbx?.name !== 'onlinepbx' || !sameText(req.params.token, eventToken(config, tenantId, pbx.cfg))) throw forbidden()
    if (!(await loadRules(pool, tenantId)).calls.enabled) return { ok: true }
    const event = PROVIDERS.onlinepbx.event(req.body)
    if (event?.domain && event.domain.toLowerCase() !== pbx.cfg.domain.toLowerCase()) throw forbidden()
    if (!event) { // «Тест» in the cabinet, an internal call: the address works
      await pool.query('INSERT INTO scheduled_runs (name, last_date) VALUES ($1, $2) ON CONFLICT (name) DO UPDATE SET last_date = EXCLUDED.last_date, ran_at = now()', [eventRun(tenantId), new Date().toISOString()])
    } else if (await handleEvent(pool, tenantId, pbx, event)) app.calls.ended(tenantId)
    return { ok: true }
  })
}
