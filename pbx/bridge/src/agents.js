// Employees as Asterisk knows them: a phone in the browser with a password of
// one shift, and a place in the queues of their branches while on the line.

import { createHmac, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { readJson, series, writeFileSafe, writeJson } from './files.js'
import { sameText } from './http.js'

const SHIFT_MS = 12 * 3600_000
const clean = (s) => String(s || '').replace(/[^\p{L}\p{N} .-]/gu, '').slice(0, 60)
export const queueName = (q) => /^[a-z0-9_]{1,40}$/.test(q)
export const extOf = (channel) => /^PJSIP\/e(\d{3})-/.exec(channel || '')?.[1] || null

export function createAgents({ cfg, ami, log }) {
  const file = join(cfg.dirs.data, 'sessions.json')
  const inTurn = series()
  let settings = null, sessions = {}, written = {}
  const states = new Map() // ext → NOT_INUSE | INUSE | RINGING | UNAVAILABLE …

  const person = (ext) => settings?.people.find(p => p.ext === ext) || null
  const agentsConf = () => settings.people.filter(p => /^[2-4]\d\d$/.test(p.ext) && sessions[p.ext]?.until > Date.now()).map(p => `
[e${p.ext}](agent)
aors = e${p.ext}
auth = e${p.ext}
callerid = "${clean(p.name)}" <${p.ext}>
[e${p.ext}](agent-auth)
username = e${p.ext}
password = ${sessions[p.ext].password}
[e${p.ext}](agent-aor)
`).join('')
  const queuesConf = () => Object.keys(settings.queues).filter(queueName).sort().map(q => `[${q}](base)\n`).join('')

  async function writeConf(name, text, reload) {
    if (written[name] === text) return
    await writeFileSafe(join(cfg.dirs.conf, name), text, 0o640)
    if (ami.connected) { await ami.action(reload); written[name] = text } // else again when Asterisk is back
  }

  /** Members of the queues are made to be exactly who is on the line. */
  async function members() {
    if (!ami.connected) return
    const want = new Map()
    for (const p of settings.people) if (p.online) for (const q of new Set([...p.queues.filter(queueName), 'all'])) want.set(`${q} PJSIP/e${p.ext}`, { q, p })
    for (const m of await ami.list({ Action: 'QueueStatus' }, 'QueueMember')) {
      const key = `${m.Queue} ${m.Location}`
      if (want.has(key)) want.delete(key)
      else await ami.action({ Action: 'QueueRemove', Queue: m.Queue, Interface: m.Location }).catch(err => log.error(`очередь: ${err.message}`))
    }
    for (const { q, p } of want.values()) {
      await ami.action({ Action: 'QueueAdd', Queue: q, Interface: `PJSIP/e${p.ext}`, StateInterface: `PJSIP/e${p.ext}`, MemberName: clean(p.name) })
        .catch(err => log.error(`очередь: ${err.message}`))
    }
  }

  const apply = async () => {
    if (!settings) return
    await writeConf('queues.conf', queuesConf(), { Action: 'QueueReload', Members: 'no', Rules: 'no', Parameters: 'yes' })
    await writeConf('agents.conf', agentsConf(), { Action: 'Reload', Module: 'res_pjsip.so' })
    await members()
  }

  ami.on('ready', () => {
    written = {}
    states.clear()
    ami.list({ Action: 'DeviceStateList' }, 'DeviceStateChange').then(all => all.forEach(state), () => {})
    inTurn(apply).catch(err => log.error(`телефоны: ${err.message}`))
  })
  const state = (e) => { const ext = /^PJSIP\/e(\d{3})$/.exec(e.Device)?.[1]; if (ext) states.set(ext, e.State) }
  ami.on('DeviceStateChange', state)

  // ─── The door for browsers (Caddy asks before it lets anyone to Asterisk) ─
  const doorKey = createHmac('sha256', cfg.secret).update('door').digest()
  const pass = (ext, until) => `${ext}.${until}.${createHmac('sha256', doorKey).update(`${ext}.${until}`).digest('base64url')}`

  const agents = {
    person, states,
    byId: (id) => settings?.people.find(p => p.id === id) || null,
    reachable: (ext) => ['NOT_INUSE', 'INUSE', 'BUSY', 'RINGING', 'RINGINUSE', 'ONHOLD'].includes(states.get(ext)),
    free: (ext) => states.get(ext) === 'NOT_INUSE',
    set: (next) => inTurn(async () => { settings = next; await apply() }),
    async start() { sessions = await readJson(file, {}) },
    opens(token) {
      const [ext, until] = String(token || '').split('.')
      return Number(until) > Date.now() && !!person(ext) && sameText(token, pass(ext, until))
    },
    /** A new password for the browser; the phone opened before with the old one stops. */
    session: (ext) => inTurn(async () => {
      if (!person(ext)) return null
      if (!ami.connected) throw new Error('Asterisk не отвечает')
      const now = Date.now(), until = now + SHIFT_MS
      for (const [k, s] of Object.entries(sessions)) if (s.until < now) delete sessions[k]
      sessions[ext] = { password: randomBytes(24).toString('hex'), until }
      await writeJson(file, sessions)
      await writeConf('agents.conf', agentsConf(), { Action: 'Reload', Module: 'res_pjsip.so' })
      const user = `${Math.floor(until / 1000)}:${ext}`
      return {
        ws: `${cfg.wsUrl}?pass=${pass(ext, until)}`, user: `e${ext}`, password: sessions[ext].password, domain: cfg.domain, until, now,
        ice: [{
          urls: ['udp', 'tcp'].map(t => `turn:${cfg.domain}:${cfg.turnPort}?transport=${t}`),
          username: user, credential: createHmac('sha1', cfg.turnSecret).update(user).digest('base64'),
        }],
      }
    }),
  }
  return agents
}
