// The bridge's own small API: the CRM asks with signed requests (sign.js),
// Caddy asks whether to let a browser through to Asterisk.

import { createServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { timingSafeEqual } from 'node:crypto'
import { createChecker, sha } from './sign.js'
import { SLOTS } from './sounds.js'

const MAX_BODY = 25 * 1024 * 1024
const MAX_BAD = 30 // wrong passes from one address in ten minutes

export function sameText(a, b) {
  const x = Buffer.from(String(a ?? '')), y = Buffer.from(String(b ?? ''))
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y)
}

async function read(req) {
  const parts = []
  let size = 0
  for await (const p of req) { size += p.length; if (size > MAX_BODY) throw Object.assign(new Error('Файл больше 25 МБ'), { status: 413 }); parts.push(p) }
  return Buffer.concat(parts)
}

export function createHttp({ cfg, log, crm, agents, plan, calls, recordings, sounds, health, reloadMusic }) {
  const check = createChecker()
  const bad = new Map() // address → times
  const strikes = (ip) => (bad.get(ip) || []).filter(t => Date.now() - t < 600_000)

  const routes = {
    'GET /api/health': health,
    'POST /api/sync': async () => { await crm.refresh(); return { ok: true } },
    'POST /api/session': async ({ ext }) => await agents.session(String(ext)) || { status: 404, error: 'Сотрудника нет в телефонии' },
    'GET /api/phones': async () => ({ phones: Object.fromEntries(agents.states), calls: calls.count() }),
    'POST /api/spy': async (b) => { const dial = plan.allowSpy(b); return dial ? { dial } : { status: 409, error: 'Разговор уже закончился' } },
    'POST /api/recordings/pin': async ({ id, pinned }) => (await recordings.pin(String(id), pinned === true) ? { ok: true } : { status: 404, error: 'Записи нет' }),
    'POST /api/recordings/erase': async ({ ids }) => { await recordings.erase((Array.isArray(ids) ? ids : []).map(String)); return { ok: true } },
  }

  async function answer(req, res) {
    const url = new URL(req.url, 'http://bridge')
    if (url.pathname === '/ws-auth') {
      const ip = String(req.headers['x-forwarded-for'] || '').split(',').at(-1).trim()
      const wrong = strikes(ip)
      const pass = new URL(req.headers['x-forwarded-uri'] || '/', 'http://x').searchParams.get('pass')
      // a good pass always opens: a whole office shares one address, and one forgotten tab must not lock it out
      if (agents.opens(pass)) return res.writeHead(204).end()
      if (bad.size > 5000) bad.clear()
      bad.set(ip, [...wrong, Date.now()].slice(-MAX_BAD))
      return res.writeHead(wrong.length >= MAX_BAD ? 429 : 403).end()
    }
    // strangers are turned away before their body takes any memory
    const no = () => { res.setHeader('connection', 'close'); return json(res, 403, { error: 'Подпись не подходит' }) }
    if (!check(cfg.secret, { method: req.method, path: req.url, headers: req.headers })) return no()
    const body = await read(req)
    if (sha(body) !== req.headers['x-pbx-hash']) return no()
    const sound = /^\/api\/sounds\/(\w+)$/.exec(url.pathname)?.[1]
    if (sound) {
      if (!SLOTS.includes(sound)) return json(res, 404, { error: 'Нет такого сообщения' })
      if (req.method === 'PUT') { try { await sounds.put(sound, body) } catch (err) { log.error(err.message); return json(res, 400, { error: 'Не получилось прочитать звук из файла' }) } }
      if (req.method === 'DELETE') await sounds.remove(sound)
      if (req.method === 'GET') return file(res, sounds.path(sound), 'audio/wav')
      if (sound === 'hold') await reloadMusic()
      return json(res, 200, await sounds.list())
    }
    const rec = /^\/api\/recordings\/([\w.-]+)$/.exec(url.pathname)?.[1]
    if (rec && req.method === 'GET') {
      const r = recordings.find(rec)
      if (!r) return json(res, recordings.pending(rec) ? 409 : 404, { error: recordings.pending(rec) ? 'Запись ещё готовится, попробуйте через минуту' : 'Записи нет' })
      return file(res, r.path, 'audio/mpeg')
    }
    const handler = routes[`${req.method} ${url.pathname}`]
    if (!handler) return json(res, 404, { error: 'Нет такого адреса' })
    const { status = 200, ...out } = await handler(body.length ? JSON.parse(body.toString('utf8')) : {})
    return json(res, status, out)
  }
  const json = (res, status, value) => { const text = JSON.stringify(value); res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }).end(text) }
  async function file(res, path, type) {
    const s = await stat(path).catch(() => null)
    if (!s) return json(res, 404, { error: 'Файла нет' })
    res.writeHead(200, { 'content-type': type, 'content-length': s.size })
    createReadStream(path).on('error', () => res.destroy()).pipe(res)
  }

  return createServer((req, res) => {
    answer(req, res).catch((err) => {
      if (!err.status) log.error(`${req.method} ${req.url.split('?')[0]}: ${err.message}`)
      if (!res.headersSent) json(res, err.status || 503, { error: err.status ? err.message : 'АТС не отвечает' })
    })
  })
}
