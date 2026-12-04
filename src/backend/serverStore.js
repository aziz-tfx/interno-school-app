// The subset of the Firestore modular API the app uses, implemented over the
// INTERNO server: refs/queries map to /api/collections, writes to PUT/PATCH/
// POST, writeBatch to /api/batch, and onSnapshot to a local copy that is
// shown at once, brought up to date with "what changed since", and then kept
// live over Server-Sent Events (/api/realtime).
//
// Signatures and snapshot objects mirror Firestore's, so pages and contexts
// don't change — see ./firestore.js for the switch.

import { api, getToken, API_URL } from './api'
import * as cache from './localCache'

export const serverDb = Object.freeze({ type: 'server-db' })

// ─── References & queries ──────────────────────────────────────────────

class CollectionReference {
  constructor(name) {
    this.type = 'collection'
    this.id = name
    this.path = name
  }
}

class DocumentReference {
  constructor(collectionName, id) {
    this.type = 'document'
    this.id = String(id)
    this.parent = new CollectionReference(collectionName)
    this.path = `${collectionName}/${this.id}`
  }
}

class Query {
  constructor(collectionName, constraints) {
    this.type = 'query'
    this.collectionName = collectionName
    this.constraints = constraints
  }
}

const ID_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
function autoId() {
  const bytes = crypto.getRandomValues(new Uint8Array(20))
  return Array.from(bytes, b => ID_CHARS[b % 62]).join('')
}

export function collection(parent, name, ...rest) {
  if (parent !== serverDb) throw new Error('collection(): only top-level collections are supported')
  if (rest.length) throw new Error(`collection(): subcollections are not supported (${name}/${rest.join('/')})`)
  return new CollectionReference(name)
}

/** doc(db, 'col', id) · doc(collectionRef, id) · doc(collectionRef) → auto id */
export function doc(parent, ...segments) {
  if (parent instanceof CollectionReference) {
    return new DocumentReference(parent.id, segments[0] ?? autoId())
  }
  if (parent !== serverDb) throw new Error('doc(): unsupported parent')
  const parts = segments.length === 1 ? String(segments[0]).split('/') : segments
  if (parts.length !== 2) throw new Error(`doc(): expected collection and id, got ${parts.join('/')}`)
  return new DocumentReference(parts[0], parts[1])
}

export const where = (field, op, value) => ({ kind: 'where', field, op, value })
export const orderBy = (field, direction = 'asc') => ({ kind: 'orderBy', field, direction })
export const limit = (n) => ({ kind: 'limit', n })

export function query(base, ...constraints) {
  if (base instanceof Query) return new Query(base.collectionName, [...base.constraints, ...constraints])
  if (base instanceof CollectionReference) return new Query(base.id, constraints)
  throw new Error('query(): expected a collection reference')
}

export const increment = (n) => ({ $increment: n })
export const serverTimestamp = () => ({ $serverTimestamp: true })

/** Normalise a collection ref or query into { collection, where, orderBy, direction, limit }. */
function querySpec(target) {
  const spec = { collection: target instanceof Query ? target.collectionName : target.id, where: [], orderBy: null, direction: 'asc', limit: null }
  for (const c of target instanceof Query ? target.constraints : []) {
    if (c.kind === 'where') {
      // The server scopes every request to the user's school; a client-side
      // tenantId filter is redundant (and legacy docs may lack the field).
      if (c.field === 'tenantId' && c.op === '==') continue
      spec.where.push([c.field, c.op, c.value])
    } else if (c.kind === 'orderBy') {
      spec.orderBy = c.field
      spec.direction = c.direction
    } else if (c.kind === 'limit') {
      spec.limit = c.n
    }
  }
  return spec
}

const isUnconstrained = (spec) => !spec.where.length && !spec.orderBy && !spec.limit

// ─── Snapshots ─────────────────────────────────────────────────────────

const METADATA = Object.freeze({ fromCache: false, hasPendingWrites: false })
// Shown from the browser's own copy; the server hasn't confirmed it yet
const CACHED = Object.freeze({ fromCache: true, hasPendingWrites: false })

class DocumentSnapshot {
  constructor(ref, data, metadata = METADATA) {
    this.ref = ref
    this.id = ref.id
    this._data = data
    this.metadata = metadata
  }
  exists() { return this._data != null }
  data() { return this._data == null ? undefined : { ...this._data } }
  get(field) {
    return String(field).split('.').reduce((v, k) => (v == null ? undefined : v[k]), this._data ?? undefined)
  }
}

