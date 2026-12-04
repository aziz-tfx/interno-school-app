import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createHash } from 'node:crypto'
import { setup, USERS } from './helpers.js'
import { summarizeDay, summarizeMonth, normalizeSchedule, monthDays, fromLocal } from '../src/timeclock/calc.js'
import { extractEventDoc, readHikEvent, normalizeAddress, assertPublicAddress } from '../src/timeclock/hikvision.js'

const ctx = setup()
const owner = () => ctx.as('owner')

// ─── A fake DS-K1T343: ISAPI behind Digest auth ──────────────────────────
const fake = { users: new Map(), faces: new Map(), deleted: [], events: [], requests: [] }
let fakeServer, fakeAddress
const md5 = (s) => createHash('md5').update(s).digest('hex')
const REALM = 'DS-K1T343', NONCE = 'abc123'

function digestOk(header, method) {
  if (!/^Digest /.test(header || '')) return false
  const get = (k) => new RegExp(`${k}="?([^",]+)"?`).exec(header)?.[1]
  const ha1 = md5(`admin:${REALM}:term-pass`)
  const ha2 = md5(`${method}:${get('uri')}`)
  return get('response') === md5(`${ha1}:${get('nonce')}:${get('nc')}:${get('cnonce')}:${get('qop')}:${ha2}`)
}

before(async () => {
  fakeServer = createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks)
      if (!digestOk(req.headers.authorization, req.method)) {
        res.writeHead(401, { 'WWW-Authenticate': `Digest qop="auth", realm="${REALM}", nonce="${NONCE}", stale="FALSE"` })
        return res.end()
      }
      fake.requests.push(`${req.method} ${req.url.split('?')[0]}`)
      const json = (o, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)) }
      const ok = () => json({ statusCode: 1, statusString: 'OK' })
      const path = req.url.split('?')[0]
      if (path === '/ISAPI/System/deviceInfo') {
        res.writeHead(200, { 'Content-Type': 'application/xml' })
        return res.end('<?xml version="1.0"?><DeviceInfo><deviceName>Door</deviceName><model>DS-K1T343EWX</model><serialNumber>AK2114931</serialNumber></DeviceInfo>')
      }
      if (path === '/ISAPI/AccessControl/UserInfo/Record') {
        const u = JSON.parse(body).UserInfo
        if (fake.users.has(u.employeeNo)) return json({ statusCode: 6, statusString: 'Invalid Content', subStatusCode: 'employeeNoAlreadyExist' }, 400)
        fake.users.set(u.employeeNo, u.name); return ok()
      }
      if (path === '/ISAPI/AccessControl/UserInfo/Modify') {
        const u = JSON.parse(body).UserInfo
        fake.users.set(u.employeeNo, u.name); return ok()
      }
      if (path === '/ISAPI/Intelligent/FDLib/FDSetUp') {
        const meta = /\{[^}]*"FPID":"(\d+)"[^}]*\}/.exec(body.toString('latin1'))
        const hasJpeg = body.includes(Buffer.from([0xff, 0xd8]))
        if (!meta || !hasJpeg) return json({ statusCode: 6, subStatusCode: 'badFace' }, 400)
        fake.faces.set(meta[1], true); return ok()
      }
      if (path === '/ISAPI/AccessControl/UserInfo/Delete') {
        const no = JSON.parse(body).UserInfoDelCond.EmployeeNoList[0].employeeNo
        fake.users.delete(no); fake.faces.delete(no); fake.deleted.push(no); return ok()
      }
      if (path === '/ISAPI/AccessControl/AcsEvent') {
        const cond = JSON.parse(body).AcsEventCond
        const all = fake.events.filter(e => new Date(e.time) >= new Date(cond.startTime) && new Date(e.time) <= new Date(cond.endTime))
        const page = all.slice(cond.searchResultPosition, cond.searchResultPosition + 2) // tiny pages: test paging
        const more = cond.searchResultPosition + page.length < all.length
        return json({ AcsEvent: { searchID: cond.searchID, responseStatusStrg: more ? 'MORE' : 'OK', numOfMatches: page.length, totalMatches: all.length, InfoList: page } })
      }
      json({ statusCode: 4, subStatusCode: 'notSupport' }, 404)
    })
  })
  await new Promise(r => fakeServer.listen(0, '127.0.0.1', r))
  fakeAddress = `127.0.0.1:${fakeServer.address().port}`
})
after(() => fakeServer?.close())

