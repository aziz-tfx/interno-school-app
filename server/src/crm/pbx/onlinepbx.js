// OnlinePBX as a provider of calls (the interface — index.js).
//
// What is known and from where. The history, the keys and the recordings work
// in the school since the calls were first loaded. Instant events (webhooks)
// and `call/now` are described in kb.onlinepbx.ru; that site could not be
// opened while this was written, the formats below come from search extracts of
// it and from the open code of several integrations. So an event is only a
// hint that something happens: what a call ended with is always taken from
// the history, and the school without events loses nothing but speed.

import { normalizePhone } from '../../lib/phone.js'
import { resolveOnpbx } from '../../vercel/_lib/tenantConfig.js'
import { API_BASE, authenticate, classifyCall, fetchHistory, postForm } from '../../vercel/onpbx/calls.js'

const DIAL_BASE = 'https://api2.onlinepbx.ru' // orders are described for this address only

export class PbxError extends Error {
  constructor(message, detail = '') { super(message); this.detail = detail }
}

export async function settings(tenantId) {
  const cfg = await resolveOnpbx({ query: { tenantId } })
  return cfg.domain && cfg.apiKey && !cfg.domain.startsWith('api.') ? cfg : null
}

const at = (stamp) => (Number(stamp) > 0 ? new Date(Number(stamp) * 1000) : null)

/** A record of the history → a call; null — an internal one. */
export function fromHistory(r) {
  const c = classifyCall(r)
  if (c.type === 'internal') return null
  const incoming = c.type === 'incoming'
  const phone = String((incoming ? r.caller_id_number : r.destination_number) || '')
  const startedAt = at(r.start_stamp) || new Date()
  const waitSec = c.answered ? c.waitTime : Number(r.duration) || 0
  return {
    id: String(r.uuid || `${r.start_stamp}:${normalizePhone(phone)}:${c.ext}`),
    direction: incoming ? 'in' : 'out', status: c.answered ? 'answered' : 'unanswered', phone, ext: c.ext || null,
    startedAt, answeredAt: c.answered ? new Date(startedAt.getTime() + waitSec * 1000) : null,
    endedAt: new Date(startedAt.getTime() + (waitSec + c.duration) * 1000),
    waitSec, talkSec: c.duration, recordingKey: c.answered && r.uuid ? String(r.uuid) : null,
  }
}

export async function history(cfg, fromTs, toTs) {
  const { calls } = await fetchHistory(cfg.domain, cfg.apiKey, fromTs, toTs)
  return calls.map(fromHistory).filter(Boolean)
}

export async function recording(cfg, key) {
  const { keyId, key: secret } = await authenticate(cfg.domain, cfg.apiKey)
  const resp = await postForm(`${API_BASE}/${cfg.domain}/mongo_history/search.json`, { 'x-pbx-authentication': `${keyId}:${secret}` }, { uuid: key, download: 1 })
  // download=1 answers with a link to the recording
  const url = typeof resp?.data === 'string' ? resp.data : resp?.data?.url || resp?.data?.[0]?.url || resp?.data?.[0]?.download_url || null
  if (!url || !/^https?:\/\//.test(url)) throw new PbxError('Запись недоступна', `dataType: ${typeof resp?.data}`)
  return url.replace(/^http:/, 'https:')
}

/** `from` rings first, `to` is called once it is picked up. */
export async function dial(cfg, { ext, phone }) {
  try {
    const { keyId, key } = await authenticate(cfg.domain, cfg.apiKey, DIAL_BASE)
    const r = await postForm(`${DIAL_BASE}/${cfg.domain}/call/now.json`, { 'x-pbx-authentication': `${keyId}:${key}` }, { from: ext, to: phone })
    if (String(r?.status) !== '1') throw new Error(String(r?.comment || 'нет ответа').slice(0, 200))
  } catch (err) {
    throw new PbxError('OnlinePBX не начал звонок. Позвоните с телефона', err.message)
  }
}

const RINGING = new Set(['call_start', 'call_user_start'])
const OVER = new Set(['call_end', 'call_missed'])

export function event(body) {
  const { event: name, uuid, direction } = body || {}
  if (!uuid) return null
  const domain = String(body.domain || '')
  const incoming = direction === 'inbound', outgoing = direction === 'outbound'
  if (OVER.has(name)) return { domain, done: true, call: { id: String(uuid) } }
  if ((!RINGING.has(name) && name !== 'call_answered') || (!incoming && !outgoing)) return null
  const when = at(body.date) || new Date()
  const inside = String((incoming ? body.callee : body.caller) || '').replace(/\D/g, '')
  return {
    domain, done: false,
    call: {
      id: String(uuid).slice(0, 200), direction: incoming ? 'in' : 'out', status: name === 'call_answered' ? 'talking' : 'ringing',
      phone: String((incoming ? body.caller : body.callee) || '').slice(0, 40),
      ext: inside.length > 0 && inside.length < 7 ? inside : null, // longer — the school's own number that was called
      startedAt: when, answeredAt: name === 'call_answered' ? when : null,
    },
  }
}
