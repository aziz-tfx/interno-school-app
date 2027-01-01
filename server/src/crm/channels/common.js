// What every channel has in common. A channel module (telegram.js,
// instagram.js) knows only its own API and gives:
//
//   parse(payload)                   → events, see below
//   send(channel, message)           → { externalId }     throws ChannelError
//   fetchFile(channel, attachment)   → { buf, mime, name }
//   profile(channel, personId)       → { name, username } (may be empty)
//   check(channel)                   → { name, … }        throws ChannelError
//   splitText(text)                  → parts the channel accepts
//   disconnect(channel, { url })     `url` — our address for Telegram
//
// `channel` is a crm_channels row with `creds`, its decrypted credentials.
//
// Events (personId — the client's number in the channel):
//   { type: 'message', accountId, personId, externalId, at, kind: 'direct' | 'comment', echo,
//     text, attachments: [{ type, url | ref, name, mime, size }], replyTo, name, username, phone, meta }
//   { type: 'edited', accountId, personId, externalId, text }
//   { type: 'deleted', … }, { type: 'read', …, at }, { type: 'reaction', …, emoji }

import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { isPrivateIp } from '../../timeclock/hikvision.js'

/**
 * kind:  rejected — not delivered, sending again won't help
 *        retry    — certainly not delivered, try later
 *        unclear  — it may have been delivered: never sent again by itself
 *        auth     — the key doesn't work any more
 * code:  what the site tells the person (crm.chat.err.*)
 */
export class ChannelError extends Error {
  constructor(kind, code, detail = '', { retryAfter = null } = {}) {
    super(detail || code)
    Object.assign(this, { kind, code, detail: String(detail).slice(0, 500), retryAfter })
  }
}

const NEVER_LEFT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])

/** fetch() whose failures say whether the request could have got through. */
export async function request(url, { timeoutMs = 20_000, ...init } = {}) {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
  } catch (err) {
    const code = err.cause?.code || err.code || err.name
    throw new ChannelError(NEVER_LEFT.has(code) ? 'retry' : 'unclear', 'network', `нет ответа: ${code}`)
  }
}

export const MAX_FILE = 25 * 1024 * 1024

const MAX_HOPS = 5

/** The address came with an event: never something inside the server's own network. */
export async function publicOnly(url) {
  if (!URL.canParse(url) || new URL(url).protocol !== 'https:') throw new ChannelError('rejected', 'file', 'нет ссылки на файл')
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '')
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true }).catch(() => [])).map(a => a.address) // no such name → the request itself fails
  if (ips.some(isPrivateIp)) throw new ChannelError('rejected', 'file', 'внутренний адрес')
}

export async function download(url, init = {}, max = MAX_FILE) {
  let r
  for (let hop = 0; ; hop++) {
    await publicOnly(String(url))
    r = await request(String(url), { timeoutMs: 60_000, ...init, redirect: 'manual' })
    const next = r.status >= 300 && r.status < 400 && r.headers.get('location')
    if (!next) break
    if (hop >= MAX_HOPS) throw new ChannelError('rejected', 'file', 'слишком много переадресаций')
    url = new URL(next, url)
  }
  if (!r.ok) throw new ChannelError(r.status >= 500 || r.status === 429 ? 'retry' : 'rejected', 'file', `файл: ответ ${r.status}`)
  if (Number(r.headers.get('content-length')) > max) throw new ChannelError('rejected', 'file_big', 'файл больше 25 МБ')
  const chunks = []
  let size = 0
  try {
    for await (const chunk of r.body || []) {
      size += chunk.length
      if (size > max) throw new ChannelError('rejected', 'file_big', 'файл больше 25 МБ')
      chunks.push(chunk)
    }
  } catch (err) {
    throw err instanceof ChannelError ? err : new ChannelError('retry', 'file', `файл не загрузился: ${err.message}`)
  }
  const buf = Buffer.concat(chunks)
  return { buf, mime: (r.headers.get('content-type') || '').split(';')[0] || null }
}

/** Cut a text into parts that `fits` accepts, at a line, a sentence or a word. */
export function splitBy(text, fits) {
  const parts = []
  let rest = String(text).trim()
  while (rest && !fits(rest)) {
    const chars = [...rest]
    let lo = 1, hi = chars.length // the longest head that fits
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2)
      if (fits(chars.slice(0, mid).join(''))) lo = mid; else hi = mid - 1
    }
    const head = chars.slice(0, lo).join('')
    const at = [head.lastIndexOf('\n'), Math.max(head.lastIndexOf('. '), head.lastIndexOf('! '), head.lastIndexOf('? ')) + 1, head.lastIndexOf(' ')]
      .find(i => i > head.length / 3)
    const cut = at || head.length
    parts.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) parts.push(rest)
  return parts
}

const PICTURES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']
const plain = (mime) => String(mime || '').toLowerCase().split(';')[0].trim()

/** image | video | audio | file, by the mime type. SVG is a file: opened in a browser, it can run a script. */
export function fileKind(mime) {
  const m = plain(mime)
  return PICTURES.includes(m) ? 'image' : /^(video|audio)\/[\w.+-]+$/.exec(m)?.[1] || 'file'
}

/** What a file from outside may be served as: nothing a browser would run as a page. */
export const safeMime = (mime) => (fileKind(mime) !== 'file' || plain(mime) === 'application/pdf' ? plain(mime) : 'application/octet-stream')
