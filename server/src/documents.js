// Document store over the ERP tables — the server-side equivalent of the
// Firestore calls the frontend makes (getDocs/query, getDoc, addDoc, setDoc,
// updateDoc, deleteDoc, writeBatch). Every function is tenant-scoped and
// applies the access rules from collections.js.

import { getCollection, canRead, canWrite, ownRowSql, ownsDoc, isAdmin, ADMIN_ROLES, PEOPLE_ROLES } from './collections.js'
import { newDocId } from './lib/ids.js'
import { prepareDoc, mergeDoc, applyUpdate } from './lib/patch.js'
import { hashPassword } from './auth.js'
import { HttpError, notFound, forbidden, badRequest } from './lib/errors.js'

const FIELD_RE = /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/
const MAX_LIMIT = 5000
export const MAX_BATCH = 500 // same as Firestore's writeBatch limit

// { id, data } rather than { ...data, id }: some documents carry their own
// `id` field (employees have a legacy numeric id), which must survive.
//
// `v` is the row's version (updated_at in microseconds): clients use it to
// tell which of two copies of a document is newer, and to ask "anything new
// since the copy I have?" without downloading it again.
const toDoc = (row) => ({ id: row.id, data: row.data, v: row.v })
export const V_SQL = `(extract(epoch from updated_at) * 1000000)::bigint`
const TS_SQL = (param) => `('epoch'::timestamptz + ${param}::bigint * interval '1 microsecond')`

// ─── Slim copies for lists ───────────────────────────────────────────────
//
// Older payments carry their attachments (files[].data) and the contract
// signature (signatureData) as base64 inside the document: ~92 MB of the
// ~98 MB payments table in production, which every list of payments (and so
// most pages of the app) downloaded. Lists, sync and live events send those
// fields without the base64 — a file keeps its name/type/size and gets
// `hasData: true`, a signature becomes `hasSignature: true` — and the app
// fetches the single document (GET /api/collections/payments/:id, still
// whole) when someone actually opens the file or the contract.
const SLIM_SQL = {
  payments: `(CASE WHEN jsonb_typeof(data->'signatureData') = 'string'
                   THEN (data - 'signatureData') || '{"hasSignature": true}'::jsonb ELSE data END)
             || CASE WHEN jsonb_typeof(data->'files') = 'array' THEN jsonb_build_object('files', (
                  SELECT coalesce(jsonb_agg(CASE WHEN jsonb_typeof(f) = 'object' AND f ? 'data'
                                                 THEN (f - 'data') || '{"hasData": true}'::jsonb ELSE f END ORDER BY i), '[]'::jsonb)
                    FROM jsonb_array_elements(data->'files') WITH ORDINALITY AS x(f, i)))
                ELSE '{}'::jsonb END`,
}
/** The `data` column as lists send it (see SLIM_SQL). */
export const listDataSql = (table) => SLIM_SQL[table] || 'data'

/**
 * A write built from a slim copy must not wipe what the copy left out:
 * files marked `hasData` get their base64 back from the stored document,
 * and `hasSignature` without a signature keeps the stored one.
 */
function restoreSlimmed(table, before, after) {
  if (table !== 'payments') return
  if (Array.isArray(after.files)) {
    const stored = Array.isArray(before?.files) ? before.files : []
    after.files = after.files.map((f, i) => {
      if (!f || typeof f !== 'object' || !f.hasData) return f
      const { hasData, ...rest } = f
      if (rest.data != null) return rest
      const match = stored.find(s => s && s.id != null && s.id === f.id) ?? (stored[i]?.name === f.name ? stored[i] : null)
      return match?.data != null ? { ...rest, data: match.data } : rest
    })
  }
  if ('hasSignature' in after) {
    if (after.hasSignature && after.signatureData == null && before?.signatureData != null) after.signatureData = before.signatureData
    delete after.hasSignature
  }
}

/**
 * Readable passwords have no place in documents: a student's card used to
 * keep the LMS one, and the audit trail copied it. Pages opened before the
 * update still send them.
 */
export function dropPasswords(table, data) {
  if (table === 'students') delete data.lmsPassword
  if (table === 'audit_log') {
    for (const copy of [data.before, data.after]) {
      if (!copy || typeof copy !== 'object') continue
      delete copy.lmsPassword
      delete copy.password
    }
  }
  return data
}

export function resolveCollection(name, user, mode) {
  const col = getCollection(name)
  if (!col) throw notFound(`Неизвестная коллекция ${name}`)
  if (mode === 'read' ? !canRead(col, user) : !canWrite(col, user)) throw forbidden()
  return col
}

// ─── Queries ─────────────────────────────────────────────────────────────

