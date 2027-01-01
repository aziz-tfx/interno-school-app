// Puts the parts together; tests start it the same way.

import { createAmi } from './ami.js'
import { createAgi } from './agi.js'
import { createAgents } from './agents.js'
import { createCalls } from './calls.js'
import { createCrm } from './crm.js'
import { createHttp } from './http.js'
import { createLimits } from './limits.js'
import { createPlan } from './plan.js'
import { createRecordings } from './recordings.js'
import { createSounds } from './sounds.js'

const KEEP_DAYS = 183
const CHECK_MS = 60_000
const DISK_FULL = 90 // per cent

export async function startBridge({ cfg, log }) {
  const ami = createAmi({ ...cfg.ami, log })
  const agents = createAgents({ cfg, ami, log })
  const crm = createCrm({
    cfg, log,
    onSettings: async (s) => { limits.set(s); await agents.set(s).catch(err => log.error(`телефоны: ${err.message}`)) },
  })
  const tell = crm.tell
  const limits = createLimits({ cfg, log, onLimit: (e) => problem('limit', `limit:${e.day}`, e), hangup: (channel) => ami.action({ Action: 'Hangup', Channel: channel, Cause: 21 }).catch(() => {}) })
  const sounds = createSounds({ cfg })
  const recordings = createRecordings({ cfg, log, tell, keepDays: () => crm.settings.keepDays || KEEP_DAYS })
  const calls = createCalls({ cfg, ami, log, tell, limits, recordings, personOf: agents.person })
  const plan = createPlan({ cfg, crm, agents, calls, limits, sounds })

  const reloadMusic = () => ami.action({ Action: 'Reload', Module: 'res_musiconhold.so' }).catch(() => {})
  ami.on('ready', reloadMusic) // its files may have appeared after Asterisk started

  // ─── What the owner should know about: once per occasion ─────────────
  const told = new Set()
  const problem = (kind, key, data = {}) => { if (told.has(key)) return; told.add(key); log.error(`владельцу: ${key}`); tell({ type: 'problem', kind, key, data }) }

  /** off — no operator in .env | ok | down */
  async function trunkState() {
    if (!cfg.trunk) return 'off'
    if (!ami.connected) return 'down'
    try {
      if (cfg.trunkRegisters) {
        const regs = await ami.list({ Action: 'PJSIPShowRegistrationsOutbound' }, 'OutboundRegistrationDetail')
        return regs.some(r => r.Status === 'Registered') ? 'ok' : 'down'
      }
      const contacts = await ami.list({ Action: 'PJSIPShowContacts' }, 'ContactList')
      return contacts.some(c => /^trunk/.test(c.ObjectName || c.Aor || c.AOR || '') && /^(Reachable|Avail|NonQual)/i.test(c.Status)) ? 'ok' : 'down'
    } catch { return 'down' }
  }
  let downSince = null
  const watch = async () => {
    const trunk = await trunkState()
    if (trunk !== 'down') downSince = null
    else if (!downSince) downSince = Date.now()
    else if (Date.now() - downSince > 3 * CHECK_MS) problem('trunk', `trunk:${downSince}`)
    const { usedPct } = await recordings.disk()
    if (usedPct >= DISK_FULL) problem('disk', `disk:${new Date().toISOString().slice(0, 10)}`, { usedPct })
  }

  const health = async () => ({
    asterisk: ami.connected, trunk: await trunkState(), trunkRegisters: cfg.trunkRegisters, calls: calls.count(), phones: [...agents.states.keys()].filter(agents.reachable).length,
    waitingEvents: crm.waiting, disk: await recordings.disk(), usage: limits.usage(), sounds: await sounds.list(), time: new Date().toISOString(),
  })

  await Promise.all([sounds.start(), recordings.start(), agents.start(), limits.start()])
  await calls.start()
  const collect = () => recordings.collect(id => !!calls.byId(id)).catch(err => log.error(`забытые записи: ${err.message}`))
  await collect()
  await crm.start()
  const agi = createAgi({ handlers: plan, log })
  const http = createHttp({ cfg, log, crm, agents, plan, calls, recordings, sounds, health, reloadMusic })
  await Promise.all([[agi, cfg.agiPort], [http, cfg.httpPort]].map(([s, port]) => new Promise((ok, fail) => { s.once('error', fail); s.listen(port, '127.0.0.1', ok) })))
  ami.start()
  const timer = setInterval(() => watch().catch(err => log.error(`проверка: ${err.message}`)), CHECK_MS)

  const hourly = setInterval(collect, 3600_000)

  return {
    ami, crm, agents, calls, limits, recordings, plan, ports: { http: http.address().port, agi: agi.address().port },
    async stop() { clearInterval(timer); clearInterval(hourly); crm.stop(); limits.stop(); recordings.stop(); ami.stop(); agi.close(); http.closeAllConnections(); http.close() },
  }
}