class QuerySnapshot {
  constructor(collectionName, rows, metadata = METADATA) {
    this.docs = rows.map(r => new DocumentSnapshot(new DocumentReference(collectionName, r.id), r.data, metadata))
    this.size = this.docs.length
    this.empty = this.docs.length === 0
    this.metadata = metadata
  }
  forEach(fn) { this.docs.forEach(fn) }
}

// ─── Reads ─────────────────────────────────────────────────────────────

const PAGE = 5000 // server-side max page

// "What I already have" travels in the X-Sync header, not in the URL. The
// API is on another origin, and the browser remembers its permission to call
// an address only per exact URL: a cursor in the URL would mean an extra
// OPTIONS round trip before every single sync.

/** → { id, data, v }, null when missing, or { unchanged: true } when `haveV` is still the current version. */
async function fetchDocRow(ref, haveV) {
  try {
    return await api(`/api/collections/${encodeURIComponent(ref.parent.id)}/${encodeURIComponent(ref.id)}`, {
      headers: { 'X-Sync': String(haveV ?? 0) },
    })
  } catch (err) {
    if (err.status === 404) return null
    throw err
  }
}

const fetchDoc = async (ref) => (await fetchDocRow(ref))?.data ?? null

async function fetchRows(spec) {
  const params = new URLSearchParams()
  if (spec.where.length) params.set('where', JSON.stringify(spec.where))
  if (spec.orderBy) { params.set('orderBy', spec.orderBy); params.set('direction', spec.direction) }
  const rows = []
  // Firestore returns everything that matches; page through the server's cap.
  for (let offset = 0; ; offset += PAGE) {
    const want = spec.limit ? Math.min(spec.limit - rows.length, PAGE) : PAGE
    params.set('limit', String(want))
    params.set('offset', String(offset))
    const page = await api(`/api/collections/${encodeURIComponent(spec.collection)}?${params}`)
    rows.push(...page)
    if (page.length < want || (spec.limit && rows.length >= spec.limit)) return rows
  }
}

/**
 * What changed in a collection since `since` (no `since` → everything).
 * → { reset, rows, deleted, cursor }; pages through big answers.
 */
async function fetchChanges(name, since) {
  const url = `/api/collections/${encodeURIComponent(name)}/changes`
  const first = await api(url, { headers: { 'X-Sync': String(since || 0) } })
  const rows = first.rows
  for (let next = first.next; next;) {
    const page = await api(url, { headers: { 'X-Sync': `${first.reset ? 0 : since};${encodeURIComponent(next)}` } })
    rows.push(...page.rows)
    next = page.next
  }
  return { reset: first.reset, rows, deleted: first.deleted || [], cursor: first.cursor }
}

export async function getDoc(ref) {
  return new DocumentSnapshot(ref, await fetchDoc(ref))
}

export async function getDocs(target) {
  const spec = querySpec(target)
  return new QuerySnapshot(spec.collection, await fetchRows(spec))
}

// ─── Writes ────────────────────────────────────────────────────────────

const docUrl = (ref) => `/api/collections/${encodeURIComponent(ref.parent.id)}/${encodeURIComponent(ref.id)}`

// JSON drops undefined like Firestore's ignoreUndefinedProperties; Dates
// become ISO strings.
const clean = (data) => JSON.parse(JSON.stringify(data ?? {}))

export async function addDoc(colRef, data) {
  const row = await api(`/api/collections/${encodeURIComponent(colRef.id)}`, { method: 'POST', body: clean(data) })
  live.localWrite(colRef.id, row)
  return new DocumentReference(colRef.id, row.id)
}

export async function setDoc(ref, data, options = {}) {
  const row = await api(docUrl(ref) + (options.merge ? '?merge=1' : ''), { method: 'PUT', body: clean(data) })
  live.localWrite(ref.parent.id, row)
}

export async function updateDoc(ref, data) {
  const row = await api(docUrl(ref), { method: 'PATCH', body: clean(data) })
  live.localWrite(ref.parent.id, row)
}

export async function deleteDoc(ref) {
  await api(docUrl(ref), { method: 'DELETE' })
  live.localWrite(ref.parent.id, { id: ref.id }, true)
}