/**
 * where: [[field, op, value], …] with Firestore operators.
 * Comparisons are type-strict like Firestore: '5' never matches 5, and range
 * filters only match values of the same JSON type.
 */
function buildWhere(where, params) {
  const p = (v) => { params.push(v); return `$${params.length}` }
  const clauses = []
  for (const cond of where || []) {
    if (!Array.isArray(cond) || cond.length !== 3) throw badRequest('where: ожидается [поле, оператор, значение]')
    const [field, op, value] = cond
    if (typeof field !== 'string' || !FIELD_RE.test(field)) throw badRequest(`Недопустимое поле ${field}`)

    if (field === 'id') {
      if (op === '==') clauses.push(`id = ${p(String(value))}`)
      else if (op === 'in') clauses.push(`id = ANY(${p((value || []).map(String))}::text[])`)
      else throw badRequest('Для id поддерживаются только == и in')
      continue
    }

    const f = `(data #> ${p(field.split('.'))}::text[])`
    const v = () => `${p(JSON.stringify(value ?? null))}::jsonb`
    switch (op) {
      case '==': clauses.push(`${f} = ${v()}`); break
      case '!=': clauses.push(`(${f} IS NOT NULL AND ${f} <> ${v()})`); break
      case '<': case '<=': case '>': case '>=': {
        const val = v()
        clauses.push(`(jsonb_typeof(${f}) = jsonb_typeof(${val}) AND ${f} ${op} ${val})`)
        break
      }
      case 'in':
        if (!Array.isArray(value)) throw badRequest('in: ожидается массив')
        clauses.push(`${f} IN (SELECT jsonb_array_elements(${v()}))`)
        break
      case 'array-contains':
        clauses.push(`(jsonb_typeof(${f}) = 'array' AND ${f} @> jsonb_build_array(${v()}))`)
        break
      case 'array-contains-any':
        if (!Array.isArray(value)) throw badRequest('array-contains-any: ожидается массив')
        clauses.push(`(jsonb_typeof(${f}) = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements(${v()}) e WHERE ${f} @> jsonb_build_array(e)))`)
        break
      default:
        throw badRequest(`Оператор ${op} не поддерживается`)
    }
  }
  return clauses
}

function listQuery(user, name, { where, orderBy, direction = 'asc', limit, offset } = {}) {
  const col = resolveCollection(name, user, 'read')
  const params = [user.tenantId]
  const clauses = ['tenant_id = $1', ...buildWhere(where, params)]
  const own = ownRowSql(col, user, `$${params.length + 1}`)
  if (own) {
    params.push(user.studentId ?? '')
    clauses.push(own)
  }

  let order = 'id'
  if (orderBy) {
    if (!FIELD_RE.test(orderBy)) throw badRequest(`Недопустимое поле ${orderBy}`)
    params.push(orderBy.split('.'))
    order = `data #> $${params.length}::text[] ${direction === 'desc' ? 'DESC' : 'ASC'} NULLS LAST, id`
  }
  const lim = Math.min(Number(limit) || MAX_LIMIT, MAX_LIMIT)
  const off = Math.max(Number(offset) || 0, 0)

  return {
    sql: `SELECT id, ${listDataSql(col.table)} AS data, ${V_SQL} AS v FROM ${col.table} WHERE ${clauses.join(' AND ')} ORDER BY ${order} LIMIT ${lim} OFFSET ${off}`,
    params,
  }
}

export async function listDocs(pool, user, name, opts) {
  const { sql, params } = listQuery(user, name, opts)
  const { rows } = await pool.query(sql, params)
  return rows.map(toDoc)
}

/**
 * The same list as the text of a JSON array, put together by PostgreSQL.
 * A list can be thousands of documents: parsing each one into objects here
 * only to turn them straight back into text cost most of the request's time
 * and memory (and blocked every other request meanwhile).
 */
export async function listDocsJson(pool, user, name, opts) {
  const { sql, params } = listQuery(user, name, opts)
  const { rows } = await pool.query(
    `SELECT coalesce(json_agg(json_build_object('id', id, 'data', data, 'v', v)), '[]')::text AS body FROM (${sql}) t`,
    params
  )
  return rows[0].body
}

// ─── Incremental sync ────────────────────────────────────────────────────

// A sync asks again for the last half-minute before the previous one: a
// write that was in flight then (stamped, not yet committed) is not lost.
const SYNC_OVERLAP_US = 30 * 1_000_000
const TOMBSTONE_DAYS = 30

/**
 * What changed in a collection since `since` (a cursor from an earlier call).
 *
 *   → { reset, rows, deleted, cursor, next }   — `rows` is JSON text
 *
 * reset: the caller's copy can't be brought up to date piecewise (no cursor,
 *   one older than the tombstones, or rows limited to "the student's own",
 *   where a row can leave the set without being deleted) — `rows` is then
 *   the whole collection and replaces the copy.
 * next: more rows follow; call again with after=next (same `since`).
 * cursor: pass as `since` next time (given on the first page).
 */
