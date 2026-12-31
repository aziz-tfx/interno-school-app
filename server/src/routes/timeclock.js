// Учёт рабочего времени: Hikvision face terminals → arrivals, lateness,
// табель and pay.
//
// From the terminal (no login — the token in the URL is the key):
//   POST /api/timeclock/hik/:token          «HTTP Listening» pushes
//
// For the app:
//   GET    /api/timeclock/today[?date]          who came, who is late, who is missing
//   GET    /api/timeclock/report?month=YYYY-MM  табель + pay for the month
//   GET    /api/timeclock/events?from&to[&employeeId]   raw marks
//   POST   /api/timeclock/events               add a mark by hand (forgot to check out)
//   DELETE /api/timeclock/events/:id           remove a wrong mark
//   PUT    /api/timeclock/marks                vacation / sick / за свой счёт / day off
//   GET    /api/timeclock/staff                who is tracked, numbers, schedules, pay
//   PUT    /api/timeclock/staff/:employeeId    track someone, set schedule and pay
//   POST   /api/timeclock/staff/:employeeId/photo    face photo → every terminal
//   POST   /api/timeclock/staff/:employeeId/sync     (re)send the person to the terminals
//   POST   /api/timeclock/staff/:employeeId/unsync   remove them from the terminals
//   GET/POST/PATCH/DELETE /api/timeclock/devices[/:id]   terminals
//   POST   /api/timeclock/devices/:id/check     test the connection
//   POST   /api/timeclock/devices/:id/pull      fetch the terminal's log for a period
//
// Who sees what: only the school's owner and admins — the whole section,
// everybody's time and pay. Everyone else gets 403, their own time included
// (the school decided the section stays with the management).

import { randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tx } from '../db.js'
import { loadRules } from '../crm/rules.js'
import { cameThroughDoor } from '../crm/distribution.js'
import { isStudent } from '../collections.js'
import { badRequest, forbidden, notFound, HttpError } from '../lib/errors.js'
import {
  MARK_KINDS, localDate, fromLocal, monthDays, summarizeDay, summarizeMonth,
  normalizeSchedule, normalizePay, hhmm, localMinutes,
} from '../timeclock/calc.js'
import {
  extractEventDoc, readHikEvent, normalizeAddress, assertPublicAddress,
  deviceInfo, upsertPerson, uploadFace, deletePerson, fetchAccessEvents, DeviceError,
} from '../timeclock/hikvision.js'

export const MANAGE_ROLES = new Set(['owner', 'admin'])
const VIEW_ROLES = MANAGE_ROLES
const PAY_ROLES = MANAGE_ROLES

const canManage = (u) => MANAGE_ROLES.has(u.role)
const canViewAll = (u) => VIEW_ROLES.has(u.role)
const canSeePay = (u) => PAY_ROLES.has(u.role)

const MAX_PHOTO_BYTES = 400 * 1024
const PULL_BACK_DAYS = 7

const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''))
const isMonth = (s) => /^\d{4}-\d{2}$/.test(String(s || ''))
const isTime = (s) => /^\d{1,2}:\d{2}$/.test(String(s || ''))

// ─── Shared with the background catch-up (index.js) ──────────────────────

/** Store one recognition; false when it was already there */
export async function recordAccess(db, { tenantId, deviceId, employeeNo, name, at, verifyMode }) {
  const no = String(employeeNo)
  const { rows: [staff] } = /^\d+$/.test(no)
    ? await db.query('SELECT employee_id FROM timeclock_staff WHERE tenant_id = $1 AND employee_no = $2', [tenantId, Number(no)])
    : { rows: [] }
  const { rowCount } = await db.query(`
    INSERT INTO timeclock_events (tenant_id, employee_id, employee_no, person_name, device_id, at, source, verify_mode)
    VALUES ($1, $2, $3, $4, $5, $6, 'device', $7)
    ON CONFLICT (device_id, employee_no, at) WHERE device_id IS NOT NULL DO NOTHING`,
  [tenantId, staff?.employee_id || null, no, name || null, deviceId, at, verifyMode || null])
  if (rowCount && staff) await atWork(db, tenantId, staff.employee_id, at)
  return rowCount > 0
}

