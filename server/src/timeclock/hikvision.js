// Hikvision face terminals (DS-K1T343, K1T341, K1T671, …) over ISAPI.
//
// Two directions:
//   terminal → server  «HTTP Listening» (Event → Alarm/HTTP host): the
//                      terminal posts every event to our URL, as JSON, as a
//                      multipart form (JSON part + snapshot) or as XML on
//                      older firmware. parseHikPush() reads all three.
//   server → terminal  ISAPI calls with HTTP Digest auth: add / change /
//                      remove a person, upload their face, read the event
//                      log for anything the push missed. Needs the terminal
//                      reachable from the server (port forward on the router).

import { createHash, randomBytes } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

// Access-control events (major 5) that mean «this person was let in»:
// 1 card, 2 card + password, 38 fingerprint, 40 card + fingerprint,
// 43 card + fingerprint + password, 46 fingerprint + password, 75 face.
const PASS_MINORS = new Set([1, 2, 38, 40, 43, 46, 75])
// Ones that carry an employee number but mean «refused»
const FAIL_MINORS = new Set([3, 4, 39, 41, 42, 44, 45, 47, 48, 76])

// ─── Incoming pushes ──────────────────────────────────────────────────────

/** The parts of a multipart/form-data body: [{ headers, name, type, body }] */
export function parseMultipart(buf, contentType) {
  const boundary = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType || '')
  if (!boundary) return []
  const delim = Buffer.from(`--${(boundary[1] || boundary[2]).trim()}`)
  const parts = []
  let pos = buf.indexOf(delim)
  while (pos !== -1) {
    const start = pos + delim.length
    if (buf.slice(start, start + 2).toString() === '--') break
    const next = buf.indexOf(delim, start)
    if (next === -1) break
    let part = buf.slice(start, next)
    // strip the CRLF after the delimiter and before the next one
    if (part.slice(0, 2).toString() === '\r\n') part = part.slice(2)
    if (part.slice(-2).toString() === '\r\n') part = part.slice(0, -2)
    const sep = part.indexOf('\r\n\r\n')
    const head = sep === -1 ? '' : part.slice(0, sep).toString('latin1')
    const body = sep === -1 ? part : part.slice(sep + 4)
    parts.push({
      headers: head,
      name: /name="([^"]*)"/i.exec(head)?.[1] || '',
      type: /content-type:\s*([^\r\n;]+)/i.exec(head)?.[1]?.trim().toLowerCase() || '',
      body,
    })
    pos = next
  }
  return parts
}

/** <tag>value</tag> from a flat XML document (first match) */
function xmlTag(xml, tag) {
  const m = new RegExp(`<(?:\\w+:)?${tag}>([^<]*)</(?:\\w+:)?${tag}>`).exec(xml)
  return m ? m[1].trim() : undefined
}

function fromXml(xml) {
  const ace = xml.includes('AccessControllerEvent') ? (xml.split(/<AccessControllerEvent[^>]*>/)[1] || '') : ''
  return {
    dateTime: xmlTag(xml, 'dateTime'),
    eventType: xmlTag(xml, 'eventType'),
    macAddress: xmlTag(xml, 'macAddress'),
    AccessControllerEvent: ace ? {
      majorEventType: xmlTag(ace, 'majorEventType'),
      subEventType: xmlTag(ace, 'subEventType'),
      employeeNoString: xmlTag(ace, 'employeeNoString') ?? xmlTag(ace, 'employeeNo'),
      name: xmlTag(ace, 'name'),
      currentVerifyMode: xmlTag(ace, 'currentVerifyMode'),
      attendanceStatus: xmlTag(ace, 'attendanceStatus'),
    } : undefined,
  }
}

/** The event document inside a push, whatever the encoding; null if none */
export function extractEventDoc(contentType, body) {
  const type = String(contentType || '').toLowerCase()
  const asText = (b) => (Buffer.isBuffer(b) ? b.toString('utf8') : typeof b === 'string' ? b : '')
  const parseText = (text) => {
    const s = text.trim()
    if (s.startsWith('{')) { try { return JSON.parse(s) } catch { return null } }
    if (s.startsWith('<')) return fromXml(s)
    return null
  }
  if (type.startsWith('multipart/')) {
    const parts = parseMultipart(Buffer.isBuffer(body) ? body : Buffer.from(asText(body)), contentType)
    for (const p of parts) {
      if (p.type.startsWith('image/')) continue
      const doc = parseText(p.body.toString('utf8'))
      if (doc) return doc
    }
    return null
  }
  if (body && typeof body === 'object' && !Buffer.isBuffer(body)) return body // already JSON
  return parseText(asText(body))
}

