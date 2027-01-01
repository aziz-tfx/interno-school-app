// The CRM may be away: calls go on, events wait on disk and come in order.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readdir, utimes, writeFile, mkdir } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { createAmi } from '../src/ami.js'
import { createCrm } from '../src/crm.js'
import { createRecordings } from '../src/recordings.js'
import { createHttp } from '../src/http.js'
import { createChecker, signed } from '../src/sign.js'
import { config, log, until } from './helpers.js'

function fakeCrm(cfg) {
  const f = { up: true, hang: false, events: [], config: { numbers: [{ number: '998711112233' }] }, bad: 0 }
  const check = createChecker()
  f.fetch = async (url, { method, headers, body = '', signal }) => {
    if (f.hang) return new Promise((_, no) => { const open = setInterval(() => {}, 1000); signal.addEventListener('abort', () => { clearInterval(open); no(signal.reason) }) })
    if (!f.up) throw new Error('ECONNREFUSED')
    const u = new URL(url)
    if (!check(cfg.secret, { method, path: u.pathname, headers, body })) { f.bad++; return new Response('{}', { status: 403 }) }
    if (u.pathname.endsWith('/events')) f.events.push(...JSON.parse(body).events)
    return Response.json(u.pathname.endsWith('/config') ? f.config : u.pathname.endsWith('/route') ? { employeeId: 'e-1' } : {})
  }
  return f
}

test('events wait for the CRM, survive a restart and come in order', async () => {
  const cfg = await config(), f = fakeCrm(cfg)
  f.up = false
  const first = createCrm({ cfg, log, fetch: f.fetch, onSettings: async () => {} })
  await first.start()
  await Promise.all(Array.from({ length: 120 }, (_, n) => first.tell({ n })))
  first.stop()
  assert.equal((await readdir(cfg.dirs.outbox)).length, 120)
  f.up = true
  const next = createCrm({ cfg, log, fetch: f.fetch, onSettings: async () => {} })
  await next.start()
  await until(() => f.events.length === 120)
  assert.deepEqual(f.events.map(e => e.n), Array.from({ length: 120 }, (_, n) => n))
  await until(async () => !(await readdir(cfg.dirs.outbox)).length)
  next.stop()
  assert.equal(f.bad, 0)
})

test('without the CRM: the last settings, and no longer than a second for a call', async () => {
  const cfg = await config(), f = fakeCrm(cfg), seen = []
  const first = createCrm({ cfg, log, fetch: f.fetch, onSettings: async s => seen.push(s.numbers.length) })
  await first.start()
  await until(() => seen.at(-1) === 1)
  assert.deepEqual(await first.route({ phone: '998901234567' }), { employeeId: 'e-1' })
  first.stop()
  f.hang = true
  const next = createCrm({ cfg, log, fetch: f.fetch, onSettings: async () => {} })
  await next.start()
  assert.equal(next.settings.numbers.length, 1)
  const t = Date.now()
  assert.deepEqual(await next.route({ phone: '998901234567' }), {})
  assert.ok(Date.now() - t < 1300)
  next.stop()
})

test('old recordings go by themselves, pinned ones stay', async () => {
  const cfg = await config(), told = [], dir = join(cfg.dirs.recordings, '2026-01')
  await mkdir(dir)
  for (const id of ['old-call-1', 'old-call-2', 'new-call-1']) await writeFile(join(dir, `${id}.mp3`), 'x')
  for (const id of ['old-call-1', 'old-call-2']) await utimes(join(dir, `${id}.mp3`), new Date(Date.now() - 200 * 864e5), new Date(Date.now() - 200 * 864e5))
  const r = createRecordings({ cfg, log, tell: async e => told.push(e), keepDays: () => 180 })
  await r.start()
  assert.equal(await r.pin('old-call-2', true), true)
  assert.equal(await r.purge(), 1)
  r.stop()
  assert.deepEqual(told, [{ type: 'expired', ids: ['old-call-1'] }])
  assert.deepEqual(['old-call-1', 'old-call-2', 'new-call-1'].map(id => existsSync(join(dir, `${id}.mp3`))), [false, true, true])
  assert.equal(r.find('../../etc/passwd'), null)
})

test('the door: a good pass opens even after many bad ones from the same office; the api only by signature', async () => {
  const cfg = await config()
  const server = createHttp({ cfg, log, agents: { opens: p => p === 'good' }, health: async () => ({ asterisk: true }), calls: {}, crm: {}, plan: {}, recordings: {}, sounds: {} })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const base = `http://127.0.0.1:${server.address().port}`
  const door = async (pass) => (await fetch(`${base}/ws-auth`, { headers: { 'x-forwarded-for': '198.51.100.7', 'x-forwarded-uri': `/ws?pass=${pass}` } })).status
  const said = []
  for (let i = 0; i < 32; i++) said.push(await door('bad'))
  assert.deepEqual([said[0], said.at(-1), await door('good')], [403, 429, 204])
  const headers = signed(cfg.secret, 'GET', '/api/health')
  assert.equal((await fetch(`${base}/api/health`)).status, 403)
  assert.equal((await fetch(`${base}/api/health`, { headers })).status, 200)
  assert.equal((await fetch(`${base}/api/health`, { headers })).status, 403) // a copy of a request is useless
  // a stranger's body is not even read
  const big = await new Promise((resolve, no) => {
    const req = request(`${base}/api/sounds/hold`, { method: 'PUT', headers: { 'content-length': 20e6 } }, r => resolve([r.statusCode, r.headers.connection]))
    req.on('error', no); req.write('x')
  })
  assert.deepEqual(big, [403, 'close'])
  const real = signed(cfg.secret, 'POST', '/api/sync', '{}')
  assert.equal((await fetch(`${base}/api/sync`, { method: 'POST', body: '{"a":1}', headers: real })).status, 403) // another body under a good signature
  server.close(); server.closeAllConnections()
})

test('Asterisk is ready only when its modules are loaded', async () => {
  const sockets = []
  const server = createServer((s) => { sockets.push(s); s.write('Asterisk Call Manager/9\r\n'); s.once('data', d => s.write(`Response: Success\r\nActionID: ${/ActionID: (\S+)/.exec(d)[1]}\r\n\r\n`)) })
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const ami = createAmi({ port: server.address().port, secret: 's', log })
  let ready = 0
  ami.on('ready', () => ready++)
  ami.start()
  await until(() => sockets.length)
  await new Promise(r => setTimeout(r, 60))
  assert.deepEqual([ready, ami.connected], [0, false])
  sockets[0].write('Event: FullyBooted\r\nStatus: Fully Booted\r\n\r\n')
  await until(() => ready === 1 && ami.connected)
  ami.stop(); server.close()
})
