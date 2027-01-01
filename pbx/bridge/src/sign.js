// How the CRM and the bridge know each other: every request is signed with the
// shared secret, lives five minutes and is accepted once. The same
// file is in pbx/bridge/src and in server/src/crm/pbx; a test keeps them equal.

import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto'

const LIVES_MS = 5 * 60_000
export const sha = (body) => createHash('sha256').update(body || '').digest('hex')
const mac = (secret, method, path, time, id, hash) => createHmac('sha256', secret).update([method, path, time, id, hash].join('\n')).digest('hex')

/** Headers for a request; `path` with its query, `body` — a string or a Buffer. */
export function signed(secret, method, path, body = '', now = Date.now()) {
  const id = randomUUID(), hash = sha(body)
  return { 'x-pbx-time': String(now), 'x-pbx-id': id, 'x-pbx-hash': hash, 'x-pbx-sign': mac(secret, method, path, String(now), id, hash) }
}

/**
 * Checks signatures and remembers the ids it has seen. Without `body` only the headers
 * are checked: a stranger's body needn't be read at all. Then compare sha(body) yourself.
 */
export function createChecker() {
  const seen = new Map() // id → when it may be forgotten
  return (secret, { method, path, headers, body }, now = Date.now()) => {
    const time = String(headers['x-pbx-time'] || ''), id = String(headers['x-pbx-id'] || ''), sign = String(headers['x-pbx-sign'] || ''), hash = String(headers['x-pbx-hash'] || '')
    if (!secret || !/^\d{13}$/.test(time) || !/^[\w-]{16,64}$/.test(id) || Math.abs(now - Number(time)) > LIVES_MS) return false
    if (body !== undefined && hash !== sha(body)) return false
    const good = Buffer.from(mac(secret, method, path, time, id, hash)), got = Buffer.from(sign)
    if (good.length !== got.length || !timingSafeEqual(good, got)) return false
    for (const [k, until] of seen) { if (until > now) break; seen.delete(k) }
    if (seen.has(id)) return false
    seen.set(id, now + 2 * LIVES_MS)
    return true
  }
}
