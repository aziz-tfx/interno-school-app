// «Звонки»:
//
//   GET  /api/crm/calls              ?tab=todo|missed|all &direction=&employeeId=&from=&to=&q=&before=
//                                    todo — missed and nobody called back yet, one line per number
//   GET  /api/crm/calls/summary      ?from=&to=&employeeId=
//   GET  /api/crm/calls/live         who is calling or talking now (by instant events)
//   GET  /api/crm/calls/counts       { todo } for the tab
//   GET  /api/crm/calls/:id/recording          the sound itself
//   GET  /api/crm/activities/:id/recording     the same, by a line of a timeline
//   POST /api/crm/calls/dial         { phone } — OnlinePBX rings me, then the client
//   GET  /api/crm/calls/setup        how the telephony is connected (owner)
//   POST /api/crm/calls/sync         pull new calls now (managers)
//   GET  /api/crm/activities/:id/record        { url } — while the rule `calls` is off
//
// All but the last two need the rule `calls`. Recordings go through the server:
// rights are checked and each listening is written down; no links are given out.

import { notFound, badRequest, HttpError } from '../../lib/errors.js'
import { audit } from '../../lib/audit.js'
import { normalizePhone } from '../../lib/phone.js'
import { workMinutes } from '../../../shared/workTime.js'
import { crmGuards } from './guard.js'
import { DATE_RE, isUuid } from '../../crm/leadQuery.js'
import { workHours } from '../../crm/rules.js'
import { LIVE } from '../../crm/calls.js'
import { download, ChannelError, safeMime } from '../../crm/channels/common.js'
import { PbxError } from '../../crm/pbx/onlinepbx.js'
import { schoolPbx } from '../../crm/pbx/index.js'
import { callPbx, ownPbx } from '../../crm/pbx/own.js'
import { eventRun, eventToken, syncTenantCalls } from '../../crm/telephony.js'
import { redactLead } from '../../crm/access.js'

const LIMIT = 50
const TODO_DAYS = 7
const MAX_RECORDING = 60 * 1024 * 1024
const SUMMARY_DAYS = 92
const day = (d) => new Date(`${d}T00:00:00+05:00`) // the school's day

const JOINS = `LEFT JOIN crm_leads l ON l.id = k.lead_id AND l.deleted_at IS NULL LEFT JOIN crm_contacts c ON c.id = k.contact_id AND c.deleted_at IS NULL`
/** The first time after a missed call that somebody called back, or the client got through. */
const BACK = (k) => `SELECT b.started_at, b.status, b.direction, b.employee_id FROM crm_calls b WHERE b.tenant_id = ${k}.tenant_id AND b.phone = ${k}.phone
  AND b.started_at > ${k}.started_at AND (b.direction = 'out' OR b.status = 'answered') ORDER BY b.started_at LIMIT 1`
const MISSED = (k) => `${k}.direction = 'in' AND ${k}.status = 'unanswered'`
const TODO = `SELECT DISTINCT ON (m.phone) m.*, count(*) OVER (PARTITION BY m.phone)::int AS times FROM crm_calls m
  WHERE m.tenant_id = $1 AND ${MISSED('m')} AND m.phone <> '' AND m.started_at > now() - interval '${TODO_DAYS} days' AND NOT EXISTS (${BACK('m')})
  ORDER BY m.phone, m.started_at DESC`
const FIELDS = `k.id, k.direction, k.status, k.phone, k.started_at, k.answered_at, k.wait_sec, k.talk_sec, k.employee_id, k.recording_key IS NOT NULL AS has_record,
  k.provider, k.number, k.voicemail, k.outcome, k.pinned,
  c.id AS contact_id, c.name AS contact_name, l.id AS lead_id, l.title AS lead_title, l.stage_id, l.responsible_id, l.sale_state`