/** Device time string → Date. No offset given → the terminal's clock is Tashkent's. */
export function parseDeviceTime(s) {
  if (!s) return null
  const str = String(s).trim()
  const withZone = /([+-]\d{2}:?\d{2}|Z)$/.test(str) ? str : `${str}+05:00`
  const d = new Date(withZone)
  return Number.isNaN(d.getTime()) ? null : d
}

/**
 * One push → what happened.
 *   { kind: 'access', employeeNo, name, at, verifyMode, major, minor }
 *   { kind: 'heartbeat' } | { kind: 'other', … }
 */
export function readHikEvent(doc) {
  if (!doc || typeof doc !== 'object') return { kind: 'other' }
  const type = String(doc.eventType || '')
  if (/heartbeat/i.test(type)) return { kind: 'heartbeat' }
  const ace = doc.AccessControllerEvent
  if (!ace) return { kind: 'other', eventType: type }
  return toAccess({
    major: ace.majorEventType, minor: ace.subEventType,
    employeeNo: ace.employeeNoString ?? ace.employeeNo,
    name: ace.name, verifyMode: ace.currentVerifyMode,
    attendanceStatus: ace.attendanceStatus,
    time: doc.dateTime,
  })
}

function toAccess({ major, minor, employeeNo, name, verifyMode, attendanceStatus, time }) {
  const mj = Number(major), mn = Number(minor)
  const no = employeeNo == null ? '' : String(employeeNo).trim()
  const at = parseDeviceTime(time)
  const base = { major: mj, minor: mn, employeeNo: no, name: name || null, at, verifyMode: verifyMode || null }
  if (mj !== 5 || !no || !at) return { kind: 'other', ...base }
  if (PASS_MINORS.has(mn)) return { kind: 'access', ...base }
  // Unknown code with a person and an attendance status: firmware we haven't
  // seen — count it, unless it is a known refusal.
  if (!FAIL_MINORS.has(mn) && attendanceStatus) return { kind: 'access', ...base }
  return { kind: 'other', ...base }
}

// ─── Calling the terminal ─────────────────────────────────────────────────

const md5 = (s) => createHash('md5').update(s).digest('hex')

/** 'http://1.2.3.4:8080', '1.2.3.4:8080', 'host' → URL origin, or null */
export function normalizeAddress(input) {
  let s = String(input || '').trim()
  if (!s) return null
  if (!/^https?:\/\//i.test(s)) s = `http://${s}`
  try {
    const u = new URL(s)
    if (u.username || u.password) return null
    return u.origin
  } catch {
    return null
  }
}

export function isPrivateIp(ip) {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase()
    if (v.startsWith('::ffff:')) return isPrivateIp(v.slice(7))
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80')
  }
  const [a, b] = ip.split('.').map(Number)
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224
}

/**
 * The server calls this address on an admin's word — it must be the office's
 * public address, never something inside the server's own network (the
 * database, the API itself).
 */
export async function assertPublicAddress(origin, { allowPrivate = false } = {}) {
  if (allowPrivate) return
  const host = new URL(origin).hostname.replace(/^\[|\]$/g, '')
  let ips
  if (isIP(host)) ips = [host]
  else {
    if (!host.includes('.') || /\.(local|internal|lan)$/i.test(host)) throw new Error('Укажите внешний IP-адрес или домен офиса')
    try {
      ips = (await lookup(host, { all: true })).map(r => r.address)
    } catch {
      throw new Error(`Адрес ${host} не найден`)
    }
  }
  if (ips.some(isPrivateIp)) {
    throw new Error('Это внутренний адрес сети. Укажите внешний IP офиса и порт, проброшенный на терминал в роутере')
  }
}