export async function listChanges(pool, user, name, { since, after, limit } = {}) {
  const col = resolveCollection(name, user, 'read')
  const params = [user.tenantId]
  const own = ownRowSql(col, user, '$2')
  if (own) params.push(user.studentId ?? '')

  const nowUs = Date.now() * 1000
  let sinceUs = Number(since)
  const reset = !!own || !Number.isSafeInteger(sinceUs) || sinceUs <= 0
    || sinceUs < nowUs - TOMBSTONE_DAYS * 86_400 * 1_000_000
  if (reset) sinceUs = 0

  // Keyset position: (updated_at, id) of the last row already sent
  let fromUs = sinceUs
  let fromId = ''
  const first = after == null || after === ''
  if (!first) {
    const text = String(after)
    const bar = text.indexOf('|')
    fromUs = Number(text.slice(0, bar))
    fromId = text.slice(bar + 1)
    if (bar < 1 || !Number.isSafeInteger(fromUs)) throw badRequest('after: недопустимое значение')
  }
  const lim = Math.min(Number(limit) || MAX_LIMIT, MAX_LIMIT)
  params.push(fromUs, fromId)
  const [pUs, pId] = [`$${params.length - 1}`, `$${params.length}`]

  const { rows: [page] } = await pool.query(
    `WITH page AS MATERIALIZED (
       SELECT id, data, updated_at FROM ${col.table}
        WHERE tenant_id = $1 ${own ? `AND ${own}` : ''} AND (updated_at, id) > (${TS_SQL(pUs)}, ${pId}::text)
        ORDER BY updated_at, id LIMIT ${lim}
     )
     SELECT (SELECT coalesce(json_agg(json_build_object('id', id, 'data', ${listDataSql(col.table)}, 'v', ${V_SQL}) ORDER BY updated_at, id), '[]')::text FROM page) AS rows,
            (SELECT count(*)::int FROM page) AS n,
            (SELECT ${V_SQL} || '|' || id FROM page ORDER BY updated_at DESC, id DESC LIMIT 1) AS last,
            (extract(epoch from clock_timestamp()) * 1000000)::bigint AS now`,
    params
  )

  let deleted = []
  if (first && !reset) {
    const { rows } = await pool.query(
      `SELECT id FROM doc_tombstones WHERE tenant_id = $1 AND tbl = $2 AND deleted_at > ${TS_SQL('$3')}`,
      [user.tenantId, col.table, sinceUs]
    )
    deleted = rows.map(r => r.id)
  }
  return {
    reset,
    rows: page.rows,
    deleted,
    cursor: first ? page.now - SYNC_OVERLAP_US : null,
    next: page.n >= lim ? page.last : null,
  }
}

/** Forget deletions no browser can still be waiting to hear about. */
export async function pruneTombstones(pool) {
  // twice the window in which a cursor is still honoured, to be safe
  await pool.query(`DELETE FROM doc_tombstones WHERE deleted_at < now() - interval '${TOMBSTONE_DAYS * 2} days'`)
}

export async function getDocument(pool, user, name, id) {
  const col = resolveCollection(name, user, 'read')
  const own = ownRowSql(col, user, '$3')
  const params = own ? [id, user.tenantId, user.studentId ?? ''] : [id, user.tenantId]
  const { rows } = await pool.query(
    `SELECT id, data, ${V_SQL} AS v FROM ${col.table} WHERE id = $1 AND tenant_id = $2 ${own ? `AND ${own}` : ''}`,
    params
  )
  return rows[0] ? toDoc(rows[0]) : null
}

// ─── Writes (each takes a pg client so they compose inside one transaction)

// Fields an employee may NOT change on their own record unless they manage
// employees — otherwise anyone could promote themselves to owner.
const PROTECTED_EMPLOYEE_FIELDS = new Set([
  'role', 'status', 'branch', 'customPermissions', 'isSuperAdmin', 'managerId', 'login', 'tenantId', 'deleted',
])

/**
 * Employee-specific rules. Returns the password hash to store (or undefined)
 * and strips the plain password out of the document.
 */