// A tiny but valid-looking JPEG (the server checks the magic bytes and size)
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(3000, 7), Buffer.from([0xff, 0xd9])])

function pushMultipart(token, event, { withImage = true } = {}) {
  const b = 'MIME_boundary'
  const parts = [
    Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="event_log"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(event)}\r\n`),
    ...(withImage ? [Buffer.from(`--${b}\r\nContent-Disposition: form-data; name="Picture"; filename="Picture.jpg"\r\nContent-Type: image/jpeg\r\n\r\n`), JPEG, Buffer.from('\r\n')] : []),
    Buffer.from(`--${b}--\r\n`),
  ]
  return ctx.app.inject({
    method: 'POST', url: `/api/timeclock/hik/${token}`,
    headers: { 'content-type': `multipart/form-data; boundary=${b}` },
    payload: Buffer.concat(parts),
  })
}
const faceEvent = (employeeNo, dateTime, extra = {}) => ({
  ipAddress: '192.168.1.64', macAddress: 'aa:bb', dateTime, eventType: 'AccessControllerEvent', eventState: 'active',
  AccessControllerEvent: { deviceName: 'Door', majorEventType: 5, subEventType: 75, name: 'X', employeeNoString: String(employeeNo), currentVerifyMode: 'face', ...extra },
})

// ─── Pure parts ───────────────────────────────────────────────────────────

test('calc: arrival, lateness with grace, early leave, forgotten exit, absence', () => {
  const schedule = normalizeSchedule({ days: { 1: { start: '09:00', end: '18:00' }, 2: { start: '9:00', end: '18:00' } }, graceMin: 5 })
  const now = new Date('2026-12-10T12:00:00+05:00') // Thursday
  // Monday 2026-12-07: 09:04 (within grace) … 17:30
  const mon = summarizeDay({ date: '2026-12-07', punches: [fromLocal('2026-12-07', '17:30'), fromLocal('2026-12-07', '09:04')], schedule, now })
  assert.deepEqual([mon.in, mon.out, mon.lateMin, mon.earlyMin, mon.workedMin, mon.status], ['09:04', '17:30', 0, 30, 506, 'present'])
  // Tuesday 2026-12-08: 09:12 → 12 minutes late, counted in full; one pass only
  const tue = summarizeDay({ date: '2026-12-08', punches: [fromLocal('2026-12-08', '09:12')], schedule, now })
  assert.deepEqual([tue.lateMin, tue.noExit, tue.workedMin, tue.out], [12, true, 0, null])
  // Monday 2026-12-14 in the future; Wednesday (no schedule) is off
  assert.equal(summarizeDay({ date: '2026-12-14', schedule, now }).status, 'future')
  assert.equal(summarizeDay({ date: '2026-12-09', schedule, now }).status, 'off')
  // Monday 2026-11-30 with nothing: absent; with vacation: paid leave
  assert.equal(summarizeDay({ date: '2026-11-30', schedule, now }).status, 'absent')
  assert.equal(summarizeDay({ date: '2026-11-30', schedule, mark: 'vacation', now }).status, 'leave')
})

test('calc: monthly pay is prorated over scheduled days, fines come off', () => {
  const schedule = normalizeSchedule({ days: { 1: { start: '09:00', end: '18:00' } } })
  const now = new Date('2026-12-31T23:00:00+05:00')
  const dates = monthDays('2026-12')
  assert.equal(dates.length, 31)
  // Mondays of Dec 2026: 7, 14, 21, 28. Present on 7 (10 min late) and 14, vacation on 21, absent 28
  const punches = { '2026-12-07': ['09:10', '18:00'], '2026-12-14': ['09:00', '18:00'] }
  const days = dates.map(date => summarizeDay({
    date, schedule, now, mark: date === '2026-12-21' ? 'vacation' : undefined,
    punches: (punches[date] || []).map(t => fromLocal(date, t)),
  }))
  const { totals, pay } = summarizeMonth({ days, pay: { type: 'monthly', rate: 4_000_000, penalty: { type: 'per_minute', amount: 1000 } } })
  assert.equal(totals.plannedDays, 4)
  assert.equal(totals.absentDays, 1)
  assert.equal(totals.lateMin, 10)
  assert.deepEqual(pay, { type: 'monthly', rate: 4_000_000, base: 3_000_000, penalty: 10_000, total: 2_990_000 })
  const hourly = summarizeMonth({ days, pay: { type: 'hourly', rate: 30_000, penalty: { type: 'per_case', amount: 50_000 } } }).pay
  assert.deepEqual([hourly.base, hourly.penalty], [Math.round(30_000 * (530 + 540) / 60), 50_000])
})

test('hikvision: multipart, plain JSON and XML pushes all read the same', () => {
  const ev = faceEvent(7, '2026-12-03T19:07:21+05:00')
  const multipart = `--b\r\nContent-Disposition: form-data; name="event_log"\r\n\r\n${JSON.stringify(ev)}\r\n--b--\r\n`
  for (const [type, body] of [
    ['multipart/form-data; boundary=b', Buffer.from(multipart)],
    ['application/json', Buffer.from(JSON.stringify(ev))],
    ['application/xml', Buffer.from(`<EventNotificationAlert><dateTime>2026-12-03T19:07:21+05:00</dateTime><eventType>AccessControllerEvent</eventType><AccessControllerEvent><majorEventType>5</majorEventType><subEventType>75</subEventType><employeeNoString>7</employeeNoString></AccessControllerEvent></EventNotificationAlert>`)],
  ]) {
    const e = readHikEvent(extractEventDoc(type, body))
    assert.equal(e.kind, 'access', type)
    assert.equal(e.employeeNo, '7')
    assert.equal(e.at.toISOString(), '2026-12-03T14:07:21.000Z')
  }
  assert.equal(readHikEvent({ eventType: 'heartBeat' }).kind, 'heartbeat')
  // a stranger (face not recognised) is not an arrival
  assert.equal(readHikEvent(faceEvent('', '2026-12-03T19:07:21+05:00', { subEventType: 76 })).kind, 'other')
  // no time zone from the terminal → Tashkent
  assert.equal(readHikEvent(faceEvent(7, '2026-12-03T19:07:21')).at.toISOString(), '2026-12-03T14:07:21.000Z')
})

test('hikvision: the server only calls public addresses', async () => {
  assert.equal(normalizeAddress('85.10.20.30:8080'), 'http://85.10.20.30:8080')
  assert.equal(normalizeAddress('https://office.example.uz'), 'https://office.example.uz')
  assert.equal(normalizeAddress('http://user:pw@1.2.3.4'), null)
  for (const bad of ['http://127.0.0.1', 'http://192.168.1.64', 'http://10.0.0.5:80', 'http://db:5432', 'http://[::1]:80']) {
    await assert.rejects(assertPublicAddress(bad), bad)
  }
  await assertPublicAddress('http://85.10.20.30:8080')
})

// ─── API ──────────────────────────────────────────────────────────────────

let device
test('terminals: only owner/admin/HR manage them; the push URL carries a secret token', async () => {
  assert.equal((await ctx.as('sales').get('/api/timeclock/devices')).statusCode, 403)
  assert.equal((await ctx.as('teacher').post('/api/timeclock/devices', { name: 'x' })).statusCode, 403)
  const res = await owner().post('/api/timeclock/devices', { name: 'Вход Чиланзар', branch: 'tashkent', address: fakeAddress, username: 'admin', password: 'term-pass' })
  assert.equal(res.statusCode, 201)
  device = res.json()
  assert.equal(device.hasPassword, true)
  assert.equal(device.password, undefined)
  assert.match(device.push.path, /^\/api\/timeclock\/hik\/[\w-]{20,}$/)
  // another school doesn't see it
  assert.deepEqual((await ctx.as('otherOwner').get('/api/timeclock/devices')).json().devices, [])

  const check = await owner().post(`/api/timeclock/devices/${device.id}/check`)
  assert.equal(check.statusCode, 200, check.body)
  assert.equal(check.json().info.model, 'DS-K1T343EWX')
  assert.equal(check.json().device.serial, 'AK2114931')

  // wrong password: a clear message, stored on the card
  await owner().patch(`/api/timeclock/devices/${device.id}`, { password: 'wrong' })
  const bad = await owner().post(`/api/timeclock/devices/${device.id}/check`)
  assert.equal(bad.statusCode, 422)
  assert.match(bad.json().error, /логин или пароль/)
  await owner().patch(`/api/timeclock/devices/${device.id}`, { password: 'term-pass' })
})

let salesNo, teacherNo
test('people: numbers are handed out, the photo goes to the terminal with the person', async () => {
  const put = await owner().put(`/api/timeclock/staff/${USERS.sales.id}`, {
    schedule: { days: { 1: { start: '09:00', end: '18:00' }, 2: { start: '09:00', end: '18:00' }, 3: { start: '09:00', end: '18:00' }, 4: { start: '09:00', end: '18:00' }, 5: { start: '09:00', end: '18:00' } }, graceMin: 5 },
    pay: { type: 'monthly', rate: 5_000_000, penalty: { type: 'per_minute', amount: 2000 } },
  })
  assert.equal(put.statusCode, 200, put.body)
  salesNo = put.json().timeclock.employeeNo
  assert.equal(salesNo, 1)
  assert.equal((await owner().put(`/api/timeclock/staff/${USERS.sales.id}`, { schedule: { days: { 1: { start: '18:00', end: '09:00' } } } })).statusCode, 400)

  const photo = await owner().post(`/api/timeclock/staff/${USERS.sales.id}/photo`, { image: `data:image/jpeg;base64,${JPEG.toString('base64')}` })
  assert.equal(photo.statusCode, 200, photo.body)
  assert.deepEqual(photo.json().results.map(r => [r.ok, r.face, r.error]), [[true, true, null]])
  assert.equal(fake.users.get('1'), USERS.sales.name)
  assert.equal(fake.faces.get('1'), true)
  assert.equal((await owner().post(`/api/timeclock/staff/${USERS.sales.id}/photo`, { image: 'aGVsbG8=' })).statusCode, 400)

  // a second sync updates the same person instead of failing
  const again = await owner().post(`/api/timeclock/staff/${USERS.sales.id}/sync`)
  assert.equal(again.json().results[0].ok, true)
  assert.ok(fake.requests.includes('PUT /ISAPI/AccessControl/UserInfo/Modify'))

  teacherNo = (await owner().put(`/api/timeclock/staff/${USERS.teacher.id}`, { schedule: { days: {} } })).json().timeclock.employeeNo
  assert.equal(teacherNo, 2)

  // the list: pay visible to the owner, not to a branch admin; others are refused
  const staff = (await owner().get('/api/timeclock/staff')).json().staff
  const s = staff.find(x => x.employeeId === USERS.sales.id)
  assert.equal(s.timeclock.pay.rate, 5_000_000)
  assert.equal(s.timeclock.hasPhoto, true)
  assert.equal(s.timeclock.enrolled[device.id].face, true)
  assert.ok(!staff.some(x => x.role === 'student'))
  assert.equal((await ctx.as('sales').get('/api/timeclock/staff')).statusCode, 403)
})

test('pushes from the terminal become arrivals and departures; repeats are ignored', async () => {
  const token = device.push.path.split('/').pop()
  assert.equal((await pushMultipart('nope', faceEvent(salesNo, '2026-12-07T09:12:00+05:00'))).statusCode, 404)
  for (const t of ['2026-12-07T09:12:00+05:00', '2026-12-07T09:12:00+05:00', '2026-12-07T18:05:00+05:00', '2026-12-08T08:55:00+05:00']) {
    const r = await pushMultipart(token, faceEvent(salesNo, t))
    assert.equal(r.statusCode, 200)
    assert.equal(r.body, 'OK')
  }
  // heartbeat, garbage, a stranger: 200 and nothing stored
  assert.equal((await pushMultipart(token, { eventType: 'heartBeat' }, { withImage: false })).statusCode, 200)
  assert.equal((await ctx.app.inject({ method: 'POST', url: `/api/timeclock/hik/${token}`, payload: 'garbage{', headers: { 'content-type': 'application/json' } })).statusCode, 200)
  assert.equal((await ctx.app.inject({ method: 'POST', url: `/api/timeclock/hik/${token}`, payload: Buffer.from('x') })).statusCode, 200)
  // number 99 isn't anyone in the system yet — kept for the admin to see
  await pushMultipart(token, faceEvent(99, '2026-12-07T10:00:00+05:00'))

  const events = (await owner().get('/api/timeclock/events?from=2026-12-07&to=2026-12-08')).json().events
  assert.equal(events.filter(e => e.employeeId === USERS.sales.id).length, 3)
  assert.equal(events.find(e => e.employeeNo === '99').employeeId, null)
  assert.equal(events.find(e => e.time === '09:12').device, 'Вход Чиланзар')

  const devices = (await owner().get('/api/timeclock/devices')).json().devices
  assert.ok(devices[0].lastSeenAt)
  assert.equal(new Date(devices[0].lastEventAt).toISOString(), '2026-12-08T03:55:00.000Z')
})

test('the report: lateness, fines and pay; only the owner and admins see it', async () => {
  const rep = (await owner().get('/api/timeclock/report?month=2026-12')).json()
  const s = rep.people.find(p => p.employeeId === USERS.sales.id)
  const d7 = s.days.find(d => d.date === '2026-12-07')
  assert.deepEqual([d7.in, d7.out, d7.lateMin, d7.workedMin], ['09:12', '18:05', 12, 533])
  assert.equal(s.days.find(d => d.date === '2026-12-08').lateMin, 0)
  assert.equal(s.totals.lateMin, 12)
  assert.equal(s.totals.plannedDays, 23) // weekdays of December 2026
  assert.equal(s.pay.penalty, 24_000)
  assert.equal(s.pay.base, Math.round(5_000_000 * 2 / 23))
  // the teacher has no schedule: present on no day, never absent
  assert.equal(rep.people.find(p => p.employeeId === USERS.teacher.id).totals.absentDays, 0)

  // the section is the owner's and admins' only: nobody else sees anything, their own time included
  for (const who of ['sales', 'teacher']) {
    for (const url of ['/api/timeclock/report?month=2026-12', '/api/timeclock/today', '/api/timeclock/events?from=2026-12-01&to=2026-12-31']) {
      assert.equal((await ctx.as(who).get(url)).statusCode, 403, `${who} ${url}`)
    }
  }
  assert.equal((await ctx.as('student').get('/api/timeclock/report')).statusCode, 403)
  assert.deepEqual((await ctx.as('otherOwner').get('/api/timeclock/report?month=2026-12')).json().people, [])
})

test('corrections: a forgotten exit added by hand, a vacation day, a wrong mark removed', async () => {
  const add = await owner().post('/api/timeclock/events', { employeeId: USERS.sales.id, date: '2026-12-08', time: '18:00', note: 'Забыл отметиться' })
  assert.equal(add.statusCode, 201)
  assert.equal((await ctx.as('sales').post('/api/timeclock/events', { employeeId: USERS.sales.id, date: '2026-12-08', time: '19:00' })).statusCode, 403)
  await owner().put('/api/timeclock/marks', { employeeId: USERS.sales.id, date: ['2026-12-09', '2026-12-10'], kind: 'sick' })
  assert.equal((await owner().put('/api/timeclock/marks', { employeeId: USERS.sales.id, date: '2026-12-11', kind: 'party' })).statusCode, 400)

  let s = (await owner().get('/api/timeclock/report?month=2026-12')).json().people.find(p => p.employeeId === USERS.sales.id)
  const d8 = s.days.find(d => d.date === '2026-12-08')
  assert.deepEqual([d8.out, d8.workedMin], ['18:00', 545])
  assert.equal(s.days.find(d => d.date === '2026-12-09').status, 'leave')
  assert.equal(s.totals.paidLeaveDays, 2)
  assert.equal(s.pay.base, Math.round(5_000_000 * 4 / 23))

  await owner().delete(`/api/timeclock/events/${add.json().id}`)
  await owner().put('/api/timeclock/marks', { employeeId: USERS.sales.id, date: '2026-12-10', kind: null })
  s = (await owner().get('/api/timeclock/report?month=2026-12')).json().people.find(p => p.employeeId === USERS.sales.id)
  assert.equal(s.days.find(d => d.date === '2026-12-08').out, null)
  assert.equal(s.totals.paidLeaveDays, 1)
})

test('the terminal log fills gaps the push missed, without doubles', async () => {
  fake.events = [
    { major: 5, minor: 75, time: '2026-12-07T09:12:00+05:00', employeeNoString: String(salesNo), name: 'X', currentVerifyMode: 'face' }, // already pushed
    { major: 5, minor: 75, time: '2026-12-15T09:30:00+05:00', employeeNoString: String(salesNo), currentVerifyMode: 'face' },
    { major: 5, minor: 75, time: '2026-12-15T18:10:00+05:00', employeeNoString: String(salesNo) },
    { major: 5, minor: 76, time: '2026-12-15T12:00:00+05:00', employeeNoString: '' }, // stranger
    { major: 5, minor: 1, time: '2026-12-15T08:50:00+05:00', employeeNoString: String(teacherNo), currentVerifyMode: 'card' },
  ]
  const r = await owner().post(`/api/timeclock/devices/${device.id}/pull`, { from: '2026-12-01', to: '2026-12-31' })
  assert.equal(r.statusCode, 200, r.body)
  assert.deepEqual(r.json(), { found: 4, added: 3 })
  const again = (await owner().post(`/api/timeclock/devices/${device.id}/pull`, { from: '2026-12-01', to: '2026-12-31' })).json()
  assert.equal(again.added, 0)
  const today = (await owner().get('/api/timeclock/today?date=2026-12-15')).json()
  const t = today.people.find(p => p.employeeId === USERS.teacher.id)
  assert.equal(t.day.in, '08:50')
  assert.equal(today.people.find(p => p.employeeId === USERS.sales.id).day.lateMin, 30)
})

test('a number seen before the person was linked is attached to them later', async () => {
  const token = device.push.path.split('/').pop()
  // the owner gets number 3 now; the terminal had already seen «3»
  await pushMultipart(token, faceEvent(3, '2026-12-16T09:00:00+05:00'))
  assert.equal((await owner().put(`/api/timeclock/staff/${USERS.owner.id}`, {})).json().timeclock.employeeNo, 3)
  const ev = (await owner().get(`/api/timeclock/events?from=2026-12-16&to=2026-12-16&employeeId=${USERS.owner.id}`)).json().events
  assert.equal(ev.length, 1)
})

test('people already on the terminal keep their number: set it, and their passes follow', async () => {
  const token = device.push.path.split('/').pop()
  // «21 SHahlo» was added on the terminal by hand, long before the app
  const shahlo = faceEvent(21, '2026-12-17T08:58:00+05:00')
  shahlo.AccessControllerEvent.name = 'SHahlo'
  await pushMultipart(token, shahlo)
  const seen = (await owner().get('/api/timeclock/unlinked')).json().numbers.find(n => n.employeeNo === '21')
  assert.equal(seen.name, 'SHahlo')
  assert.equal(seen.passes, 1)
  assert.equal((await ctx.as('sales').get('/api/timeclock/unlinked')).statusCode, 403)

  const put = await owner().put(`/api/timeclock/staff/${USERS.sales.id}`, { employeeNo: 21 })
  assert.equal(put.statusCode, 200, put.body)
  assert.equal(put.json().timeclock.employeeNo, 21)
  const day = () => owner().get(`/api/timeclock/events?from=2026-12-17&to=2026-12-17&employeeId=${USERS.sales.id}`)
  assert.equal((await day()).json().events.length, 1)
  assert.ok(!(await owner().get('/api/timeclock/unlinked')).json().numbers.some(n => n.employeeNo === '21'))
  // later passes under 21 go to them too
  await pushMultipart(token, faceEvent(21, '2026-12-17T18:01:00+05:00'))
  assert.equal((await day()).json().events.length, 2)

  // a number someone else has is refused, with their name; nonsense too
  const taken = await owner().put(`/api/timeclock/staff/${USERS.owner.id}`, { employeeNo: 21 })
  assert.equal(taken.statusCode, 409)
  assert.match(taken.json().error, new RegExp(USERS.sales.name))
  assert.equal((await owner().put(`/api/timeclock/staff/${USERS.owner.id}`, { employeeNo: 'abc' })).statusCode, 400)
})

test('removing from the terminals: the person is deleted there and no longer tracked', async () => {
  const r = await owner().post(`/api/timeclock/staff/${USERS.teacher.id}/unsync`, { forgetPhoto: true })
  assert.equal(r.statusCode, 200)
  assert.deepEqual(fake.deleted, [String(teacherNo)])
  const staff = (await owner().get('/api/timeclock/staff')).json().staff.find(x => x.employeeId === USERS.teacher.id)
  assert.equal(staff.timeclock.tracked, false)
  // a fired person can't be re-added; deleting a terminal works and is scoped
  assert.equal((await ctx.as('otherOwner').delete(`/api/timeclock/devices/${device.id}`)).statusCode, 404)
  assert.equal((await owner().delete('/api/timeclock/devices/not-a-uuid')).statusCode, 404)
  assert.equal((await owner().delete(`/api/timeclock/devices/${device.id}`)).statusCode, 200)
})