export function writeBatch() {
  const ops = []
  const batch = {
    set(ref, data, options = {}) { ops.push({ op: options.merge ? 'merge' : 'set', collection: ref.parent.id, id: ref.id, data: clean(data) }); return batch },
    update(ref, data) { ops.push({ op: 'update', collection: ref.parent.id, id: ref.id, data: clean(data) }); return batch },
    delete(ref) { ops.push({ op: 'delete', collection: ref.parent.id, id: ref.id }); return batch },
    async commit() {
      if (!ops.length) return
      const { results = [] } = await api('/api/batch', { method: 'POST', body: { ops } }) || {}
      ops.forEach((op, i) => live.localWrite(op.collection, results[i] || { id: op.id }, op.op === 'delete'))
    },
  }
  return batch
}

// ─── Live queries (onSnapshot) ─────────────────────────────────────────
//
// A listener shows data in three steps, each as soon as it can:
//
//   1. the browser's own copy from the last visit (./localCache.js) — at
//      once, marked metadata.fromCache;
//   2. what changed on the server since that copy (a whole collection only
//      the first time, and once in a while as a safety net);
//   3. live changes from one SSE stream per tab. An event carries the
//      changed document itself, so nothing is fetched to show it.
//
// Whole collections and single documents work this way. Filtered queries
// are small: they are fetched, and fetched again when something in their
// collection changes.
//
// Nothing waits for the stream: data is loaded straight away, and when the
// stream starts covering a collection the listener asks once more for what
// changed meanwhile — so a change can't slip in between "loaded" and
// "listening". The same catch-up runs after a dropped connection. When the
// set of collections changes, the new stream opens before the old one
// closes.
//
// Every row has a version `v` (the server's updated_at). Of two copies the
// newer wins, whichever way they arrive — the answer to this tab's own
// write, a live event, or a sync that was already under way.

const CHANGE_DEBOUNCE_MS = 60
const QUERY_DEBOUNCE_MS = 250
const EMIT_MS = 10 // a burst of changes (a batch write) becomes one snapshot
// Now and then load a collection whole instead of trusting "what changed"
const FULL_REFRESH_MS = 12 * 3600_000
// Changes kept on top of the stored copy before it is written out whole again
const CACHE_EXTRA_MAX = 1000

