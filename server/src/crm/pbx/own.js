// The school's own telephony as a provider of calls. Its server (pbx/) runs
// Asterisk and a bridge that speaks with us by signed requests (sign.js):
//
//   we ask      a phone for a browser, a recording, to listen to a talk…   callPbx()
//   it asks     its settings; whose client is calling                       bridgeConfig(), routeCall()
//   it tells    what happened to calls, until we take it                    takeEvents()
//
// Unlike OnlinePBX nothing is polled: results come as events and wait on the
// telephony's disk while the CRM is away. A school may have both at once
// (the trial, docs/ТЗ_CRM.md, 11.1): a call carries its own provider.

import { createHash } from 'node:crypto'
import { tx } from '../../db.js'
import { branchKey } from '../../../shared/branchMatch.js'
import { PBX_DEFAULTS } from '../../../shared/pbxConfig.js'
import { CRM_ROLES } from '../access.js'
import { clientPhone, saveCall } from '../calls.js'
import { ChannelError, publicOnly } from '../channels/common.js'
import { notify } from '../notices.js'
import { EMPLOYEE_ACTIVE } from '../plans.js'
import { loadRules, workHours } from '../rules.js'
import { open, seal } from '../../lib/secretBox.js'
import { PbxError } from './onlinepbx.js'
import { signed } from './sign.js'

const KEY = 'pbx:' // what the secret is sealed for
let box = { jwtSecret: '', allowPrivate: false }
/** Called once at startup: the key secrets are sealed with. */
export const initOwnPbx = (config) => { box = { jwtSecret: config.jwtSecret, allowPrivate: config.pbxAllowPrivate } }
export const sealSecret = (secret) => seal(KEY + box.jwtSecret, secret)
/** What the owner pastes into the installer: where the CRM is, how to sign, and the address of the PBX itself. */
export const connectionCode = (publicUrl, tenantId, secret, pbxUrl) => Buffer.from(JSON.stringify({ url: publicUrl, school: tenantId, secret, pbx: new URL(pbxUrl).hostname })).toString('base64url')

/** { url, secret, config, seenAt } or null — not set up. */
export async function ownPbx(db, tenantId) {
  const { rows: [r] } = await db.query('SELECT url, secret, config, seen_at FROM crm_pbx WHERE id = $1', [tenantId])
  return r ? { url: r.url, secret: open(KEY + box.jwtSecret, r.secret), config: { ...PBX_DEFAULTS, ...r.config }, seenAt: r.seen_at } : null
}
export const ownPbxOn = (rules) => rules.own_pbx.enabled && rules.calls.enabled

/** https, and never something inside the server's own network. */
async function checkAddress(url) {
  if (box.allowPrivate) return
  try { await publicOnly(url) } catch (err) { throw err instanceof ChannelError ? new PbxError('Адрес сервера АТС не подходит') : err }
}

