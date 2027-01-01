// Keys of outside services (Meta, Telegram) kept in the database encrypted:
// AES-256-GCM with a key derived from JWT_SECRET, so a copy of the database
// alone opens nothing. If JWT_SECRET changes, the channels must be connected
// again — open() then returns null.

import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto'

const key = (secret) => Buffer.from(hkdfSync('sha256', secret, 'interno', 'crm-channels', 32))

/** Any JSON value → text safe to store. */
export function seal(secret, value) {
  const iv = randomBytes(12)
  const c = createCipheriv('aes-256-gcm', key(secret), iv)
  const data = Buffer.concat([c.update(JSON.stringify(value), 'utf8'), c.final()])
  return ['v1', iv.toString('base64url'), c.getAuthTag().toString('base64url'), data.toString('base64url')].join('.')
}

/** The value back, or null when it can't be read. */
export function open(secret, text) {
  try {
    const [v, iv, tag, data] = String(text || '').split('.')
    if (v !== 'v1') return null
    const d = createDecipheriv('aes-256-gcm', key(secret), Buffer.from(iv, 'base64url'))
    d.setAuthTag(Buffer.from(tag, 'base64url'))
    return JSON.parse(Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8'))
  } catch {
    return null
  }
}

export const hmac = (secret, text) => createHmac('sha256', secret).update(text).digest('hex')

export function sameText(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''))
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y)
}

/** A short-lived signed note to ourselves: `purpose` keeps one kind from passing for another. */
export function signToken(secret, purpose, data, ttlMs) {
  const body = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + ttlMs })).toString('base64url')
  return `${body}.${hmac(secret, `${purpose}:${body}`)}`
}

export function readToken(secret, purpose, token) {
  const [body, sig] = String(token || '').split('.')
  if (!body || !sameText(sig, hmac(secret, `${purpose}:${body}`))) return null
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
    return data.exp > Date.now() ? data : null
  } catch { return null }
}