export default async function crmTelephonyRoutes(app, { pool, config }) {
  const { crm, calls, sync, owner } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId

  const mapCall = (scope, r) => ({
    id: r.id, direction: r.direction, status: r.status, phone: r.phone || null, at: r.started_at, answeredAt: r.answered_at,
    waitSec: r.wait_sec, talkSec: r.talk_sec, employeeId: r.employee_id, hasRecord: r.has_record && r.can_listen === true,
    contact: r.contact_id && { id: r.contact_id, name: r.contact_name || '' },
    // a colleague's deal may hide behind a call I took: then without it
    lead: r.lead_id && r.sees_deal !== false ? redactLead(scope, { id: r.lead_id, title: r.lead_title, stageId: r.stage_id, responsibleId: r.responsible_id, saleState: r.sale_state }) : null,
    ...(r.provider === 'own' && { own: true, number: r.number, outcome: r.outcome, pinned: r.pinned, voicemail: r.voicemail }),
    ...(r.times > 1 && { times: r.times }),
    ...(r.back_at && { back: { at: r.back_at, reached: r.back_status === 'answered', byClient: r.back_direction === 'in', employeeId: r.back_employee } }),
  })

  const period = (q, params, where, k = 'k') => {
    for (const [name, op, shift] of [['from', '>=', 0], ['to', '<', 86_400_000]]) {
      if (!q[name]) continue
      if (!DATE_RE.test(q[name])) throw badRequest('Дата: ГГГГ-ММ-ДД')
      params.push(new Date(day(q[name]).getTime() + shift))
      where.push(`${k}.started_at ${op} $${params.length}`)
    }
  }

  app.get('/api/crm/calls', calls, async (req) => {
    const { scope } = req.crm
    const q = req.query
    const tab = ['todo', 'missed'].includes(q.tab) ? q.tab : 'all'
    const params = [T(req)]
    const bind = (v) => { params.push(v); return `$${params.length}` }
    const where = ['k.tenant_id = $1', scope.call(params), `NOT k.status = ANY(${bind(LIVE)})`]
    if (tab === 'missed') where.push(MISSED('k'))
    if (tab !== 'todo') period(q, params, where)
    if (tab === 'all' && ['in', 'out'].includes(q.direction)) where.push(`k.direction = ${bind(q.direction)}`)
    if (q.employeeId) {
      // nobody took a missed call: then it is about the manager of the deal
      const p = bind(String(q.employeeId))
      where.push(`(k.employee_id = ${p} OR (${MISSED('k')} AND l.responsible_id = ${p}))`)
    }
    const text = String(q.q || '').trim().slice(0, 100)
    if (text) {
      const digits = text.replace(/\D/g, '')
      where.push(digits.length >= 4 && !/\p{L}/u.test(text) ? `k.phone LIKE ${bind(`%${digits}%`)}` : `c.name ILIKE ${bind(`%${text.replace(/[\\%_]/g, '\\$&')}%`)}`)
    }
    if (q.before) {
      const [at, id] = String(q.before).split('~')
      if (Number.isNaN(Date.parse(at)) || !isUuid(id)) throw badRequest('before: неверная страница')
      where.push(`(k.started_at, k.id) < (${bind(at)}::timestamptz, ${bind(id)}::uuid)`)
    }
    const { rows } = await pool.query(
      `SELECT x.*, back.started_at AS back_at, back.status AS back_status, back.direction AS back_direction, back.employee_id AS back_employee FROM (
         SELECT ${FIELDS}, k.tenant_id, ${tab === 'todo' ? 'k.times' : '1'} AS times, ${scope.record(params)} AS can_listen, (l.id IS NULL OR ${scope.lead(params)}) AS sees_deal
           FROM ${tab === 'todo' ? `(${TODO})` : 'crm_calls'} k ${JOINS} WHERE ${where.join(' AND ')}
          ORDER BY k.started_at DESC, k.id DESC LIMIT ${LIMIT + 1}) x
         LEFT JOIN LATERAL (${BACK('x')}) back ON x.direction = 'in' AND x.status = 'unanswered' AND x.phone <> ''
        ORDER BY x.started_at DESC, x.id DESC`, params)
    const page = rows.slice(0, LIMIT)
    const last = page.at(-1)
    return { items: page.map(r => mapCall(scope, r)), next: rows.length > LIMIT ? `${new Date(last.started_at).toISOString()}~${last.id}` : null }
  })

  app.get('/api/crm/calls/counts', calls, async (req) => {
    const params = [T(req)]
    const { rows: [{ n }] } = await pool.query(`SELECT count(*)::int AS n FROM (${TODO}) k ${JOINS} WHERE ${req.crm.scope.call(params)}`, params)
    return { todo: n }
  })

  app.get('/api/crm/calls/summary', calls, async (req) => {
    const { scope, rules } = req.crm
    const today = new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)
    const q = { from: req.query.from || today, to: req.query.to || today }
    const params = [T(req)]
    const where = ['k.tenant_id = $1', scope.call(params)]
    period(q, params, where)
    if (day(q.to) - day(q.from) > SUMMARY_DAYS * 86_400_000) throw badRequest('Период не больше трёх месяцев')
    if (req.query.employeeId) { params.push(String(req.query.employeeId)); where.push(`(k.employee_id = $${params.length} OR (${MISSED('k')} AND l.responsible_id = $${params.length}))`) }
    const from = `FROM crm_calls k ${JOINS}`
    const [{ rows: [n] }, { rows: missed }] = await Promise.all([
      pool.query(
        `SELECT count(*) FILTER (WHERE k.direction = 'in' AND k.status IN ('answered', 'unanswered'))::int AS incoming, count(*) FILTER (WHERE ${MISSED('k')})::int AS missed,
                count(*) FILTER (WHERE k.direction = 'out' AND k.status IN ('answered', 'unanswered'))::int AS outgoing,
                count(*) FILTER (WHERE k.direction = 'out' AND k.talk_sec >= 10)::int AS reached, coalesce(sum(k.talk_sec), 0)::int AS talk_sec
           ${from} WHERE ${where.join(' AND ')}`, params),
      pool.query(
        `SELECT k.started_at AS at, back.started_at AS back FROM (SELECT k.* ${from} WHERE ${where.join(' AND ')} AND ${MISSED('k')}) k
           LEFT JOIN LATERAL (${BACK('k')}) back ON k.phone <> ''`, params),
    ])
    const norm = rules.missed_calls.params.minutes
    const hours = workHours(rules)
    return {
      incoming: n.incoming, missed: n.missed, outgoing: n.outgoing, reached: n.reached, talkSec: n.talk_sec, norm,
      calledBack: missed.filter(m => m.back).length, inTime: missed.filter(m => m.back && workMinutes(m.at, m.back, hours) <= norm).length,
    }
  })

  app.get('/api/crm/calls/live', calls, async (req) => {
    const { scope } = req.crm
    const params = [T(req), LIVE]
    const { rows } = await pool.query(
      `SELECT ${FIELDS}, (l.id IS NULL OR ${scope.lead(params)}) AS sees_deal FROM crm_calls k ${JOINS}
        WHERE k.tenant_id = $1 AND k.status = ANY($2) AND k.ended_at IS NULL AND k.started_at > now() - interval '2 hours' AND ${scope.call(params)}
        ORDER BY k.started_at DESC LIMIT 50`, params)
    // a phone rings for a minute or two: an end that never came must not ring for ever
    return rows.filter(r => r.status === 'talking' || Date.now() - r.started_at < 3 * 60_000).map(r => mapCall(scope, r))
  })

  // ─── Recordings ────────────────────────────────────────────────────────

  const ACTIVITY_RECORD = async (req) => {
    if (!isUuid(req.params.id)) throw notFound()
    const { scope } = req.crm
    // Owners — all; heads — their branches; managers — their own calls and
    // the calls of their own deals; the rest — none (crm/access.js)
    const params = [req.params.id, T(req)]
    let allowed = 'true'
    if (scope.records === 'none') allowed = 'false'
    else if (!scope.all) {
      const deal = `EXISTS (SELECT 1 FROM crm_leads l WHERE l.id = a.lead_id AND l.deleted_at IS NULL AND ${scope.lead(params)}`
      params.push(scope.me)
      const mine = `$${params.length}`
      allowed = `(a.author_id = ${mine} OR ${deal}${scope.records === 'own' ? ` AND l.responsible_id = ${mine}` : ''}))`
      if (scope.records === 'all') {
        allowed = `(${allowed} OR (a.lead_id IS NULL AND EXISTS (SELECT 1 FROM crm_contacts c WHERE c.id = a.contact_id AND ${scope.contact(params)})))`
      }
    }
    const { rows: [a] } = await pool.query(
      `SELECT a.meta, a.lead_id, a.channel FROM crm_activities a WHERE a.id = $1 AND a.tenant_id = $2 AND a.type = 'call' AND ${allowed}`, params)
    if (!a) throw notFound('Звонок не найден')
    return { key: a.meta?.link || a.meta?.uuid || null, leadId: a.lead_id, own: a.channel === 'own' }
  }

  const listened = (req, collection, leadId) => audit(pool, T(req), req.user, {
    action: 'update', collection, documentId: req.params.id, description: 'Прослушана запись звонка', after: { leadId },
  })

  /** Where the recording lies now: amoCRM's calls carry a link, the telephony is asked. */
  const addressOf = async (req, key) => {
    if (!key) throw notFound('У звонка нет записи')
    if (/^https?:\/\//.test(key)) return key
    const pbx = await schoolPbx(T(req))
    if (!pbx) throw badRequest('OnlinePBX не настроен')
    try { return await pbx.recording(pbx.cfg, key) } catch (err) {
      req.log.warn({ err: err.message, detail: err.detail }, 'calls: no recording')
      throw err instanceof PbxError ? notFound(err.message) : new HttpError(502, 'Телефония не отвечает. Попробуйте ещё раз')
    }
  }

  const play = (reply, buf, mime) => reply.header('Content-Type', mime).header('X-Content-Type-Options', 'nosniff').header('Cache-Control', 'private, no-store').send(buf)
  const sendOwn = async (req, reply, key) => {
    if (!key) throw notFound('У звонка нет записи')
    try { return play(reply, await callPbx(await ownPbx(pool, T(req)), 'GET', `/api/recordings/${encodeURIComponent(key)}`, undefined, { raw: true, timeoutMs: 60_000 }), 'audio/mpeg') } catch (err) {
      if (!(err instanceof PbxError)) throw err
      req.log.warn({ err: err.message, detail: err.detail }, 'own pbx: no recording')
      throw /^HTTP 40[49]/.test(err.detail || '') ? new HttpError(Number(err.detail.slice(5)), err.message) : new HttpError(502, err.message)
    }
  }

  const sendRecording = async (req, reply, key, own) => {
    if (own) return sendOwn(req, reply, key)
    const url = (await addressOf(req, key)).replace(/^http:/, 'https:')
    let file
    try { file = await download(url, {}, MAX_RECORDING) } catch (err) {
      if (!(err instanceof ChannelError)) throw err
      req.log.warn({ detail: err.detail }, 'calls: recording not loaded')
      throw err.kind === 'rejected' ? notFound('Запись недоступна') : new HttpError(502, 'Телефония не отвечает. Попробуйте ещё раз')
    }
    const mime = safeMime(file.mime || '')
    return play(reply, file.buf, mime.startsWith('audio/') ? mime : 'audio/mpeg')
  }

  app.get('/api/crm/calls/:id/recording', calls, async (req, reply) => {
    if (!isUuid(req.params.id)) throw notFound()
    const params = [req.params.id, T(req)]
    const { rows: [k] } = await pool.query(
      `SELECT k.recording_key, k.lead_id, k.provider FROM crm_calls k ${JOINS} WHERE k.id = $1 AND k.tenant_id = $2 AND ${req.crm.scope.record(params)}`, params)
    if (!k) throw notFound('Звонок не найден')
    await listened(req, 'crm_calls', k.lead_id)
    return sendRecording(req, reply, k.recording_key, k.provider === 'own')
  })

  app.get('/api/crm/activities/:id/recording', calls, async (req, reply) => {
    const { key, leadId, own } = await ACTIVITY_RECORD(req)
    await listened(req, 'crm_activities', leadId)
    return sendRecording(req, reply, key, own)
  })

  app.get('/api/crm/activities/:id/record', crm, async (req) => {
    if (req.crm.rules.calls.enabled) throw new HttpError(409, 'Обновите страницу: записи теперь открываются в самой CRM')
    const { key, leadId, own } = await ACTIVITY_RECORD(req)
    if (own) throw badRequest('Записи своей АТС открываются в разделе «Звонки»: включите его')
    if (req.crm.rules.access.enabled) await listened(req, 'crm_activities', leadId)
    return { url: await addressOf(req, key) }
  })

  // ─── Calling, setting up ───────────────────────────────────────────────

  app.post('/api/crm/calls/dial', {
    ...calls, config: { rateLimit: { max: 20, timeWindow: '1 minute', keyGenerator: (req) => `dial:${req.headers.authorization || req.ip}` } },
    schema: { body: { type: 'object', required: ['phone'], properties: { phone: { type: 'string', maxLength: 40 } } } },
  }, async (req) => {
    if (req.crm.scope.readOnly || !req.crm.rules.calls.params.dial) throw badRequest('Звонок из CRM выключен')
    const phone = normalizePhone(req.body.phone)
    if (!/^998\d{9}$/.test(phone || '')) throw badRequest('Из CRM можно звонить только на номера Узбекистана')
    const { rows: [e] } = await pool.query(`SELECT data->>'pbxExt' AS ext FROM employees WHERE id = $1 AND tenant_id = $2`, [req.user.employeeId, T(req)])
    if (!e?.ext) throw badRequest('В вашей карточке сотрудника не указан добавочный номер')
    const pbx = await schoolPbx(T(req))
    if (!pbx) throw badRequest('OnlinePBX не настроен')
    try { await pbx.dial(pbx.cfg, { ext: e.ext.trim(), phone }) } catch (err) {
      req.log.warn({ err: err.message, detail: err.detail }, 'calls: dial failed')
      throw new HttpError(502, err.message)
    }
    return { ok: true }
  })

  app.get('/api/crm/calls/setup', owner, async (req) => {
    const pbx = await schoolPbx(T(req))
    const { rows: runs } = await pool.query('SELECT name, last_date FROM scheduled_runs WHERE name = ANY($1)', [[eventRun(T(req)), `onpbx-sync:${T(req)}`]])
    const last = (name) => runs.find(r => r.name === name)?.last_date || null
    const { rows: staff } = await pool.query(
      `SELECT e.data->>'name' AS name FROM employees e WHERE e.tenant_id = $1 AND e.data->>'role' = 'sales' AND coalesce(e.status, 'active') = 'active'
          AND coalesce(e.data->>'deleted', '') <> 'true' AND coalesce(e.data->>'pbxExt', '') = '' ORDER BY 1`, [T(req)])
    return {
      connected: !!pbx, accessOn: req.crm.rules.access.enabled, syncedAt: last(`onpbx-sync:${T(req)}`), eventAt: last(eventRun(T(req))), noExtension: staff.map(e => e.name),
      eventUrl: pbx && config.publicUrl ? `${config.publicUrl}/api/pbx/onlinepbx/${encodeURIComponent(T(req))}/${eventToken(config, T(req), pbx.cfg)}` : null,
    }
  })

  app.post('/api/crm/calls/sync', sync, async (req) => {
    const stats = await syncTenantCalls(pool, T(req))
    if (!stats) throw badRequest('OnlinePBX не настроен: заполните домен и ключ в «Интеграциях»')
    return stats
  })
}