function createLiveHub() {
  const subs = new Set()
  const streams = new Set()    // open EventSources (old ones close when a new one is ready)
  let liveCollections = new Set() // covered by the stream that is currently ready
  let streamKey = ''
  let reconnectDelay = 1000
  let syncTimer = null
  let resyncAll = false

  const canStream = () => !!getToken() && typeof EventSource !== 'undefined'

  function scheduleStream(delay = 80) { // collect listeners registered together
    clearTimeout(syncTimer)
    syncTimer = setTimeout(syncStream, delay)
  }

  function retry() {
    streamKey = ''
    resyncAll = true
    scheduleStream(reconnectDelay)
    reconnectDelay = Math.min(reconnectDelay * 2, 30_000)
  }

  async function syncStream() {
    const names = [...new Set([...subs].map(s => s.collection))].sort()
    const key = names.join(',')
    if (key === streamKey) return
    streamKey = key
    if (!names.length || !canStream()) {
      streams.forEach(es => es.close())
      streams.clear()
      liveCollections = new Set()
      return
    }
    let ticket
    try {
      ({ ticket } = await api('/api/realtime/ticket', { method: 'POST' }))
    } catch {
      return retry()
    }
    if (streamKey !== key) return // listeners changed meanwhile; a newer sync is under way
    const es = new EventSource(`${API_URL}/api/realtime?ticket=${encodeURIComponent(ticket)}&collections=${encodeURIComponent(key)}`)
    streams.add(es)
    es.addEventListener('ready', (e) => {
      let covered = names
      try { covered = JSON.parse(e.data).collections || names } catch { /* keep requested */ }
      for (const other of streams) if (other !== es) other.close()
      streams.clear()
      streams.add(es)
      const before = liveCollections
      liveCollections = new Set(covered)
      reconnectDelay = 1000
      const all = resyncAll
      resyncAll = false
      for (const sub of subs) {
        // Newly covered (or events may have been missed): catch up once.
        // 403-only collections never appear in `covered`; harmless to ask again.
        if (!all && before.has(sub.collection)) continue
        if (sub.kind === 'table') sub.onEvent({ collection: sub.collection, resync: true })
        else refresh(sub)
      }
    })
    es.addEventListener('change', (e) => {
      try { onChange(JSON.parse(e.data)) } catch { /* malformed event */ }
    })
    es.onerror = () => {
      es.close()
      streams.delete(es)
      if (streams.size) return // an older stream is still serving; the newer sync decides
      liveCollections = new Set()
      retry()
    }
  }

  // ── Applying changes ────────────────────────────────────────────────

  /** Take `row` unless the copy we hold is the same version or newer. */
  function putRow(sub, row) {
    const cur = sub.rows.get(row.id)
    if (cur && cur.v != null && row.v != null && row.v <= cur.v) return false
    sub.rows.set(row.id, row)
    return true
  }

  /** One change to a whole-collection listener; true if its rows changed. */
  function applyToCollection(sub, evt) {
    const { id } = evt
    if (evt.op === 'delete' || evt.hidden) {
      if (!sub.rows.delete(id)) return false
      sub.extra++
      cache.saveCollection(sub.scope, sub.collection, { deletes: [id] })
      return true
    }
    if (evt.data === undefined) { // no document in the event: ask for it
      sub.pendingIds.add(id)
      debounce(sub, CHANGE_DEBOUNCE_MS, () => patch(sub))
      return false
    }
    const row = { id, data: evt.data, v: evt.v }
    if (!putRow(sub, row)) return false
    sub.extra++
    cache.saveCollection(sub.scope, sub.collection, { upserts: [row] })
    return true
  }

  function setDocRow(sub, row) {
    sub.row = row
    cache.saveDoc(sub.scope, sub.collection, sub.ref.id, row)
  }

  function onChange(evt) {
    const { collection: name, id } = evt
    for (const sub of subs) {
      if (sub.collection !== name) continue
      if (sub.kind === 'table') { sub.onEvent(evt); continue }
      if (sub.kind === 'doc') {
        if (sub.ref.id !== id) continue
        if (evt.op === 'delete' || evt.hidden) {
          setDocRow(sub, null)
        } else if (evt.data === undefined) {
          debounce(sub, CHANGE_DEBOUNCE_MS, () => refresh(sub))
          continue
        } else {
          if (sub.row && sub.row.v != null && evt.v != null && evt.v <= sub.row.v) continue
          setDocRow(sub, { id, data: evt.data, v: evt.v })
        }
        sub.loaded = true
        sub.fromCache = false
        emitSoon(sub)
      } else if (sub.incremental) {
        // While a sync is under way its answer may predate this change:
        // remember the change and apply it again on top of the answer.
        if (sub.during) sub.during.set(id, evt)
        else if (!sub.loaded) continue // nothing shown yet; the first load will include it
        if (applyToCollection(sub, evt)) emitSoon(sub)
      } else {
        debounce(sub, QUERY_DEBOUNCE_MS, () => refresh(sub))
      }
    }
  }

  function debounce(sub, ms, fn) {
    clearTimeout(sub.timer)
    sub.timer = setTimeout(fn, ms)
  }

  // ── Telling the listener ────────────────────────────────────────────

  function emit(sub) {
    clearTimeout(sub.emitTimer)
    sub.emitTimer = null
    if (!sub.active || !sub.loaded) return
    const metadata = sub.fromCache ? CACHED : METADATA
    if (sub.kind === 'doc') {
      sub.onNext(new DocumentSnapshot(sub.ref, sub.row ? sub.row.data : null, metadata))
    } else if (sub.incremental) {
      const rows = [...sub.rows.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      sub.onNext(new QuerySnapshot(sub.collection, rows, metadata))
    } else {
      sub.onNext(new QuerySnapshot(sub.collection, sub.ordered, metadata))
    }
  }

  function emitSoon(sub) {
    if (!sub.emitTimer) sub.emitTimer = setTimeout(() => emit(sub), EMIT_MS)
  }

  function stop(sub) {
    sub.active = false
    clearTimeout(sub.timer)
    clearTimeout(sub.emitTimer)
    subs.delete(sub)
    scheduleStream()
  }

  function fail(sub, err) {
    if (!sub.active) return
    if (err?.status === 403) {
      // Not allowed for this role (e.g. a student and sales plans): behave
      // as "nothing to see" instead of an error that callers retry forever.
      sub.row = null
      sub.rows = new Map()
      sub.ordered = []
      sub.loaded = true
      sub.fromCache = false
      if (sub.kind === 'doc') cache.saveDoc(sub.scope, sub.collection, sub.ref.id, null)
      else if (sub.incremental) cache.dropCollection(sub.scope, sub.collection)
      emit(sub)
      return
    }
    // Like Firestore: an errored listener is dead; callers re-subscribe.
    stop(sub)
    sub.onError?.(err)
  }

  // ── Loading ─────────────────────────────────────────────────────────

  /** Bring a listener up to date with the server. One at a time per listener. */
  function refresh(sub) {
    if (!sub.active) return
    if (sub.busy) { sub.again = true; return }
    sub.busy = true
    const load = sub.kind === 'doc' ? loadDoc : sub.incremental ? syncCollection : loadQuery
    load(sub)
      .catch(err => { sub.during = null; fail(sub, err) })
      .finally(() => {
        sub.busy = false
        if (sub.again) { sub.again = false; refresh(sub) }
      })
  }

  async function loadDoc(sub) {
    // `v` of the copy we hold: the server answers "unchanged" instead of the document
    const row = await fetchDocRow(sub.ref, sub.row?.v)
    if (!sub.active) return
    const newer = !row || !sub.row || row.v == null || sub.row.v == null || row.v > sub.row.v
    if (!row?.unchanged && newer) setDocRow(sub, row ? { id: row.id, data: row.data, v: row.v } : null)
    sub.loaded = true
    sub.fromCache = false
    emit(sub)
  }

  async function loadQuery(sub) {
    sub.ordered = await fetchRows(sub.spec)
    sub.loaded = true
    emit(sub)
  }

  async function syncCollection(sub) {
    sub.during = new Map()
    const recent = sub.cursor && Date.now() - (sub.fullAt || 0) < FULL_REFRESH_MS
    let res
    try {
      res = await fetchChanges(sub.collection, recent ? sub.cursor : null)
    } catch (err) {
      if (err.status !== 404) throw err
      // A server from before incremental sync: load the collection whole
      res = { reset: true, rows: await fetchRows(sub.spec), deleted: [], cursor: null }
    }
    if (!sub.active) return

    let changed = !sub.loaded || sub.fromCache
    const upserts = []
    const deletes = []
    if (res.reset) {
      sub.rows = new Map(res.rows.map(r => [r.id, r]))
      if (res.cursor) sub.fullAt = Date.now()
      changed = true
    } else {
      for (const id of res.deleted) {
        // deleted before `during` saw it created again → that event wins
        if (!sub.during.has(id) && sub.rows.delete(id)) { deletes.push(id); changed = true }
      }
      for (const r of res.rows) if (putRow(sub, r)) { upserts.push(r); changed = true }
    }
    if (res.cursor) sub.cursor = res.cursor

    // Live changes that arrived while the answer was on its way
    const during = sub.during
    sub.during = null
    for (const evt of during.values()) if (applyToCollection(sub, evt)) changed = true

    // Keep the browser's copy in step (only once the server gave a cursor to continue from)
    if (sub.cursor) {
      const meta = { cursor: sub.cursor, fullAt: sub.fullAt }
      // …minus what a live change has overtaken in the meantime
      const put = upserts.filter(r => sub.rows.get(r.id) === r)
      const del = deletes.filter(id => !sub.rows.has(id))
      sub.extra += put.length + del.length
      if (res.reset || sub.extra > CACHE_EXTRA_MAX) {
        sub.extra = 0
        cache.saveCollection(sub.scope, sub.collection, { replace: true, rows: [...sub.rows.values()], meta })
      } else {
        cache.saveCollection(sub.scope, sub.collection, { upserts: put, deletes: del, meta })
      }
    }

    sub.loaded = true
    sub.fromCache = false
    if (changed) emit(sub)
  }

  /** Fetch a few rows by id — for events that came without the document. */
  async function patch(sub) {
    if (!sub.active || !sub.pendingIds.size) return
    const ids = [...sub.pendingIds]
    sub.pendingIds.clear()
    try {
      const rows = await fetchRows({ ...sub.spec, where: [['id', 'in', ids]] })
      if (!sub.active) return
      const found = new Set(rows.map(r => r.id))
      const deletes = ids.filter(id => !found.has(id) && sub.rows.delete(id)) // deleted, or no longer visible
      const upserts = rows.filter(r => putRow(sub, r))
      sub.extra += upserts.length + deletes.length
      cache.saveCollection(sub.scope, sub.collection, { upserts, deletes })
      if (sub.loaded && (upserts.length || deletes.length)) emit(sub)
    } catch (err) {
      fail(sub, err)
    }
  }

  /** First the browser's own copy, then the server. */
  async function start(sub) {
    // busy: a stream that becomes ready meanwhile must not start a load of
    // its own — it would fetch the whole collection before the copy is read.
    sub.busy = true
    try {
      if (sub.kind === 'doc') {
        const row = await cache.loadDoc(sub.scope, sub.collection, sub.ref.id)
        if (sub.active && row && !sub.loaded) {
          sub.row = row
          sub.loaded = true
          sub.fromCache = true
          emit(sub)
        }
      } else if (sub.incremental) {
        const copy = await cache.loadCollection(sub.scope, sub.collection)
        if (sub.active && copy && !sub.loaded) {
          sub.rows = new Map(copy.rows.map(r => [r.id, r]))
          sub.cursor = copy.cursor
          sub.fullAt = copy.fullAt
          sub.extra = copy.extra
          sub.loaded = true
          sub.fromCache = true
          emit(sub)
        }
      }
    } finally {
      sub.busy = false
      sub.again = false // the load below starts after anything that asked for one
    }
    refresh(sub)
  }

  return {
    listen(target, onNext, onError) {
      let sub
      if (target instanceof DocumentReference) {
        sub = { kind: 'doc', ref: target, collection: target.parent.id, row: null }
      } else {
        const spec = querySpec(target)
        sub = { kind: 'query', spec, collection: spec.collection, incremental: isUnconstrained(spec), rows: new Map(), ordered: [], pendingIds: new Set() }
      }
      Object.assign(sub, {
        onNext, onError, active: true, loaded: false, fromCache: false, busy: false, again: false,
        timer: null, emitTimer: null, during: null, extra: 0, scope: cache.scopeOf(getToken()),
      })
      subs.add(sub)
      scheduleStream()
      start(sub)
      return () => stop(sub)
    },
    /**
     * Raw change events for a server table (e.g. 'crm_leads') — for screens
     * backed by dedicated endpoints rather than collection queries. onEvent
     * gets {collection, id, op}, or {resync: true} after a reconnect.
     * Returns an unsubscribe function.
     */
    listenTable(name, onEvent) {
      const sub = { kind: 'table', collection: name, onEvent, active: true }
      subs.add(sub)
      scheduleStream()
      return () => {
        sub.active = false
        subs.delete(sub)
        scheduleStream()
      }
    },
    /**
     * A write from this tab, with the server's answer ({ id, data, v }):
     * listeners show it now instead of waiting for the SSE echo.
     */
    localWrite(collectionName, row, deleted = false) {
      if (!row || row.id == null) return
      onChange(deleted
        ? { collection: collectionName, id: String(row.id), op: 'delete' }
        : { collection: collectionName, id: String(row.id), op: 'update', data: row.data, v: row.v })
    },
    /** After login/logout the stream must be re-authorised. */
    reset() {
      streams.forEach(es => es.close())
      streams.clear()
      liveCollections = new Set()
      streamKey = ''
      // Logged out → nothing stays on the device; another account → only its own copy
      cache.keepOnly(cache.scopeOf(getToken()))
      scheduleStream()
    },
  }
}

export const live = createLiveHub()

/**
 * onSnapshot(target, next) · (target, next, error) · (target, options, next, error)
 * · (target, { next, error })
 */
export function onSnapshot(target, ...args) {
  if (args[0] && typeof args[0] === 'object' && typeof args[0].next !== 'function' && typeof args[1] === 'function') {
    args = args.slice(1) // SnapshotListenOptions — nothing to configure here
  }
  let onNext = args[0]
  let onError = args[1]
  if (onNext && typeof onNext === 'object') {
    onError = onNext.error?.bind(onNext)
    onNext = onNext.next.bind(onNext)
  }
  return live.listen(target, onNext, onError)
}
