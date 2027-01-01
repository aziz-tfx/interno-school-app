// Live updates — replaces Firestore onSnapshot().
//
// Table triggers NOTIFY 'changes' with {table, tenant, id, op} (see
// 001_core.sql). One LISTEN connection per process fans these out over
// Server-Sent Events to the browsers of that school.
//
// NOTIFY carries only ids (payloads are capped at 8 KB). For the document
// tables the changed rows are read here once and sent along with the event
// to everyone allowed to see them, so a browser shows the change at once
// instead of asking for the document back. A student gets a row only when
// the access rules of collections.js say it is theirs; otherwise the event
// says `hidden` (drop it if you have it). CRM tables still send ids only.
//
// EventSource can't send an Authorization header and tokens in URLs end up
// in access logs, so the client first trades its JWT for a single-use
// ticket (valid 60 s) and opens the stream with that.

import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { getCollection, canRead, TABLE_TO_COLLECTION, isStudent, ownsDoc } from './collections.js'
import { CRM_LIVE_ROLES } from './crm/access.js'
import { V_SQL, listDataSql } from './documents.js'

const TICKET_TTL_MS = 60_000
const HEARTBEAT_MS = 25_000 // keep proxies from closing idle streams
const MAX_INLINE = 256 * 1024
const BATCH_MS = 15         // changes of one write (a batch, a sale) are read back together
const CRM_TABLES = new Set(['crm_leads', 'crm_tasks', 'crm_activities', 'crm_stages', 'crm_files', 'crm_contacts', 'payment_plans', 'payment_plan_requests',
  'crm_agent_status', 'crm_notices', 'crm_open_lessons', 'crm_lesson_bookings',
  'crm_channels', 'crm_conversations', 'crm_messages', 'crm_templates', 'crm_calls', 'crm_pbx'])
// Staff-only channel that isn't a table: "the school's amoCRM changed" (amoLive.js)
const STAFF_CHANNELS = new Set(['amo'])