function digestHeader(challenge, { username, password, method, uri }) {
  const get = (k) => new RegExp(`${k}="?([^",]+)"?`, 'i').exec(challenge)?.[1]
  const realm = get('realm') || ''
  const nonce = get('nonce') || ''
  const opaque = get('opaque')
  const qop = /qop="?([^"]+)"?/i.exec(challenge)?.[1]?.split(',').map(s => s.trim()).includes('auth') ? 'auth' : null
  const nc = '00000001'
  const cnonce = randomBytes(8).toString('hex')
  const ha1 = md5(`${username}:${realm}:${password}`)
  const ha2 = md5(`${method}:${uri}`)
  const response = qop ? md5(`${ha1}:${nonce}:${nc}:${cnonce}:${qop}:${ha2}`) : md5(`${ha1}:${nonce}:${ha2}`)
  return [
    `Digest username="${username}"`, `realm="${realm}"`, `nonce="${nonce}"`, `uri="${uri}"`,
    'algorithm=MD5', `response="${response}"`,
    ...(qop ? [`qop=${qop}`, `nc=${nc}`, `cnonce="${cnonce}"`] : []),
    ...(opaque ? [`opaque="${opaque}"`] : []),
  ].join(', ')
}

export class DeviceError extends Error {}

/**
 * An ISAPI request with Digest (or Basic) auth.
 * @returns {Promise<{ status: number, text: string, json: any }>}
 */