/** A request to the telephony server. `body` — an object, or a Buffer as it is; answers JSON, or a Buffer with `raw`. */
export async function callPbx(pbx, method, path, body, { timeoutMs = 8000, raw = false } = {}) {
  if (!pbx?.secret) throw new PbxError('Своя АТС не подключена')
  await checkAddress(pbx.url)
  const data = body === undefined ? '' : Buffer.isBuffer(body) ? body : JSON.stringify(body)
  let res
  try {
    res = await fetch(pbx.url + path, {
      method, redirect: 'error', headers: { ...signed(pbx.secret, method, path, data), ...(data.length && { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' }) },
      ...(data.length && { body: data }), signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (err) { throw new PbxError('Сервер АТС не отвечает', err.cause?.code || err.name) }
  try {
    if (res.ok && raw) return Buffer.from(await res.arrayBuffer())
    const answer = await res.json()
    if (res.ok) return answer
    throw new PbxError(res.status === 403 ? 'Сервер АТС не принял подпись: подключите его заново' : String(answer?.error || 'Сервер АТС не отвечает').slice(0, 200), `HTTP ${res.status}`)
  } catch (err) { throw err instanceof PbxError ? err : new PbxError('Сервер АТС не отвечает', err.name) }
}

// ─── What the bridge works by ────────────────────────────────────────────

export const queueOf = (key) => `q_${createHash('sha1').update(String(key)).digest('hex').slice(0, 10)}`

/** People with a phone who still work here: [{ id, ext, mobile, name, role, branch, online, pause }]. */
export async function phonePeople(db, tenantId, config) {
  const { rows } = await db.query(
    `SELECT e.id, e.data->>'name' AS name, e.data->>'role' AS role, e.data->>'branch' AS branch, e.data->>'phone' AS phone, coalesce(a.online, false) AS online, a.pause
       FROM employees e LEFT JOIN crm_agent_status a ON a.id = e.id WHERE e.tenant_id = $1 AND e.id = ANY($2::text[]) AND ${EMPLOYEE_ACTIVE}`, [tenantId, Object.keys(config.people)])
  return rows.filter(e => CRM_ROLES.has(e.role)).map(e => ({ ...e, ext: config.people[e.id].ext, mobile: config.people[e.id].mobile || clientPhone(e.phone) || '' }))
}

/** Who has a phone of the own telephony: a Set of employee ids, empty while it is off. */
export async function phoneIds(db, tenantId, rules) {
  if (!ownPbxOn(rules)) return new Set()
  const { rows: [r] } = await db.query(`SELECT config->'people' AS people FROM crm_pbx WHERE id = $1`, [tenantId])
  return new Set(Object.keys(r?.people || {}))
}

const branchesOf = async (db, tenantId) => (await db.query(`SELECT id, data->>'name' AS name, data->>'slug' AS slug FROM branches WHERE tenant_id = $1`, [tenantId])).rows

export async function bridgeConfig(db, tenantId, pbx, rules) {
  const c = pbx.config
  const branches = await branchesOf(db, tenantId)
  const key = (ref) => branchKey(ref, branches) || 'all'
  const staff = ownPbxOn(rules) ? await phonePeople(db, tenantId, c) : []
  const keys = [...new Set([...branches.map(b => key(b.id)), ...c.numbers.map(n => key(n.branchId))])].filter(k => k !== 'all')
  const person = Object.fromEntries(staff.map(p => [p.id, p]))
  return {
    queues: Object.fromEntries(keys.map(k => [queueOf(k), {}])),
    numbers: c.numbers.map(n => ({ number: n.number, queue: n.branchId ? queueOf(key(n.branchId)) : 'all', hours: n.hours })),
    defaultNumber: c.main, hours: workHours(rules), holidays: c.holidays, limits: c.limits, allow: c.allow,
    people: staff.map(p => ({
      id: p.id, ext: p.ext, name: p.name, online: p.online && p.pause !== 'dnd',
      queues: !p.branch || p.branch === 'all' ? keys.map(queueOf) : [queueOf(key(p.branch))],
    })),
    duty: Object.fromEntries(Object.entries(c.duty).filter(([, id]) => person[id]?.mobile)
      .map(([k, id]) => [k === 'all' ? 'all' : queueOf(key(k)), { employeeId: id, phone: person[id].mobile }])),
    firstSec: c.firstSec, queueSec: c.queueSec, mobileSec: c.mobileSec, keepDays: Math.round(c.keepMonths * 30.5), record: c.record,
  }
}

/**
 * A call is starting and the telephony waits no longer than a second:
 * in — the manager this client already has; out — the number of their branch.
 */
export async function routeCall(db, tenantId, pbx, { direction, phone: raw, employeeId }) {
  const phone = clientPhone(raw)
  if (!phone) return {}
  const { rows: [r] } = await db.query(
    `SELECT l.branch_id, l.responsible_id, c.responsible_id AS of_contact FROM crm_contacts c
       LEFT JOIN LATERAL (SELECT l.branch_id, l.responsible_id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
                           WHERE l.contact_id = c.id AND l.deleted_at IS NULL ORDER BY (s.kind = 'open') DESC, l.created_at DESC LIMIT 1) l ON true
      WHERE c.tenant_id = $1 AND c.deleted_at IS NULL AND c.phones @> ARRAY[$2] ORDER BY c.created_at LIMIT 1`, [tenantId, phone])
  if (direction === 'in') {
    if (r?.responsible_id || r?.of_contact) return { employeeId: r.responsible_id || r.of_contact }
    // not a client yet, but somebody has talked to them lately
    const { rows: [k] } = await db.query(
      `SELECT employee_id FROM crm_calls WHERE tenant_id = $1 AND phone = $2 AND employee_id IS NOT NULL AND started_at > now() - interval '30 days' ORDER BY started_at DESC LIMIT 1`, [tenantId, phone])
    return { employeeId: k?.employee_id || null }
  }
  const branches = await branchesOf(db, tenantId)
  let branch = r?.branch_id
  if (!branch) branch = (await db.query(`SELECT data->>'branch' AS b FROM employees WHERE id = $1 AND tenant_id = $2`, [String(employeeId || ''), tenantId])).rows[0]?.b
  const key = branchKey(branch, branches)
  return { number: pbx.config.numbers.find(n => n.branchId && branchKey(n.branchId, branches) === key)?.number || null }
}

// ─── What it tells ───────────────────────────────────────────────────────

const date = (v) => (v && !Number.isNaN(Date.parse(v)) ? new Date(v) : null)
const sec = (v) => Math.min(Math.max(Math.round(Number(v) || 0), 0), 86_400)
const UUID = /^[0-9a-f-]{36}$/i

const HANDLE = {
  async call(pool, tenantId, e, { rules, config, log }) {
    if (!UUID.test(e.id) || !['in', 'out'].includes(e.direction) || !['ringing', 'talking', 'answered', 'unanswered'].includes(e.status) || !date(e.startedAt)) return
    const call = {
      id: e.id.toLowerCase(), direction: e.direction, status: e.status, phone: e.phone, ext: e.ext, employeeId: e.employeeId || null,
      number: e.number || null, lang: ['ru', 'uz'].includes(e.lang) ? e.lang : null, voicemail: e.voicemail === true,
      startedAt: date(e.startedAt), answeredAt: date(e.answeredAt), endedAt: date(e.endedAt), waitSec: sec(e.waitSec), talkSec: sec(e.talkSec),
      recordingKey: UUID.test(e.recordingKey || '') ? e.recordingKey.toLowerCase() : null,
    }
    const save = (autoLeads) => tx(pool, db => saveCall(db, tenantId, 'own', call, { byExt: {}, rules, autoLeads }))
    try { await save(config.autoLeads) } catch (err) {
      if (!config.autoLeads || !permanent(err)) throw err
      log.error({ err: err.message, id: call.id }, 'own pbx: no deal made for a call') // the funnel has no open stage…
      await save(false)
    }
  },
  async expired(pool, tenantId, e) {
    const ids = (Array.isArray(e.ids) ? e.ids : []).filter(x => UUID.test(x))
    await pool.query(
      `WITH gone AS (UPDATE crm_calls SET recording_key = NULL WHERE tenant_id = $1 AND provider = 'own' AND external_id = ANY($2::text[]) RETURNING activity_id)
       UPDATE crm_activities SET meta = meta - 'uuid' WHERE id IN (SELECT activity_id FROM gone)`, [tenantId, ids])
  },
  async problem(pool, tenantId, e) {
    if (!['limit', 'trunk', 'disk'].includes(e.kind)) return
    const { rows } = await pool.query(`SELECT e.id FROM employees e WHERE e.tenant_id = $1 AND e.data->>'role' IN ('owner', 'admin') AND ${EMPLOYEE_ACTIVE}`, [tenantId])
    for (const o of rows) await notify(pool, tenantId, o.id, { type: `pbx_${e.kind}`, key: `pbx:${String(e.key).slice(0, 100)}`, data: { count: sec(e.data?.minutes ?? e.data?.usedPct) } })
  },
}

/** It will be the same next time: bad data, or a rule of the CRM says no. */
const permanent = (err) => /^2[23]/.test(err.code || '') || (err.statusCode >= 400 && err.statusCode < 500)

/** An event that can't be taken is skipped; any other failure is thrown: they come again. */
export async function takeEvents(pool, tenantId, pbx, events, log) {
  const rules = await loadRules(pool, tenantId)
  for (const e of events) {
    try { await HANDLE[e?.type]?.(pool, tenantId, e, { rules, config: pbx.config, log }) } catch (err) {
      if (!permanent(err)) throw err
      log.error({ err: err.message, type: e.type, id: e.id }, 'own pbx: event skipped')
    }
  }
}

/** Recordings of people who asked to erase everything (crm/erase.js) — through the queue, until it is done. */
export async function eraseRecordings(db, tenantId, ids) {
  const pbx = await ownPbx(db, tenantId)
  if (pbx) await callPbx(pbx, 'POST', '/api/recordings/erase', { ids })
}

// ─── Telling the telephony that settings changed ─────────────────────────

/** poke(tenantId): soon after a change the bridge reads the settings anew; it reads them every 30 seconds anyway. */
export function createPoker({ pool, log, delayMs = 150 }) {
  const timers = new Map()
  return {
    poke(tenantId) {
      if (timers.has(tenantId)) return
      const timer = setTimeout(async () => {
        timers.delete(tenantId)
        try {
          const pbx = await ownPbx(pool, tenantId)
          if (pbx) await callPbx(pbx, 'POST', '/api/sync')
        } catch (err) { log.warn({ tenantId, err: err.message }, 'own pbx: not told about a change') }
      }, delayMs)
      timer.unref()
      timers.set(tenantId, timer)
    },
    stop() { for (const t of timers.values()) clearTimeout(t); timers.clear() },
  }
}
