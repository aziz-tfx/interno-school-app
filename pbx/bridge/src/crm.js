// What the bridge asks and tells the CRM.
//
//   settings   read every 30 seconds and when the CRM pokes us; the last ones
//              are on disk: without the CRM calls go on by them
//   route()    whose client is calling — no longer than a second
//   tell()     events; they wait on disk until the CRM takes them, in order

import { mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { signed } from './sign.js'
import { readJson, series, writeJson } from './files.js'

export const EMPTY = { numbers: [], queues: {}, people: [], duty: {}, holidays: [], limits: {}, allow: [] }
const ROUTE_MS = 1000
const EVERY_MS = 30_000
const BATCH = 50
const WAITS = [1, 2, 5, 10, 30] // seconds between tries

export function createCrm({ cfg, log, onSettings, fetch = globalThis.fetch }) {
  const base = new URL(cfg.crmUrl)
  const settingsFile = join(cfg.dirs.data, 'settings.json')
  const crm = { settings: EMPTY, seenAt: null, waiting: 0 }

  async function ask(method, path, body, ms) {
    const full = `${base.pathname.replace(/\/$/, '')}/api/pbx/own/${encodeURIComponent(cfg.tenant)}${path}`
    const text = body === undefined ? '' : JSON.stringify(body)
    const res = await fetch(base.origin + full, {
      method, headers: { ...signed(cfg.secret, method, full, text), ...(text && { 'content-type': 'application/json' }) },
      ...(text && { body: text }), signal: AbortSignal.timeout(ms),
    })
    if (!res.ok) { await res.body?.cancel(); throw Object.assign(new Error(`CRM ответила ${res.status}`), { status: res.status }) }
    crm.seenAt = Date.now()
    return res.json()
  }

  // ─── Settings ────────────────────────────────────────────────────────
  const inTurn = series()
  let timer = null, last = ''
  crm.refresh = () => inTurn(async () => {
    const fresh = { ...EMPTY, ...await ask('GET', '/config', undefined, 10_000) }
    const text = JSON.stringify(fresh)
    if (text === last) return
    last = text
    crm.settings = fresh
    await writeJson(settingsFile, fresh)
    await onSettings(fresh)
  })
  const tick = async () => {
    try { await crm.refresh(); if (tick.failed) { log.info('CRM снова отвечает'); tick.failed = false } } catch (err) {
      if (!tick.failed) { log.error(`настройки из CRM не получены: ${err.message}. Работаем по прежним`); tick.failed = true }
    }
    if (timer !== 'stopped') timer = setTimeout(tick, EVERY_MS)
  }

  // ─── A question about one call ───────────────────────────────────────
  crm.route = async (question) => {
    try { return await ask('POST', '/route', question, ROUTE_MS) } catch (err) {
      log.error(`CRM не ответила про звонок (${err.message}): идём без неё`)
      return {}
    }
  }

  // ─── Events ──────────────────────────────────────────────────────────
  let n = 0, sending = false, again = false, wait = null, failures = 0, writes = Promise.resolve()
  const names = async () => (await readdir(cfg.dirs.outbox).catch(() => [])).filter(f => f.endsWith('.json')).sort()
  crm.tell = (event) => {
    const name = `${String(Date.now()).padStart(15, '0')}-${String(n++ % 1e6).padStart(6, '0')}.json`
    writes = writes.then(() => writeJson(join(cfg.dirs.outbox, name), { at: new Date().toISOString(), ...event })).catch(err => log.error(`событие не записано: ${err.message}`))
    return writes.then(() => { if (!wait) send() })
  }
  async function send() {
    if (sending) { again = true; return }
    sending = true
    again = false
    try {
      for (let files; (files = await names()).length;) {
        crm.waiting = files.length
        const part = files.slice(0, BATCH)
        const events = (await Promise.all(part.map(f => readFile(join(cfg.dirs.outbox, f), 'utf8').then(JSON.parse).catch(() => null)))).filter(Boolean)
        if (events.length) await ask('POST', '/events', { events }, 15_000)
        await Promise.all(part.map(f => unlink(join(cfg.dirs.outbox, f)).catch(() => {})))
        failures = 0
      }
      crm.waiting = 0
    } catch (err) {
      if (!failures) log.error(`события для CRM ждут: ${err.message}`)
      wait = setTimeout(() => { wait = null; send() }, WAITS[Math.min(failures++, WAITS.length - 1)] * 1000)
    } finally { sending = false }
    if (again && !wait) send() // it was written after the last look at the folder
  }

  crm.start = async () => {
    await mkdir(cfg.dirs.outbox, { recursive: true })
    crm.settings = { ...EMPTY, ...await readJson(settingsFile, {}) }
    await onSettings(crm.settings)
    tick()
    send()
  }
  crm.stop = () => { clearTimeout(timer); timer = 'stopped'; clearTimeout(wait) }
  return crm
}
