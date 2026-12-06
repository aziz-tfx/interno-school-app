// The browser's own copy of what the live listeners show (server backend).
//
// Opening the app used to mean downloading every student, payment and group
// again before anything appeared. Now a listener first shows the copy kept
// here (IndexedDB) and then asks the server only for what changed since —
// see createLiveHub() in ./serverStore.js. The Firebase build did the same
// through Firestore's persistent cache.
//
// Layout — one database, two stores:
//   meta  [scope, collection]          → { cursor, fullAt }
//   meta  [scope, collection, 'base']  → the whole collection as one JSON text
//   rows  [scope, collection, id]      → { id, data, v } or { id, deleted } —
//                                        what changed since `base` was written
// A collection is thousands of documents: read back one by one they took
// longer than the network (≈1 s for 16 000), as one text they take a few
// dozen ms. Changes are small, so they go on top one by one and are folded
// into a new `base` now and then (saveCollection with replace).
// scope = school + account, so two people on one computer never see each
// other's copy; logging out wipes everything (clearAll).
//
// Nothing here may break the app: with IndexedDB missing or failing
// (private mode, full disk) every call quietly does nothing and listeners
// load from the server as before.

// -2: payments are now kept without their base64 files and signatures
// (see the server's documents.js). The old copy held them — ~100 MB read back
// on every start — so it is deleted rather than synced piecewise.
const DB_NAME = 'interno-cache-2'
const OLD_DB_NAMES = ['interno-cache']
const DOC_PREFIX = '@doc:' // single documents live in `rows` under '@doc:<collection>'

let dbPromise = null

function openDb() {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve) => {
    try {
      if (typeof indexedDB === 'undefined') return resolve(null)
      for (const old of OLD_DB_NAMES) {
        try { indexedDB.deleteDatabase(old) } catch { /* nothing to free */ }
      }
      const req = indexedDB.open(DB_NAME, 1)
      req.onupgradeneeded = () => {
        req.result.createObjectStore('rows')
        req.result.createObjectStore('meta')
      }
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => { db.close(); dbPromise = null }
        resolve(db)
      }
      req.onerror = () => resolve(null)
      req.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
  return dbPromise
}

/** Run fn(stores) in one transaction; resolves to its result, or `fallback` on any failure. */
async function run(mode, fallback, fn) {
  const db = await openDb()
  if (!db) return fallback
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(['rows', 'meta'], mode)
      let result = fallback
      tx.oncomplete = () => resolve(result)
      tx.onerror = tx.onabort = () => resolve(fallback)
      fn({ rows: tx.objectStore('rows'), meta: tx.objectStore('meta') }, (value) => { result = value })
    } catch {
      resolve(fallback)
    }
  })
}

const rangeOf = (scope, name) => IDBKeyRange.bound([scope, name], [scope, name, []])

/** school + account from the login token ('' → no caching). */
export function scopeOf(token) {
  try {
    const part = String(token).split('.')[1]
    const claims = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')))
    return claims.tid && claims.sub ? `${claims.tid}:${claims.sub}` : ''
  } catch {
    return ''
  }
}

const metaRangeOf = (scope, name) => IDBKeyRange.bound([scope, name], [scope, name, []])

/**
 * → { rows, cursor, fullAt, extra } or null when this collection was never
 * stored whole. extra = how many changes sit on top of the base.
 */
export async function loadCollection(scope, name) {
  if (!scope) return null
  const raw = await run('readonly', null, ({ rows, meta }, done) => {
    const m = meta.get([scope, name])
    m.onsuccess = () => {
      if (!m.result) return
      const base = meta.get([scope, name, 'base'])
      const extra = rows.getAll(rangeOf(scope, name))
      extra.onsuccess = () => done({ meta: m.result, base: base.result, extra: extra.result })
    }
  })
  if (!raw || typeof raw.base !== 'string') return null
  try {
    const byId = new Map(JSON.parse(raw.base).map(r => [r.id, r]))
    for (const r of raw.extra) {
      if (r.deleted) byId.delete(r.id)
      else byId.set(r.id, r)
    }
    return { rows: [...byId.values()], cursor: raw.meta.cursor, fullAt: raw.meta.fullAt, extra: raw.extra.length }
  } catch {
    return null
  }
}

/**
 * Store a sync result.
 *   replace: `rows` is the whole collection — becomes the new base;
 *   otherwise `upserts` / `deletes` go on top of the base.
 * meta ({ cursor, fullAt }) is written in the same transaction — a
 * half-written collection never looks complete.
 */
export function saveCollection(scope, name, { replace = false, rows = [], upserts = [], deletes = [], meta }) {
  if (!scope) return Promise.resolve()
  let base
  if (replace) {
    try { base = JSON.stringify(rows) } catch { return Promise.resolve() }
  }
  return run('readwrite', undefined, (s) => {
    if (replace) {
      s.rows.delete(rangeOf(scope, name))
      s.meta.put(base, [scope, name, 'base'])
    }
    for (const id of deletes) s.rows.put({ id, deleted: true }, [scope, name, id])
    for (const row of upserts) s.rows.put(row, [scope, name, row.id])
    if (meta) s.meta.put(meta, [scope, name])
  })
}

export function dropCollection(scope, name) {
  if (!scope) return Promise.resolve()
  return run('readwrite', undefined, (s) => {
    s.rows.delete(rangeOf(scope, name))
    s.meta.delete(metaRangeOf(scope, name))
  })
}

/** → { id, data, v } or null */
export function loadDoc(scope, name, id) {
  if (!scope) return Promise.resolve(null)
  return run('readonly', null, ({ rows }, done) => {
    const req = rows.get([scope, DOC_PREFIX + name, id])
    req.onsuccess = () => done(req.result || null)
  })
}

/** row = null → forget the document */
export function saveDoc(scope, name, id, row) {
  if (!scope) return Promise.resolve()
  return run('readwrite', undefined, ({ rows }) => {
    if (row) rows.put(row, [scope, DOC_PREFIX + name, id])
    else rows.delete([scope, DOC_PREFIX + name, id])
  })
}

/** Logout, or the session ended: nothing of the school's data stays on the device. */
export function clearAll() {
  return run('readwrite', undefined, (s) => { s.rows.clear(); s.meta.clear() })
}

/** Someone else logged in on this browser: drop everything that isn't theirs. */
export function keepOnly(scope) {
  if (!scope) return clearAll()
  return run('readwrite', undefined, (s) => {
    for (const store of [s.rows, s.meta]) {
      store.delete(IDBKeyRange.upperBound([scope], true))
      store.delete(IDBKeyRange.lowerBound([scope, []], true))
    }
  })
}