async function guardEmployeeWrite(user, id, before, after, changedKeys) {
  const self = id === user.employeeId
  const managesPeople = PEOPLE_ROLES.has(user.role)
  // Student LMS accounts live in employees too; any staff member creates
  // them on a sale and resets their passwords. Staying a student is the
  // condition, so this never turns into a way to mint staff accounts.
  const studentAccount = after.role === 'student' && (!before || before.role === 'student')
  if (!managesPeople && !studentAccount) {
    if (!self) throw forbidden()
    if (changedKeys.some(k => PROTECTED_EMPLOYEE_FIELDS.has(k))) {
      throw forbidden('Эти поля может менять только администратор')
    }
  }
  // Only owner/admin hand out (or edit holders of) owner/admin roles.
  const touchesAdmin = ADMIN_ROLES.has(after.role) || ADMIN_ROLES.has(before?.role)
  if (touchesAdmin && !isAdmin(user) && !(self && !changedKeys.includes('role'))) {
    throw forbidden('Роли владельца и администратора назначает только администратор')
  }
  let passwordHash
  if (typeof after.password === 'string' && after.password !== '') {
    passwordHash = await hashPassword(after.password)
  }
  delete after.password
  return passwordHash
}

// Diff instead of trusting the request's keys: a setDoc() that omits `role`
// changes it just as much as one that sets it.
function changedTopLevelKeys(before, after) {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after)])
  return [...keys].filter(k => k !== 'password' && k !== 'tenantId' && JSON.stringify(before?.[k]) !== JSON.stringify(after[k]))
}

async function lockRow(client, col, id) {
  const { rows } = await client.query(`SELECT tenant_id, data FROM ${col.table} WHERE id = $1 FOR UPDATE`, [id])
  return rows[0] || null
}

/**
 * The single write path. mode:
 *   'create'  addDoc()            — fails if the id exists
 *   'set'     setDoc()            — replace
 *   'merge'   setDoc({merge})     — deep merge, creates if missing
 *   'update'  updateDoc()         — dotted paths, fails if missing
 */
export async function writeDoc(client, user, name, id, body, mode) {
  const col = resolveCollection(name, user, 'write')
  if (body !== null && (typeof body !== 'object' || Array.isArray(body))) throw badRequest('Ожидается объект')
  id = String(id || newDocId())
  if (id.length > 200 || id.includes('/')) throw badRequest('Недопустимый id')

  const existing = mode === 'create' ? null : await lockRow(client, col, id)
  if (existing && existing.tenant_id !== user.tenantId) throw notFound() // never reveal other schools' ids
  if (mode === 'update' && !existing) throw notFound('Документ не найден')

  const before = existing?.data || null
  let after
  if (mode === 'update') after = applyUpdate(before, body)
  else if (mode === 'merge') after = mergeDoc(before, body)
  else after = prepareDoc(body)
  after.tenantId = user.tenantId
  restoreSlimmed(col.table, before, after)
  dropPasswords(col.table, after)

  if (!ownsDoc(col, user, id, after) || (before && !ownsDoc(col, user, id, before))) throw forbidden()

  let passwordHash
  if (col.table === 'employees') {
    passwordHash = await guardEmployeeWrite(user, id, before, after, changedTopLevelKeys(before, after))
  }

  const insert = () => client.query(
    `INSERT INTO ${col.table} (id, tenant_id, data${passwordHash ? ', password_hash' : ''})
     VALUES ($1, $2, $3${passwordHash ? ', $4' : ''}) RETURNING ${V_SQL} AS v`,
    passwordHash ? [id, user.tenantId, after, passwordHash] : [id, user.tenantId, after]
  )
  let written
  if (mode === 'create') {
    try {
      written = await insert()
    } catch (err) {
      if (err.code === '23505') throw new HttpError(409, 'Документ с таким id уже существует')
      throw err
    }
  } else if (existing) {
    // An admin resetting someone's password ends that person's sessions. Your
    // own change keeps your session (POST /api/auth/password also ends the others).
    const revoke = passwordHash && id !== user.employeeId ? ', token_version = token_version + 1' : ''
    written = await client.query(
      `UPDATE ${col.table} SET data = $2${passwordHash ? `, password_hash = $3${revoke}` : ''}
        WHERE id = $1 RETURNING ${V_SQL} AS v`,
      passwordHash ? [id, after, passwordHash] : [id, after]
    )
  } else {
    written = await insert()
  }
  return { id, data: after, v: written.rows[0]?.v }
}

export async function deleteDocument(client, user, name, id) {
  const col = resolveCollection(name, user, 'write')
  const existing = await lockRow(client, col, String(id))
  // Firestore deleteDoc() on a missing doc succeeds silently — keep that.
  if (!existing || existing.tenant_id !== user.tenantId) return
  if (!ownsDoc(col, user, id, existing.data)) throw forbidden()
  if (col.table === 'employees' && !PEOPLE_ROLES.has(user.role) && existing.data?.role !== 'student') throw forbidden()
  await client.query(`DELETE FROM ${col.table} WHERE id = $1`, [String(id)])
}