/** The CRM puts a manager who has come to work on the line; its trouble is not the door's. */
async function atWork(db, tenantId, employeeId, at) {
  try {
    await cameThroughDoor(db, tenantId, employeeId, new Date(at), await loadRules(db, tenantId))
  } catch (err) { console.error('crm line: door event not handled:', err.message) }
}

/** Fetch the terminal's log for a period into timeclock_events */
export async function pullDevice(pool, device, { from, to }) {
  const events = await fetchAccessEvents(device, { from, to })
  let added = 0
  for (const e of events) {
    if (await recordAccess(pool, { tenantId: device.tenant_id, deviceId: device.id, ...e })) added++
  }
  const lastAt = events.reduce((m, e) => (!m || e.at > m ? e.at : m), null)
  await pool.query(`
    UPDATE timeclock_devices
       SET pulled_until = GREATEST(coalesce(pulled_until, $2), $2), last_error = NULL,
           last_event_at = GREATEST(last_event_at, $3)
     WHERE id = $1`, [device.id, to, lastAt])
  return { found: events.length, added }
}

/**
 * Every terminal the server can reach: fetch what the push may have missed
 * (the office internet was down, the server restarted). Quiet on failure —
 * the error is shown on the terminal's card in the app.
 */
export async function pullAllDevices(pool, log) {
  const { rows } = await pool.query("SELECT * FROM timeclock_devices WHERE coalesce(address, '') <> ''")
  for (const d of rows) {
    const to = new Date()
    const floor = new Date(to.getTime() - PULL_BACK_DAYS * 86_400_000)
    // a little overlap: an event stamped just before the last pull may arrive late
    const from = d.pulled_until ? new Date(Math.max(new Date(d.pulled_until).getTime() - 10 * 60_000, floor.getTime())) : floor
    try {
      const r = await pullDevice(pool, d, { from, to })
      if (r.added) log?.info({ device: d.id, added: r.added }, 'timeclock: events fetched from terminal')
    } catch (err) {
      await pool.query('UPDATE timeclock_devices SET last_error = $2 WHERE id = $1', [d.id, String(err.message || err).slice(0, 300)])
    }
  }
}

// ─── Routes ──────────────────────────────────────────────────────────────

