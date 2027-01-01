// What every channel has in common. A channel module (telegram.js,
// instagram.js) knows only its own API and gives:
//
//   parse(payload)                   → events, see below
//   send(channel, message)           → { externalId }     throws ChannelError
//   fetchFile(channel, attachment)   → { buf, mime, name }
//   profile(channel, personId)       → { name, username } (may be empty)
//   check(channel)                   → { name, … }        throws ChannelError
//   splitText(text)                  → parts the channel accepts
//
// `channel` is a crm_channels row with `creds`, its decrypted credentials.
//
// Events (personId — the client's number in the channel):
//   { type: 'message', accountId, personId, externalId, at, kind: 'direct' | 'comment', echo,
//     text, attachments: [{ type, url | ref, name, mime, size }], replyTo, name, username, phone, meta }
//   { type: 'edited', accountId, personId, externalId, text }
//   { type: 'deleted', … }, { type: 'read', …, at }, { type: 'reaction', …, emoji }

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

export async function download(url, init = {}, max = MAX_FILE) {
  if (!/^https:\/\//i.test(String(url))) throw new ChannelError('rejected', 'file', 'нет ссылки на файл')
  const r = await request(url, { timeoutMs: 60_000, ...init })
  if (!r.ok) throw new ChannelError(r.status >= 500 || r.status === 429 ? 'retry' : 'rejected', 'file', `файл: ответ ${r.status}`)
  if (Number(r.headers.get('content-length')) > max) throw new ChannelError('rejected', 'file_big', 'файл больше 25 МБ')
  const buf = Buffer.from(await r.arrayBuffer())
  if (buf.length > max) throw new ChannelError('rejected', 'file_big', 'файл больше 25 МБ')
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

/** image | video | audio | file, by the mime type. */
export const fileKind = (mime) => /^(image|video|audio)\//.exec(mime || '')?.[1] || 'file'
