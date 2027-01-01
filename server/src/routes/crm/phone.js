// The phone in the browser — the school's own telephony (crm/pbx/own.js):
//
//   GET  /api/crm/phone                     have I a phone; colleagues and who is free
//   POST /api/crm/phone/session             a password for one shift; the phone opened before stops
//   GET  /api/crm/phone/card                ?phone= who is calling: name, deal, responsible
//   POST /api/crm/phone/calls/:callId/outcome   { outcome, note?, task? } after my own conversation;
//                                           callId — the id of the call in the telephony
//   POST /api/crm/calls/:id/listen          { mode: listen | whisper | join } — heads; written down
//   POST /api/crm/calls/:id/pin             { pinned } — keep the recording past its time; heads
//
// All of it needs the rules `calls` and `own_pbx`.

import { tx } from '../../db.js'
import { audit } from '../../lib/audit.js'
import { badRequest, forbidden, HttpError, notFound } from '../../lib/errors.js'
import { isUuid } from '../../crm/leadQuery.js'
import { clientPhone } from '../../crm/calls.js'
import { addActivity, createTask, mapTask } from '../../crm/service.js'
import { CRM_MANAGER_ROLES, redactLead } from '../../crm/access.js'
import { callPbx, ownPbx, ownPbxOn, phonePeople } from '../../crm/pbx/own.js'
import { PbxError } from '../../crm/pbx/onlinepbx.js'
import { crmGuards } from './guard.js'

const STATES_MS = 3000
const LISTENING = { listen: 'слушает разговор', whisper: 'подсказывает сотруднику', join: 'вошёл в разговор' }