export default async function timeclockRoutes(app, { pool, config }) {
  const T = (req) => req.user.tenantId
  const staffOnly = async (req) => { if (isStudent(req.user)) throw forbidden() }
  const managers = async (req) => { if (!canManage(req.user)) throw forbidden() }
  const viewers = async (req) => { if (!canViewAll(req.user)) throw forbidden() }
  // every route of the section is for the owner and admins only
  const auth = (...checks) => ({ preHandler: [app.authenticate, staffOnly, managers, ...checks] })
  const photoPath = (tenantId, employeeId) =>
    join(config.filesDir, 'timeclock', encodeURIComponent(tenantId), `${encodeURIComponent(employeeId)}.jpg`)

  // ── The terminal's pushes ──
  // Its own scope: the terminal sends multipart / XML (or no content type at
  // all), which the rest of the API never accepts. Everything arrives as raw
  // bytes, JSON too — a body the default parser rejects would earn the
  // terminal a 400, and it would resend that event forever.
  await app.register(async (hik) => {
    hik.removeAllContentTypeParsers()
    hik.addContentTypeParser('*', { parseAs: 'buffer' }, (req, body, done) => done(null, body))
    const receive = async (req, reply) => {
      const { rows: [device] } = await pool.query(
        'UPDATE timeclock_devices SET last_seen_at = now() WHERE push_token = $1 RETURNING id, tenant_id',
        [String(req.params.token)])
      if (!device) return reply.code(404).send('unknown terminal')
      if (req.method === 'POST') {
        const ev = readHikEvent(extractEventDoc(req.headers['content-type'], req.body))
        if (ev.kind === 'access') {
          const added = await recordAccess(pool, { tenantId: device.tenant_id, deviceId: device.id, ...ev })
          if (added) {
            await pool.query('UPDATE timeclock_devices SET last_event_at = GREATEST(last_event_at, $2) WHERE id = $1', [device.id, ev.at])
          }
        }
      }
      // The terminal only needs a 200, otherwise it retries the same event
      return reply.code(200).type('text/plain').send('OK')
    }
    const opts = { bodyLimit: 10 * 1024 * 1024, config: { rateLimit: { max: 600, timeWindow: '1 minute' } } }
    hik.post('/api/timeclock/hik/:token', opts, receive)
    hik.get('/api/timeclock/hik/:token', opts, receive) // the terminal's «test» button
  })

  // ── Helpers ──

  async function loadEmployee(tenantId, employeeId) {
    const { rows: [e] } = await pool.query(
      `SELECT id, data->>'name' AS name, role, status, data->>'branch' AS branch,
              coalesce((data->>'deleted')::boolean, false) AS deleted
         FROM employees WHERE tenant_id = $1 AND id = $2`, [tenantId, String(employeeId)])
    if (!e || e.role === 'student') throw notFound('Сотрудник не найден')
    return e
  }

  /** The person's timeclock row, created with the next free number if needed */
  async function ensureStaff(tenantId, employeeId) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const { rows: [row] } = await pool.query(`
          INSERT INTO timeclock_staff (tenant_id, employee_id, employee_no)
          SELECT $1, $2, coalesce(max(employee_no), 0) + 1 FROM timeclock_staff WHERE tenant_id = $1
          ON CONFLICT (tenant_id, employee_id) DO UPDATE SET tracked = timeclock_staff.tracked
          RETURNING *`, [tenantId, employeeId])
        // a recognition that came in before the person was linked
        await pool.query(`
          UPDATE timeclock_events SET employee_id = $2
           WHERE tenant_id = $1 AND employee_id IS NULL AND employee_no = $3`,
        [tenantId, employeeId, String(row.employee_no)])
        return row
      } catch (err) {
        if (err.code !== '23505') throw err // two people got the same number: try the next one
      }
    }
    throw new HttpError(409, 'Не удалось выдать номер, попробуйте ещё раз')
  }

  const mapDevice = (d, req) => {
    const base = config.publicUrl || `https://${req.headers.host}`
    const host = new URL(base).host
    const path = `/api/timeclock/hik/${d.push_token}`
    return {
      id: d.id, name: d.name, branch: d.branch,
      address: d.address || '', username: d.username || '', hasPassword: Boolean(d.password),
      model: d.model, serial: d.serial,
      lastSeenAt: d.last_seen_at, lastEventAt: d.last_event_at, pulledUntil: d.pulled_until, lastError: d.last_error,
      push: { url: `${base}${path}`, host, path },
    }
  }

  const mapStaff = (s, withPay) => s && ({
    employeeNo: s.employee_no,
    tracked: s.tracked,
    schedule: s.schedule || {},
    ...(withPay && { pay: s.pay || {} }),
    hasPhoto: s.has_photo,
    enrolled: s.enrolled || {},
  })

  async function devicesOf(tenantId) {
    return (await pool.query('SELECT * FROM timeclock_devices WHERE tenant_id = $1 ORDER BY created_at', [tenantId])).rows
  }

  /** Send a person (and their photo) to every terminal the server can reach */
  async function syncPerson(tenantId, employee, staff) {
    const devices = (await devicesOf(tenantId)).filter(d => d.address)
    const jpeg = staff.has_photo ? await readFile(photoPath(tenantId, employee.id)).catch(() => null) : null
    const results = []
    const enrolled = { ...(staff.enrolled || {}) }
    for (const d of devices) {
      const r = { deviceId: d.id, device: d.name, ok: false, face: false, error: null }
      try {
        await upsertPerson(d, { employeeNo: staff.employee_no, name: employee.name })
        r.ok = true
        if (jpeg) { await uploadFace(d, { employeeNo: staff.employee_no, jpeg }); r.face = true }
      } catch (err) {
        if (!(err instanceof DeviceError)) throw err
        r.error = err.message
      }
      enrolled[d.id] = { at: new Date().toISOString(), ok: r.ok, face: r.face, error: r.error }
      results.push(r)
    }
    await pool.query('UPDATE timeclock_staff SET enrolled = $3, updated_at = now() WHERE tenant_id = $1 AND employee_id = $2',
      [tenantId, employee.id, enrolled])
    return results
  }

  // ── Terminals ──

  app.get('/api/timeclock/devices', auth(managers), async (req) => {
    return { devices: (await devicesOf(T(req))).map(d => mapDevice(d, req)) }
  })

  async function cleanDeviceInput(body, { partial }) {
    const out = {}
    if (!partial || body.name !== undefined) {
      const name = String(body.name ?? '').trim()
      if (!name) throw badRequest('Укажите название терминала')
      out.name = name.slice(0, 100)
    }
    if (body.branch !== undefined) out.branch = body.branch ? String(body.branch).slice(0, 100) : null
    if (body.address !== undefined) {
      if (!String(body.address || '').trim()) out.address = null
      else {
        const origin = normalizeAddress(body.address)
        if (!origin) throw badRequest('Адрес терминала — например 85.10.20.30:8080')
        try { await assertPublicAddress(origin, { allowPrivate: config.timeclockAllowPrivate }) } catch (err) { throw badRequest(err.message) }
        out.address = origin
      }
    }
    if (body.username !== undefined) out.username = String(body.username || '').trim().slice(0, 64) || null
    // empty password = keep the stored one
    if (body.password) out.password = String(body.password).slice(0, 128)
    return out
  }

  app.post('/api/timeclock/devices', auth(managers), async (req, reply) => {
    const d = await cleanDeviceInput(req.body || {}, { partial: false })
    const { rows: [row] } = await pool.query(`
      INSERT INTO timeclock_devices (tenant_id, name, branch, address, username, password, push_token)
      VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [T(req), d.name, d.branch ?? null, d.address ?? null, d.username ?? 'admin', d.password ?? null, randomBytes(18).toString('base64url')])
    reply.code(201)
    return mapDevice(row, req)
  })

  app.patch('/api/timeclock/devices/:id', auth(managers), async (req) => {
    const d = await cleanDeviceInput(req.body || {}, { partial: true })
    const keys = Object.keys(d)
    if (!keys.length) throw badRequest('Нечего менять')
    const sets = keys.map((k, i) => `${k} = $${i + 3}`)
    const { rows: [row] } = await pool.query(
      `UPDATE timeclock_devices SET ${sets.join(', ')} WHERE tenant_id = $1 AND id = $2 RETURNING *`,
      [T(req), req.params.id, ...keys.map(k => d[k])]).catch(badId)
    if (!row) throw notFound('Терминал не найден')
    return mapDevice(row, req)
  })

  app.delete('/api/timeclock/devices/:id', auth(managers), async (req) => {
    const { rowCount } = await pool.query('DELETE FROM timeclock_devices WHERE tenant_id = $1 AND id = $2', [T(req), req.params.id]).catch(badId)
    if (!rowCount) throw notFound('Терминал не найден')
    return { ok: true }
  })

  async function loadDevice(req) {
    const { rows: [d] } = await pool.query('SELECT * FROM timeclock_devices WHERE tenant_id = $1 AND id = $2', [T(req), req.params.id]).catch(badId)
    if (!d) throw notFound('Терминал не найден')
    if (!d.address) throw badRequest('Сначала укажите адрес терминала, по которому до него может достучаться сервер')
    return d
  }
  const deviceCall = async (fn) => {
    try { return await fn() } catch (err) {
      // 422, not 5xx: the error handler hides 5xx messages, and this one is for the admin
      if (err instanceof DeviceError) throw new HttpError(422, err.message)
      throw err
    }
  }

  app.post('/api/timeclock/devices/:id/check', auth(managers), async (req) => {
    const d = await loadDevice(req)
    const info = await deviceCall(() => deviceInfo(d)).catch(async (err) => {
      await pool.query('UPDATE timeclock_devices SET last_error = $2 WHERE id = $1', [d.id, err.message])
      throw err
    })
    const { rows: [row] } = await pool.query(
      'UPDATE timeclock_devices SET model = $2, serial = $3, last_error = NULL WHERE id = $1 RETURNING *',
      [d.id, info.model, info.serial])
    return { ok: true, info, device: mapDevice(row, req) }
  })

  app.post('/api/timeclock/devices/:id/pull', auth(managers), async (req) => {
    const d = await loadDevice(req)
    const { from, to } = req.body || {}
    if (!isDate(from) || !isDate(to) || from > to) throw badRequest('Укажите период')
    const start = fromLocal(from), end = new Date(fromLocal(to).getTime() + 86_400_000 - 1000)
    if (end - start > 62 * 86_400_000) throw badRequest('Не больше двух месяцев за раз')
    return deviceCall(() => pullDevice(pool, d, { from: start, to: end }))
  })

  // ── People ──

  app.get('/api/timeclock/staff', auth(viewers), async (req) => {
    const { rows } = await pool.query(`
      SELECT e.id, e.data->>'name' AS name, e.role, e.status, e.data->>'branch' AS branch, s.*
        FROM employees e
        LEFT JOIN timeclock_staff s ON s.tenant_id = e.tenant_id AND s.employee_id = e.id
       WHERE e.tenant_id = $1 AND e.role IS DISTINCT FROM 'student'
         AND coalesce((e.data->>'deleted')::boolean, false) = false
         AND (e.status IS NULL OR e.status NOT IN ('pending', 'rejected'))
       ORDER BY e.data->>'name'`, [T(req)])
    const withPay = canSeePay(req.user)
    return {
      staff: rows.map(r => ({
        employeeId: r.id, name: r.name, role: r.role, status: r.status, branch: r.branch,
        timeclock: r.employee_no == null ? null : mapStaff(r, withPay),
      })),
    }
  })

  app.put('/api/timeclock/staff/:employeeId', auth(managers), async (req) => {
    const tenantId = T(req)
    const emp = await loadEmployee(tenantId, req.params.employeeId)
    const body = req.body || {}
    await ensureStaff(tenantId, emp.id)
    const sets = [], vals = [tenantId, emp.id]
    if (body.tracked !== undefined) { vals.push(Boolean(body.tracked)); sets.push(`tracked = $${vals.length}`) }
    if (body.schedule !== undefined) {
      let schedule
      try { schedule = normalizeSchedule(body.schedule) } catch (err) { throw badRequest(err.message) }
      vals.push(schedule); sets.push(`schedule = $${vals.length}`)
    }
    if (body.pay !== undefined) { vals.push(normalizePay(body.pay)); sets.push(`pay = $${vals.length}`) }
    // The number the person already has on the terminal (people added there
    // by hand before the app): set it so their passes land on them.
    let newNo = null
    if (body.employeeNo !== undefined && body.employeeNo !== null && body.employeeNo !== '') {
      newNo = Number(body.employeeNo)
      if (!Number.isInteger(newNo) || newNo < 1 || newNo > 99_999_999) throw badRequest('Номер на терминале — целое число от 1')
      const { rows: [taken] } = await pool.query(`
        SELECT e.data->>'name' AS name FROM timeclock_staff s JOIN employees e ON e.id = s.employee_id
         WHERE s.tenant_id = $1 AND s.employee_no = $2 AND s.employee_id <> $3`, [tenantId, newNo, emp.id])
      if (taken) throw new HttpError(409, `Номер ${newNo} уже у сотрудника «${taken.name}»`)
      vals.push(newNo); sets.push(`employee_no = $${vals.length}`)
    }
    const { rows: [row] } = await pool.query(
      `UPDATE timeclock_staff SET ${[...sets, 'updated_at = now()'].join(', ')}
        WHERE tenant_id = $1 AND employee_id = $2 RETURNING *`, vals)
    if (newNo != null) {
      // passes already received under that number become this person's
      await pool.query(`
        UPDATE timeclock_events SET employee_id = $2
         WHERE tenant_id = $1 AND employee_id IS NULL AND employee_no = $3`, [tenantId, emp.id, String(newNo)])
    }
    return { employeeId: emp.id, timeclock: mapStaff(row, canSeePay(req.user)) }
  })

  // Numbers the terminal sent that belong to nobody in the app yet (people
  // added on the terminal by hand) — to link them to employees.
  app.get('/api/timeclock/unlinked', auth(managers), async (req) => {
    const { rows } = await pool.query(`
      SELECT employee_no, max(person_name) AS name, count(*)::int AS passes, max(at) AS last_at
        FROM timeclock_events
       WHERE tenant_id = $1 AND employee_id IS NULL AND deleted_at IS NULL AND employee_no <> ''
         AND at > now() - interval '60 days'
       GROUP BY employee_no ORDER BY max(at) DESC LIMIT 200`, [T(req)])
    return { numbers: rows.map(r => ({ employeeNo: r.employee_no, name: r.name, passes: r.passes, lastAt: r.last_at })) }
  })

  app.post('/api/timeclock/staff/:employeeId/photo', {
    ...auth(managers), bodyLimit: 2 * 1024 * 1024,
  }, async (req) => {
    const tenantId = T(req)
    const emp = await loadEmployee(tenantId, req.params.employeeId)
    const b64 = String(req.body?.image || '').replace(/^data:image\/jpe?g;base64,/, '')
    const jpeg = Buffer.from(b64, 'base64')
    if (jpeg.length < 2000 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) throw badRequest('Нужна фотография в формате JPEG')
    if (jpeg.length > MAX_PHOTO_BYTES) throw badRequest('Фото слишком большое (до 400 КБ)')
    const staff = await ensureStaff(tenantId, emp.id)
    const file = photoPath(tenantId, emp.id)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, jpeg)
    const { rows: [row] } = await pool.query(
      'UPDATE timeclock_staff SET has_photo = true, tracked = true, updated_at = now() WHERE tenant_id = $1 AND employee_id = $2 RETURNING *',
      [tenantId, emp.id])
    const results = await syncPerson(tenantId, emp, { ...staff, ...row })
    return { employeeNo: row.employee_no, results }
  })

  app.get('/api/timeclock/staff/:employeeId/photo', auth(managers), async (req, reply) => {
    const emp = await loadEmployee(T(req), req.params.employeeId)
    const jpeg = await readFile(photoPath(T(req), emp.id)).catch(() => null)
    if (!jpeg) throw notFound('Фото нет')
    reply.header('Cache-Control', 'private, no-store')
    return reply.type('image/jpeg').send(jpeg)
  })

  app.post('/api/timeclock/staff/:employeeId/sync', auth(managers), async (req) => {
    const tenantId = T(req)
    const emp = await loadEmployee(tenantId, req.params.employeeId)
    if (emp.status === 'fired' || emp.deleted) throw badRequest('Сотрудник уволен — его не нужно добавлять на терминал')
    const staff = await ensureStaff(tenantId, emp.id)
    return { employeeNo: staff.employee_no, results: await syncPerson(tenantId, emp, staff) }
  })

  app.post('/api/timeclock/staff/:employeeId/unsync', auth(managers), async (req) => {
    const tenantId = T(req)
    const emp = await loadEmployee(tenantId, req.params.employeeId)
    const { rows: [staff] } = await pool.query('SELECT * FROM timeclock_staff WHERE tenant_id = $1 AND employee_id = $2', [tenantId, emp.id])
    if (!staff) return { results: [] }
    const results = []
    for (const d of (await devicesOf(tenantId)).filter(x => x.address)) {
      try {
        await deletePerson(d, { employeeNo: staff.employee_no })
        results.push({ deviceId: d.id, device: d.name, ok: true })
      } catch (err) {
        if (!(err instanceof DeviceError)) throw err
        results.push({ deviceId: d.id, device: d.name, ok: false, error: err.message })
      }
    }
    const remove = Boolean(req.body?.forgetPhoto)
    if (remove) await unlink(photoPath(tenantId, emp.id)).catch(() => {})
    await pool.query(`
      UPDATE timeclock_staff SET enrolled = '{}', tracked = false, has_photo = has_photo AND NOT $3, updated_at = now()
       WHERE tenant_id = $1 AND employee_id = $2`, [tenantId, emp.id, remove])
    return { results }
  })

  // ── Marks and day exceptions ──

  /** Employees whose time this user may see: null = everyone */
  const scopeOf = (req) => (canViewAll(req.user) ? null : req.user.employeeId)

  app.get('/api/timeclock/events', auth(), async (req) => {
    const { from, to } = req.query
    if (!isDate(from) || !isDate(to) || from > to) throw badRequest('Укажите период')
    const scope = scopeOf(req)
    const employeeId = scope || (req.query.employeeId ? String(req.query.employeeId) : null)
    const { rows } = await pool.query(`
      SELECT ev.*, d.name AS device_name
        FROM timeclock_events ev LEFT JOIN timeclock_devices d ON d.id = ev.device_id
       WHERE ev.tenant_id = $1 AND ev.deleted_at IS NULL AND ev.at >= $2 AND ev.at < $3
         AND ($4::text IS NULL OR ev.employee_id = $4)
         AND ($5 OR ev.employee_id IS NOT NULL)
       ORDER BY ev.at DESC LIMIT 5000`,
    [T(req), fromLocal(from), new Date(fromLocal(to).getTime() + 86_400_000), employeeId, canManage(req.user)])
    return {
      events: rows.map(r => ({
        id: String(r.id), employeeId: r.employee_id, employeeNo: r.employee_no, personName: r.person_name,
        at: r.at, date: localDate(r.at), time: hhmm(localMinutes(r.at)),
        source: r.source, device: r.device_name, verifyMode: r.verify_mode, note: r.note,
      })),
    }
  })

  app.post('/api/timeclock/events', auth(managers), async (req, reply) => {
    const { employeeId, date, time, note } = req.body || {}
    if (!isDate(date) || !isTime(time)) throw badRequest('Укажите дату и время')
    const emp = await loadEmployee(T(req), employeeId)
    const staff = await ensureStaff(T(req), emp.id)
    const { rows: [row] } = await pool.query(`
      INSERT INTO timeclock_events (tenant_id, employee_id, employee_no, at, source, note, created_by)
      VALUES ($1, $2, $3, $4, 'manual', $5, $6) RETURNING id`,
    [T(req), emp.id, String(staff.employee_no), fromLocal(date, time.padStart(5, '0')), String(note || '').slice(0, 300) || null, req.user.employeeId])
    reply.code(201)
    return { id: String(row.id) }
  })

  app.delete('/api/timeclock/events/:id', auth(managers), async (req) => {
    if (!/^\d+$/.test(String(req.params.id))) throw notFound('Отметка не найдена')
    const { rowCount } = await pool.query(
      'UPDATE timeclock_events SET deleted_at = now() WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL',
      [T(req), req.params.id])
    if (!rowCount) throw notFound('Отметка не найдена')
    return { ok: true }
  })

  app.put('/api/timeclock/marks', auth(managers), async (req) => {
    const { employeeId, date, kind, note } = req.body || {}
    const dates = Array.isArray(date) ? date : [date]
    if (!dates.length || dates.length > 62 || !dates.every(isDate)) throw badRequest('Укажите дату')
    const emp = await loadEmployee(T(req), employeeId)
    if (kind && !MARK_KINDS.includes(kind)) throw badRequest('Неизвестный тип дня')
    await tx(pool, async (c) => {
      for (const d of dates) {
        if (!kind) {
          await c.query('DELETE FROM timeclock_marks WHERE tenant_id = $1 AND employee_id = $2 AND date = $3', [T(req), emp.id, d])
        } else {
          await c.query(`
            INSERT INTO timeclock_marks (tenant_id, employee_id, date, kind, note, created_by) VALUES ($1, $2, $3, $4, $5, $6)
            ON CONFLICT (tenant_id, employee_id, date) DO UPDATE SET kind = EXCLUDED.kind, note = EXCLUDED.note, created_by = EXCLUDED.created_by`,
          [T(req), emp.id, d, kind, String(note || '').slice(0, 300) || null, req.user.employeeId])
        }
      }
    })
    return { ok: true }
  })

  // ── The day and the month ──

  /**
   * Employees to report on: tracked ones still working, plus anybody with a
   * mark in the period (someone fired mid-month still gets paid for it).
   */
  async function loadPeriod(req, fromDate, toDate) {
    const tenantId = T(req)
    const scope = scopeOf(req)
    const start = fromLocal(fromDate)
    const end = new Date(fromLocal(toDate).getTime() + 86_400_000)
    const [{ rows: people }, { rows: events }, { rows: marks }] = await Promise.all([
      pool.query(`
        SELECT e.id, e.data->>'name' AS name, e.role, e.status, e.data->>'branch' AS branch,
               s.employee_no, s.schedule, s.pay, s.tracked
          FROM employees e
          LEFT JOIN timeclock_staff s ON s.tenant_id = e.tenant_id AND s.employee_id = e.id
         WHERE e.tenant_id = $1 AND e.role IS DISTINCT FROM 'student'
           AND ($4::text IS NULL OR e.id = $4)
           AND (
             (s.tracked AND coalesce((e.data->>'deleted')::boolean, false) = false
               AND (e.status IS NULL OR e.status NOT IN ('pending', 'rejected', 'fired')))
             OR EXISTS (SELECT 1 FROM timeclock_events ev WHERE ev.tenant_id = e.tenant_id AND ev.employee_id = e.id
                          AND ev.deleted_at IS NULL AND ev.at >= $2 AND ev.at < $3)
           )
         ORDER BY e.data->>'name'`, [tenantId, start, end, scope]),
      pool.query(`
        SELECT employee_id, at FROM timeclock_events
         WHERE tenant_id = $1 AND deleted_at IS NULL AND employee_id IS NOT NULL
           AND at >= $2 AND at < $3 AND ($4::text IS NULL OR employee_id = $4)
         ORDER BY at`, [tenantId, start, end, scope]),
      pool.query(`
        SELECT employee_id, date, kind, note FROM timeclock_marks
         WHERE tenant_id = $1 AND date BETWEEN $2 AND $3 AND ($4::text IS NULL OR employee_id = $4)`,
      [tenantId, fromDate, toDate, scope]),
    ])
    const punches = new Map() // `${employeeId}|${date}` → Date[]
    for (const e of events) {
      const k = `${e.employee_id}|${localDate(e.at)}`
      if (!punches.has(k)) punches.set(k, [])
      punches.get(k).push(e.at)
    }
    const markOf = new Map(marks.map(m => [`${m.employee_id}|${m.date}`, m]))
    return { people, punches, markOf }
  }

  const personOut = (p) => ({ employeeId: p.id, name: p.name, role: p.role, branch: p.branch, status: p.status, employeeNo: p.employee_no })

  app.get('/api/timeclock/today', auth(), async (req) => {
    const now = new Date()
    const date = isDate(req.query.date) ? req.query.date : localDate(now)
    const { people, punches, markOf } = await loadPeriod(req, date, date)
    return {
      date,
      people: people.map(p => {
        const list = punches.get(`${p.id}|${date}`) || []
        const day = summarizeDay({ date, punches: list, schedule: p.schedule, mark: markOf.get(`${p.id}|${date}`)?.kind, now })
        // One terminal at the door: odd number of passes today = inside
        const onSite = date === localDate(now) && list.length % 2 === 1
        return { ...personOut(p), day, onSite, lastAt: list.length ? list[list.length - 1] : null }
      }),
    }
  })

  app.get('/api/timeclock/report', auth(), async (req) => {
    const month = isMonth(req.query.month) ? req.query.month : localDate(new Date()).slice(0, 7)
    const dates = monthDays(month)
    const { people, punches, markOf } = await loadPeriod(req, dates[0], dates[dates.length - 1])
    const withPay = canSeePay(req.user)
    const now = new Date()
    return {
      month,
      dates,
      canSeePay: withPay,
      people: people.map(p => {
        const days = dates.map(date => {
          const m = markOf.get(`${p.id}|${date}`)
          const d = summarizeDay({ date, punches: punches.get(`${p.id}|${date}`) || [], schedule: p.schedule, mark: m?.kind, now })
          return m?.note ? { ...d, markNote: m.note } : d
        })
        const { totals, pay } = summarizeMonth({ days, pay: p.pay })
        return {
          ...personOut(p), hasSchedule: Object.keys(p.schedule?.days || {}).length > 0,
          totals, ...(withPay && { pay, payRate: p.pay || {} }), days,
        }
      }),
    }
  })
}

// A malformed uuid in the URL is "not found", not a 500
function badId(err) {
  if (err?.code === '22P02') return { rows: [], rowCount: 0 }
  throw err
}