export async function isapi(device, method, path, { json, body, contentType, timeoutMs = 10_000 } = {}) {
  const origin = normalizeAddress(device.address)
  if (!origin) throw new DeviceError('У терминала не указан адрес')
  const url = origin + path
  const payload = json !== undefined ? Buffer.from(JSON.stringify(json)) : body
  const type = json !== undefined ? 'application/json' : contentType
  const send = async (auth) => {
    try {
      return await fetch(url, {
        method,
        headers: { ...(type && { 'Content-Type': type }), ...(auth && { Authorization: auth }) },
        body: payload,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (err) {
      throw new DeviceError(err?.name === 'TimeoutError'
        ? 'Терминал не ответил: проверьте адрес, порт и проброс порта в роутере'
        : 'Нет связи с терминалом: проверьте адрес, порт и проброс порта в роутере')
    }
  }
  let res = await send(null)
  if (res.status === 401) {
    const challenge = res.headers.get('www-authenticate') || ''
    await res.arrayBuffer().catch(() => {})
    const user = device.username || 'admin'
    const pass = device.password || ''
    const auth = /^digest/i.test(challenge)
      ? digestHeader(challenge, { username: user, password: pass, method, uri: path })
      : `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
    res = await send(auth)
    if (res.status === 401) throw new DeviceError('Терминал не принял логин или пароль')
  }
  const text = await res.text()
  let parsed = null
  try { parsed = text.trim().startsWith('{') ? JSON.parse(text) : null } catch { parsed = null }
  return { status: res.status, text, json: parsed }
}

/** ISAPI's own error text for a failed call */
function isapiError(r) {
  const j = r.json || {}
  const xmlMsg = xmlTag(r.text || '', 'subStatusCode') || xmlTag(r.text || '', 'statusString')
  return j.subStatusCode || j.errorMsg || j.statusString || xmlMsg || `HTTP ${r.status}`
}
const okResult = (r) => r.status >= 200 && r.status < 300 && (!r.json || r.json.statusCode == null || Number(r.json.statusCode) === 1)

/** Model / serial — also the «check connection» call */
export async function deviceInfo(device) {
  const r = await isapi(device, 'GET', '/ISAPI/System/deviceInfo')
  if (r.status === 404) throw new DeviceError('По этому адресу отвечает не терминал Hikvision')
  if (!okResult(r)) throw new DeviceError(`Терминал ответил ошибкой: ${isapiError(r)}`)
  return {
    model: xmlTag(r.text, 'model') || null,
    serial: xmlTag(r.text, 'serialNumber') || null,
    firmware: xmlTag(r.text, 'firmwareVersion') || null,
    name: xmlTag(r.text, 'deviceName') || null,
  }
}

/** Hikvision limits a person's name to 32 bytes on many models */
function shortName(name) {
  let s = String(name || '').trim() || 'Сотрудник'
  while (Buffer.byteLength(s) > 32) s = s.slice(0, -1)
  return s
}

/** Add the person, or update them if the number is already there */
export async function upsertPerson(device, { employeeNo, name }) {
  const UserInfo = {
    employeeNo: String(employeeNo),
    name: shortName(name),
    userType: 'normal',
    Valid: { enable: true, beginTime: '2020-01-01T00:00:00', endTime: '2037-12-31T23:59:59', timeType: 'local' },
    doorRight: '1',
    RightPlan: [{ doorNo: 1, planTemplateNo: '1' }],
  }
  let r = await isapi(device, 'POST', '/ISAPI/AccessControl/UserInfo/Record?format=json', { json: { UserInfo } })
  if (okResult(r)) return
  if (/exist/i.test(isapiError(r))) {
    r = await isapi(device, 'PUT', '/ISAPI/AccessControl/UserInfo/Modify?format=json', { json: { UserInfo } })
    if (okResult(r)) return
  }
  throw new DeviceError(`Не удалось добавить сотрудника на терминал: ${isapiError(r)}`)
}

function faceForm(employeeNo, jpeg) {
  const boundary = `----interno${randomBytes(8).toString('hex')}`
  const meta = JSON.stringify({ faceLibType: 'blackFD', FDID: '1', FPID: String(employeeNo) })
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="FaceDataRecord"\r\nContent-Type: application/json\r\n\r\n${meta}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="img"; filename="face.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`),
    jpeg,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ])
  return { body, contentType: `multipart/form-data; boundary=${boundary}` }
}

/** Upload (or replace) the person's face photo — JPEG, up to ~200 KB */
export async function uploadFace(device, { employeeNo, jpeg }) {
  // FDSetUp adds or replaces; older firmware only has FaceDataRecord (add)
  let form = faceForm(employeeNo, jpeg)
  let r = await isapi(device, 'PUT', '/ISAPI/Intelligent/FDLib/FDSetUp?format=json', { ...form, timeoutMs: 20_000 })
  if (okResult(r)) return
  if (r.status === 404 || /notSupport|invalidOperation/i.test(isapiError(r))) {
    form = faceForm(employeeNo, jpeg)
    r = await isapi(device, 'POST', '/ISAPI/Intelligent/FDLib/FaceDataRecord?format=json', { ...form, timeoutMs: 20_000 })
    if (okResult(r)) return
  }
  const why = isapiError(r)
  if (/face|model|quality|picture|image/i.test(why)) {
    throw new DeviceError(`Терминал не принял фото (${why}): нужно чёткое фото лица анфас, без очков и головного убора, при хорошем свете`)
  }
  throw new DeviceError(`Не удалось загрузить фото на терминал: ${why}`)
}

/** Remove the person (and their face) from the terminal */
export async function deletePerson(device, { employeeNo }) {
  const r = await isapi(device, 'PUT', '/ISAPI/AccessControl/UserInfo/Delete?format=json', {
    json: { UserInfoDelCond: { EmployeeNoList: [{ employeeNo: String(employeeNo) }] } },
  })
  if (!okResult(r)) throw new DeviceError(`Не удалось удалить сотрудника с терминала: ${isapiError(r)}`)
}

const deviceTime = (d) => new Date(d.getTime() + 5 * 3600_000).toISOString().slice(0, 19) + '+05:00'

/**
 * The terminal's event log between two moments: recognised people only.
 * @returns {Promise<Array<{ employeeNo, name, at, verifyMode }>>}
 */
export async function fetchAccessEvents(device, { from, to, max = 5000 }) {
  const out = []
  const searchID = randomBytes(8).toString('hex')
  let position = 0
  for (let page = 0; page < 200 && out.length < max; page++) {
    const r = await isapi(device, 'POST', '/ISAPI/AccessControl/AcsEvent?format=json', {
      json: { AcsEventCond: {
        searchID, searchResultPosition: position, maxResults: 30,
        major: 5, minor: 0, startTime: deviceTime(from), endTime: deviceTime(to),
      } },
      timeoutMs: 20_000,
    })
    if (!okResult(r) || !r.json?.AcsEvent) throw new DeviceError(`Терминал не отдал журнал событий: ${isapiError(r)}`)
    const ev = r.json.AcsEvent
    const list = ev.InfoList || []
    for (const it of list) {
      const e = toAccess({
        major: it.major, minor: it.minor, employeeNo: it.employeeNoString ?? it.employeeNo,
        name: it.name, verifyMode: it.currentVerifyMode, attendanceStatus: it.attendanceStatus, time: it.time,
      })
      if (e.kind === 'access') out.push(e)
    }
    position += Number(ev.numOfMatches ?? list.length) || 0
    if (ev.responseStatusStrg !== 'MORE' || !list.length) break
  }
  return out
}