export function createRealtime({ databaseUrl, pool, log }) {
  const tickets = new Map()     // ticket → { user, expiresAt }
  const watchers = new Set()    // fn(evt): the server's own interest in changes
  const subscribers = new Set() // { user, tables:Set, send, close }
  let listener = null
  let stopped = false

  async function connect(attempt = 0) {
    if (stopped) return
    const client = new pg.Client({ connectionString: databaseUrl })
    client.on('notification', (msg) => {
      let evt
      try { evt = JSON.parse(msg.payload) } catch { return }
      enqueue(evt)
    })
    client.on('error', (err) => {
      log.error({ err }, 'realtime listener lost')
      listener = null
      client.end().catch(() => {})
      setTimeout(() => connect(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt))
    })
    try {
      await client.connect()
      await client.query('LISTEN changes')
      listener = client
    } catch (err) {
      log.error({ err }, 'realtime listener connect failed')
      client.end().catch(() => {})
      setTimeout(() => connect(attempt + 1), Math.min(30_000, 1000 * 2 ** attempt))
    }
  }

  // ── From a notification to the browsers ──────────────────────────────
  let queue = []
  let flushTimer = null
  let flushing = Promise.resolve()

  function enqueue(evt) {
    queue.push(evt)
    if (!flushTimer) flushTimer = setTimeout(() => { flushing = flushing.then(flush) }, BATCH_MS)
  }

  /** Is anyone listening to this table in this school? */
  function watched(evt) {
    for (const sub of subscribers) {
      if (sub.user.tenantId === evt.tenant && sub.tables.has(evt.table)) return true
    }
    return false
  }

  async function flush() {
    flushTimer = null
    const events = queue
    queue = []
    // Rows to read back: document tables only, and only if someone will get them
    const wanted = new Map() // table → Set(id)
    for (const evt of events) {
      if (evt.op === 'delete' || !TABLE_TO_COLLECTION[evt.table] || !pool || !watched(evt)) continue
      if (!wanted.has(evt.table)) wanted.set(evt.table, new Set())
      wanted.get(evt.table).add(evt.id)
    }
    const found = new Map() // 'table/id' → row
    const read = new Set()  // tables read back successfully
    await Promise.all([...wanted].map(async ([table, ids]) => {
      try {
        const { rows } = await pool.query(
          `SELECT id, tenant_id, ${listDataSql(table)} AS data, ${V_SQL} AS v FROM ${table} WHERE id = ANY($1::text[])`, [[...ids]]
        )
        for (const row of rows) found.set(`${table}/${row.id}`, row)
        read.add(table)
      } catch (err) {
        log.error({ err, table }, 'realtime: reading changed rows failed') // events go out without data
      }
    }))
    for (const evt of events) {
      const row = found.get(`${evt.table}/${evt.id}`)
      // Written and already deleted again: its delete event is on the way,
      // and without the row there is nothing to show in between.
      if (!row && evt.op !== 'delete' && read.has(evt.table) && wanted.get(evt.table)?.has(evt.id)) continue
      dispatch(evt, row)
    }
  }

  function dispatch(evt, row) {
    for (const fn of watchers) fn(evt)
    const name = TABLE_TO_COLLECTION[evt.table]
    const col = name ? getCollection(name) : null
    const base = { collection: name || evt.table, id: evt.id, op: evt.op }
    let withData = null // serialised once, shared by every staff subscriber
    for (const sub of subscribers) {
      if (sub.user.tenantId !== evt.tenant) continue
      // A change to the subscriber's own employee record (fired, password
      // changed) → drop the stream; the client must log in again.
      if (evt.table === 'employees' && evt.id === sub.user.employeeId) sub.recheck()
      if (!sub.tables.has(evt.table)) continue
      if (!col || !row || row.tenant_id !== evt.tenant) { sub.send(base); continue }
      // Same rule as ownRowSql(): which rows a student may read
      if (isStudent(sub.user) && col.studentKey && !col.studentReadAll && !ownsDoc(col, sub.user, row.id, row.data)) {
        sub.send({ ...base, hidden: true })
        continue
      }
      withData ??= JSON.stringify({ ...base, data: row.data, v: row.v })
      // A very large document is left for the browser to fetch (compressed)
      // rather than pushed whole to every open tab on each change.
      if (withData.length > MAX_INLINE) sub.send(base)
      else sub.sendRaw(withData)
    }
  }

  function issueTicket(user) {
    const now = Date.now()
    for (const [t, v] of tickets) if (v.expiresAt < now) tickets.delete(t)
    const ticket = randomBytes(24).toString('base64url')
    tickets.set(ticket, { user, expiresAt: now + TICKET_TTL_MS })
    return ticket
  }

  function redeemTicket(ticket) {
    const entry = tickets.get(ticket)
    tickets.delete(ticket)
    return entry && entry.expiresAt >= Date.now() ? entry.user : null
  }

  /** Tables a user may watch, from the requested Firestore/CRM names. */
  function allowedTables(user, names) {
    const tables = new Set()
    for (const name of names) {
      // Only ids travel here; what is behind them is asked for with the rights checked
      if (CRM_TABLES.has(name)) {
        if (CRM_LIVE_ROLES.has(user.role)) tables.add(name)
        continue
      }
      if (STAFF_CHANNELS.has(name)) {
        if (!isStudent(user)) tables.add(name)
        continue
      }
      const col = getCollection(name)
      if (col && canRead(col, user)) tables.add(col.table)
    }
    return tables
  }

  return {
    start: () => connect(),
    async stop() {
      stopped = true
      clearTimeout(flushTimer)
      queue = []
      for (const sub of subscribers) sub.close()
      await listener?.end().catch(() => {})
    },
    /** fn({ table, tenant, id, op }) on every change; returns the way to stop. */
    watch(fn) { watchers.add(fn); return () => watchers.delete(fn) },
    issueTicket,
    redeemTicket,
    allowedTables,
    /** Attach an SSE stream; returns an unsubscribe function. */
    subscribe(user, tables, raw, recheck, headers = {}) {
      raw.writeHead(200, {
        ...headers, // CORS headers set by @fastify/cors before the reply was hijacked
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      raw.write(`event: ready\ndata: ${JSON.stringify({ collections: [...tables].map(t => TABLE_TO_COLLECTION[t] || t) })}\n\n`)
      const sub = {
        user,
        tables,
        send: (data) => raw.write(`event: change\ndata: ${JSON.stringify(data)}\n\n`),
        sendRaw: (json) => raw.write(`event: change\ndata: ${json}\n\n`),
        close: () => { cleanup(); raw.end() },
        recheck: async () => { if (!(await recheck())) sub.close() },
      }
      const heartbeat = setInterval(() => raw.write(': ping\n\n'), HEARTBEAT_MS)
      const cleanup = () => { clearInterval(heartbeat); subscribers.delete(sub) }
      raw.on('close', cleanup)
      subscribers.add(sub)
      return cleanup
    },
    get size() { return subscribers.size },
  }
}

export default async function realtimeRoutes(app, { pool, realtime }) {
  app.post('/api/realtime/ticket', { preHandler: app.authenticate }, async (req) => ({
    ticket: realtime.issueTicket(req.user),
  }))

  // GET /api/realtime?ticket=…&collections=students,payments,crm_leads
  app.get('/api/realtime', async (req, reply) => {
    const user = realtime.redeemTicket(String(req.query.ticket || ''))
    if (!user) return reply.code(401).send({ error: 'Недействительный тикет' })
    const names = String(req.query.collections || '').split(',').map(s => s.trim()).filter(Boolean)
    const tables = realtime.allowedTables(user, names)

    const recheck = async () => {
      const { rows } = await pool.query(
        `SELECT 1 FROM employees WHERE id = $1 AND token_version = $2
           AND coalesce(status, '') NOT IN ('fired', 'pending', 'rejected')
           AND coalesce((data->>'deleted')::boolean, false) = false`,
        [user.employeeId, user.tokenVersion]
      )
      return rows.length > 0
    }

    reply.hijack()
    realtime.subscribe(user, tables, reply.raw, recheck, reply.getHeaders())
  })
}