export default async function crmPhoneRoutes(app, { pool }) {
  const { calls } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId
  const me = (req) => req.user.employeeId
  const on = (req) => { if (!ownPbxOn(req.crm.rules)) throw badRequest('Своя АТС выключена') }
  const head = (req) => { if (!CRM_MANAGER_ROLES.has(req.user.role) || req.crm.scope.records !== 'all') throw forbidden('Это может руководитель') }

  const ask = async (req, ...request) => {
    try { return await callPbx(...request) } catch (err) {
      if (!(err instanceof PbxError)) throw err
      req.log.warn({ err: err.message, detail: err.detail }, 'own pbx')
      throw new HttpError(502, err.message)
    }
  }
  const mine = async (req) => {
    const pbx = await ownPbx(pool, T(req))
    const ext = pbx?.config.people[me(req)]?.ext
    if (!ext) throw badRequest('Вам не назначен внутренний номер')
    return { pbx, ext }
  }

  // who is talking: asked for the whole school at once, several open pages share the answer
  const states = new Map() // tenant → { at, answer }
  const phoneStates = (tenantId, pbx) => {
    const known = states.get(tenantId)
    if (known && Date.now() - known.at < STATES_MS) return known.answer
    const answer = callPbx(pbx, 'GET', '/api/phones', undefined, { timeoutMs: 2500 }).then(r => r.phones || {}, () => null)
    states.set(tenantId, { at: Date.now(), answer })
    return answer
  }

  app.get('/api/crm/phone', calls, async (req) => {
    const pbx = ownPbxOn(req.crm.rules) && await ownPbx(pool, T(req))
    if (!pbx) return { enabled: false, ext: null, people: [] }
    const ext = pbx.config.people[me(req)]?.ext || null
    const withStates = req.query.states === '1' && ext
    const [staff, state] = await Promise.all([phonePeople(pool, T(req), pbx.config), withStates ? phoneStates(T(req), pbx) : null])
    const stateOf = (p) => { const s = state?.[p.ext]; return s === 'NOT_INUSE' ? 'free' : !s || ['UNAVAILABLE', 'INVALID', 'UNKNOWN'].includes(s) ? 'off' : 'busy' }
    return {
      enabled: true, ext, listens: !!ext && CRM_MANAGER_ROLES.has(req.user.role) && req.crm.scope.records === 'all',
      people: staff.map(p => ({ id: p.id, name: p.name, ext: p.ext, ...(state && { state: stateOf(p) }) })).sort((a, b) => a.ext.localeCompare(b.ext)),
    }
  })

  app.post('/api/crm/phone/session', {
    ...calls, config: { rateLimit: { max: 20, timeWindow: '1 minute', keyGenerator: (req) => `phone:${req.headers.authorization || req.ip}` } },
  }, async (req, reply) => {
    on(req)
    const { pbx, ext } = await mine(req)
    reply.header('Cache-Control', 'no-store')
    return ask(req, pbx, 'POST', '/api/session', { ext })
  })

  app.get('/api/crm/phone/card', calls, async (req) => {
    on(req)
    const { scope } = req.crm
    const phone = clientPhone(req.query.phone)
    if (!phone) return { contact: null, lead: null }
    const params = [T(req), phone]
    // a colleague's client is named only while they really are on the line
    const calling = `EXISTS (SELECT 1 FROM crm_calls k WHERE k.tenant_id = $1 AND k.provider = 'own' AND k.phone = $2 AND k.started_at > now() - interval '2 hours'
      AND (k.status = 'ringing' OR k.employee_id = $${params.push(me(req))}))`
    const { rows: [r] } = await pool.query(
      `SELECT c.id, c.name, c.responsible_id AS of_contact, ${scope.contact(params)} AS seen, l.id AS lead_id, l.title, l.stage_id, l.stage, l.responsible_id, l.sale_state, l.sees,
              (SELECT e.data->>'name' FROM employees e WHERE e.id = coalesce(l.responsible_id, c.responsible_id) AND e.tenant_id = $1) AS responsible
         FROM crm_contacts c LEFT JOIN LATERAL (
           SELECT l.id, l.title, l.stage_id, s.name AS stage, l.responsible_id, l.sale_state, ${scope.lead(params)} AS sees FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
            WHERE l.contact_id = c.id AND l.deleted_at IS NULL ORDER BY (s.kind = 'open') DESC, l.created_at DESC LIMIT 1) l ON true
        WHERE c.tenant_id = $1 AND c.deleted_at IS NULL AND c.phones @> ARRAY[$2] AND (${scope.contact(params)} OR ${calling})
        ORDER BY c.created_at LIMIT 1`, params)
    if (!r) return { contact: null, lead: null }
    return {
      contact: { id: r.id, name: r.name || '', seen: r.seen }, responsibleId: r.responsible_id || r.of_contact || null, responsible: r.responsible || null,
      lead: r.lead_id && r.sees ? redactLead(scope, { id: r.lead_id, title: r.title, stageId: r.stage_id, stage: r.stage, responsibleId: r.responsible_id, saleState: r.sale_state }) : null,
    }
  })

  app.post('/api/crm/phone/calls/:callId/outcome', {
    ...calls,
    schema: { body: { type: 'object', required: ['outcome'], properties: {
      outcome: { type: 'string', enum: ['reached', 'no_answer', 'callback', 'wrong_number'] }, note: { type: 'string', maxLength: 5000 },
      task: { type: ['object', 'null'], required: ['text', 'dueAt'], properties: { text: { type: 'string', maxLength: 1000 }, dueAt: { type: 'string', maxLength: 40 } } },
    } } },
  }, async (req) => {
    on(req)
    const { scope } = req.crm
    if (scope.readOnly) throw forbidden('Доступен только просмотр')
    const { outcome, task } = req.body
    const note = String(req.body.note || '').trim()
    if (!isUuid(req.params.callId)) throw notFound('Звонок не найден')
    return tx(pool, async (db) => {
      const params = [T(req), req.params.callId.toLowerCase(), me(req)]
      const { rows: [k] } = await db.query(
        `SELECT k.id, k.contact_id, k.lead_id, k.activity_id FROM crm_calls k WHERE k.tenant_id = $1 AND k.provider = 'own' AND k.external_id = $2 AND k.employee_id = $3 FOR UPDATE`, params)
      if (!k) throw notFound('Звонок ещё не дошёл до CRM. Попробуйте через минуту')
      if (note && !k.contact_id) throw badRequest('Заметку некуда записать: сначала создайте сделку в «Звонках»')
      await db.query('UPDATE crm_calls SET outcome = $2 WHERE id = $1', [k.id, outcome])
      await db.query(`UPDATE crm_activities SET meta = meta || jsonb_build_object('outcome', $2::text) WHERE id = $1`, [k.activity_id, outcome])
      // the client may be a colleague's: my words go to them, the deal stays closed to me
      if (note) await addActivity(db, T(req), { leadId: k.lead_id, contactId: k.contact_id, type: 'note', direction: 'out', authorId: me(req), body: note })
      let made = null
      if (task) {
        const visible = [T(req), k.lead_id]
        const { rows: [l] } = k.lead_id ? await db.query(`SELECT l.id FROM crm_leads l WHERE l.tenant_id = $1 AND l.id = $2 AND l.deleted_at IS NULL AND ${scope.lead(visible)}`, visible) : { rows: [] }
        const seen = [T(req), k.contact_id]
        const { rows: [c] } = !l && k.contact_id ? await db.query(`SELECT c.id FROM crm_contacts c WHERE c.tenant_id = $1 AND c.id = $2 AND ${scope.contact(seen)}`, seen) : { rows: [] }
        made = mapTask(await createTask(db, T(req), { text: task.text, dueAt: task.dueAt, leadId: l?.id, contactId: c?.id, assigneeId: me(req) }, me(req), { scope }))
      }
      return { ok: true, task: made }
    })
  })

  /** A call of the own telephony with this condition of the scope. */
  const callOf = async (req, condition) => {
    if (!isUuid(req.params.id)) throw notFound('Звонок не найден')
    const params = [T(req), req.params.id]
    const { rows: [k] } = await pool.query(
      `SELECT k.* FROM crm_calls k LEFT JOIN crm_leads l ON l.id = k.lead_id AND l.deleted_at IS NULL LEFT JOIN crm_contacts c ON c.id = k.contact_id AND c.deleted_at IS NULL
        WHERE k.tenant_id = $1 AND k.id = $2 AND k.provider = 'own' AND ${condition(params)}`, params)
    if (!k) throw notFound('Звонок не найден')
    return k
  }

  app.post('/api/crm/calls/:id/listen', {
    ...calls, schema: { body: { type: 'object', required: ['mode'], properties: { mode: { type: 'string', enum: Object.keys(LISTENING) } } } },
  }, async (req) => {
    on(req)
    head(req)
    const k = await callOf(req, req.crm.scope.record)
    if (k.status !== 'talking') throw new HttpError(409, 'Разговор уже закончился')
    const { pbx, ext } = await mine(req)
    const answer = await ask(req, pbx, 'POST', '/api/spy', { callId: k.external_id, mode: req.body.mode, ext })
    await audit(pool, T(req), req.user, {
      action: 'update', collection: 'crm_calls', documentId: k.id, description: `Руководитель ${LISTENING[req.body.mode]}`, after: { mode: req.body.mode, employeeId: k.employee_id, leadId: k.lead_id },
    })
    return answer
  })

  app.post('/api/crm/calls/:id/pin', {
    ...calls, schema: { body: { type: 'object', required: ['pinned'], properties: { pinned: { type: 'boolean' } } } },
  }, async (req) => {
    head(req)
    const k = await callOf(req, req.crm.scope.record)
    if (!k.recording_key) throw notFound('У звонка нет записи')
    await ask(req, await ownPbx(pool, T(req)), 'POST', '/api/recordings/pin', { id: k.recording_key, pinned: req.body.pinned })
    await pool.query('UPDATE crm_calls SET pinned = $2 WHERE id = $1', [k.id, req.body.pinned])
    await audit(pool, T(req), req.user, { action: 'update', collection: 'crm_calls', documentId: k.id, description: req.body.pinned ? 'Запись звонка закреплена' : 'Запись звонка откреплена', after: { pinned: req.body.pinned } })
    return { pinned: req.body.pinned }
  })
}
