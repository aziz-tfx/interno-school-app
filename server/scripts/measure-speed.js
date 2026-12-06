// Speed check on the live server — run by deploy/ops/023-measure-speed.sh.
// Read-only: only GET requests and SELECTs; prints one JSON object.
//
//   node scripts/measure-speed.js logs  < api log lines   → real users' response times
//   node scripts/measure-speed.js bench                    → page open: old way vs new way
//
// Nothing personal is printed: counts, sizes and timings only.
//
// bench needs API (e.g. http://api:3000), JWT_SECRET and, in BENCH_USER,
// "<employee id>,<tenant>,<token version>" of an owner — the script signs a
// short-lived token for it itself, so no password is needed or stored.

import { createHmac } from 'node:crypto'

const mode = process.argv[2]
const pct = (xs, p) => {
  if (!xs.length) return null
  const s = [...xs].sort((a, b) => a - b)
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 10) / 10
}
const stats = (xs) => ({ n: xs.length, p50: pct(xs, 50), p90: pct(xs, 90), p99: pct(xs, 99) })

// ─── Real requests, from the API's own log ───────────────────────────────

function routeOf(method, url) {
  const path = String(url).split('?')[0]
  if (method === 'OPTIONS') return 'OPTIONS (CORS preflight)'
  let m
  if ((m = path.match(/^\/api\/collections\/[^/]+\/changes$/))) return `${method} /collections/:name/changes`
  if ((m = path.match(/^\/api\/collections\/([^/]+)$/))) {
    const big = ['students', 'payments'].includes(decodeURIComponent(m[1]))
    return `${method} /collections/${big ? decodeURIComponent(m[1]) : ':other'}${method === 'GET' ? ' (whole list)' : ''}`
  }
  if (path.match(/^\/api\/collections\/[^/]+\/[^/]+$/)) return `${method} /collections/:name/:id`
  if (path === '/api/batch') return 'POST /batch'
  if (path.startsWith('/api/realtime')) return null // streams: their "time" is how long they stayed open
  if (path === '/api/health') return null
  return `${method} ${path.replace(/^\/api/, '').replace(/\/[0-9a-zA-Z_-]{12,}/g, '/:id')}`
}

async function logs() {
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const cutoff = Date.parse(process.env.DEPLOYED_AT || '2026-12-04T17:05:00Z')
  const urls = new Map() // reqId → { method, url }
  const out = { before: {}, after: {} }
  let first = Infinity, last = 0, lines = 0
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue
    let e
    try { e = JSON.parse(line) } catch { continue }
    if (e.req && e.reqId != null) { urls.set(e.reqId, e.req); continue }
    if (e.responseTime == null || e.reqId == null) continue
    const req = urls.get(e.reqId)
    urls.delete(e.reqId)
    if (!req) continue
    const route = routeOf(req.method, req.url)
    if (!route) continue
    lines++
    first = Math.min(first, e.time); last = Math.max(last, e.time)
    const side = e.time < cutoff ? out.before : out.after
    ;(side[route] ||= []).push(e.responseTime)
  }
  const summarize = (side) => Object.fromEntries(
    Object.entries(side).sort((a, b) => b[1].length - a[1].length).slice(0, 25).map(([k, v]) => [k, stats(v)])
  )
  return {
    logFrom: Number.isFinite(first) ? new Date(first).toISOString() : null,
    logTo: last ? new Date(last).toISOString() : null,
    requests: lines,
    deployedAt: new Date(cutoff).toISOString(),
    before: summarize(out.before),
    after: summarize(out.after),
  }
}

// ─── Opening the app: the old way and the new way ────────────────────────

const COLLECTIONS = ['students', 'payments', 'groups', 'courses', 'branches', 'teachers', 'rooms', 'schedule', 'employees']

function token() {
  const [sub, tid, v] = String(process.env.BENCH_USER || '').split(',')
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url')
  const now = Math.floor(Date.now() / 1000)
  const body = `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub, tid, v: Number(v), iat: now, exp: now + 600 })}`
  return `${body}.${createHmac('sha256', process.env.JWT_SECRET).update(body).digest('base64url')}`
}

async function bench() {
  const API = process.env.API || 'http://api:3000'
  const headers = { authorization: `Bearer ${token()}`, 'accept-encoding': 'identity' }
  const get = async (path, extra = {}) => {
    const res = await fetch(API + path, { headers: { ...headers, ...extra } })
    const text = await res.text()
    if (!res.ok) throw new Error(`${path}: ${res.status} ${text.slice(0, 100)}`)
    return text
  }
  const timed = async (fn) => { const t = performance.now(); const r = await fn(); return { ms: performance.now() - t, ...r } }

  // Old app: every collection read whole, 5000 per page
  const oldWay = () => timed(async () => {
    let bytes = 0, rows = 0
    const per = {}
    await Promise.all(COLLECTIONS.map(async (c) => {
      for (let off = 0; ; off += 5000) {
        const t = await get(`/api/collections/${c}?limit=5000&offset=${off}`)
        const n = JSON.parse(t).length
        bytes += t.length; rows += n; per[c] = (per[c] || 0) + n
        if (n < 5000) break
      }
    }))
    return { bytes, rows, per }
  })
  // New app, first time on this device: the same, through /changes
  const cursors = {}
  const newFirst = () => timed(async () => {
    let bytes = 0
    await Promise.all(COLLECTIONS.map(async (c) => {
      const t = await get(`/api/collections/${c}/changes`, { 'x-sync': '0' })
      const r = JSON.parse(t)
      cursors[c] = r.cursor
      bytes += t.length
      for (let next = r.next; next;) {
        const p = await get(`/api/collections/${c}/changes`, { 'x-sync': `0;${encodeURIComponent(next)}` })
        bytes += p.length
        next = JSON.parse(p).next
      }
    }))
    return { bytes }
  })
  // New app, every later visit: the saved copy is on screen already; only what changed is asked for
  const newRepeat = () => timed(async () => {
    let bytes = 0, rows = 0
    await Promise.all(COLLECTIONS.map(async (c) => {
      const t = await get(`/api/collections/${c}/changes`, { 'x-sync': String(cursors[c]) })
      bytes += t.length; rows += JSON.parse(t).rows.length
    }))
    return { bytes, rows }
  })

  const runs = { old: [], newFirst: [], newRepeat: [] }
  let shape = null
  for (let i = 0; i < 3; i++) {
    const o = await oldWay(); runs.old.push(o); shape = o.per
    runs.newFirst.push(await newFirst())
    runs.newRepeat.push(await newRepeat())
    await new Promise(r => setTimeout(r, 1500))
  }
  const sum = (rs) => ({
    ms: Math.round(pct(rs.map(r => r.ms), 50)),
    kb: Math.round(rs[rs.length - 1].bytes / 1024),
    ...(rs[0].rows != null && { rows: rs[rs.length - 1].rows }),
  })
  return {
    note: 'server side, no internet in between; KB uncompressed (Caddy gzips on the way to the browser)',
    rows: shape,
    oldWayFullLoad: sum(runs.old),
    newFirstVisit: sum(runs.newFirst),
    newRepeatVisit: sum(runs.newRepeat),
  }
}

const result = mode === 'logs' ? await logs() : mode === 'bench' ? await bench() : { error: 'usage: logs | bench' }
process.stdout.write(JSON.stringify(result))
