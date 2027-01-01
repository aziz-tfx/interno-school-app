// Follows every call from the first ring to the end by Asterisk's events and
// tells the CRM: ringing → talking → over (the shape of a call —
// server/src/crm/calls.js). All channels of one call carry the Linkedid of its
// first one; the client's line decides when it is over, so a call handed
// to a colleague stays one call.
//
// What is going on is kept on disk: a bridge that restarts in the middle
// finishes the calls that ended without it.

import { join } from 'node:path'
import { series, readJson, writeJson } from './files.js'
import { extOf } from './agents.js'

const isTrunk = (channel) => /^PJSIP\/trunk-/.test(channel || '')

export function createCalls({ cfg, ami, log, tell, limits, recordings, personOf }) {
  const file = join(cfg.dirs.data, 'calls.json')
  const inTurn = series()
  const calls = new Map() // Linkedid → call
  const save = () => inTurn(() => writeJson(file, [...calls])).catch(err => log.error(`звонки не записаны: ${err.message}`))

  const shape = (c, status) => ({
    type: 'call', id: c.id, direction: c.dir, status, phone: c.phone, ext: c.ext || null, employeeId: c.employeeId || null, number: c.number || null, lang: c.lang || null,
    startedAt: new Date(c.startedAt).toISOString(), answeredAt: c.answeredAt ? new Date(c.answeredAt).toISOString() : null,
  })

  async function finish(key) {
    const c = calls.get(key)
    if (!c || c.over) return
    c.over = true
    for (const id of Object.keys(c.paid)) limits.end(id)
    limits.release(c.id)
    let end = c.clientGoneAt || Date.now()
    await new Promise(r => setTimeout(r, 400)) // Asterisk closes the file of the recording
    // it writes only while people are connected: sound means they talked, even if the bridge was away and didn't see it
    const wave = c.answeredAt ? null : await recordings.wave(c.id)
    if (wave) {
      end = Math.min(end, wave.at)
      c.answeredAt = end - wave.sec * 1000
      if (c.dir === 'out' && !c.free && !c.spent) limits.spend(Math.ceil(wave.sec / 60))
    }
    const talkSec = c.answeredAt ? Math.max(0, Math.round((end - c.answeredAt) / 1000)) : 0
    const voice = !c.answeredAt && await recordings.hasVoice(`${c.id}-vm`)
    const recorded = voice || (!!c.answeredAt && await recordings.hasVoice(c.id))
    await tell({
      ...shape(c, c.answeredAt ? 'answered' : 'unanswered'), endedAt: new Date(end).toISOString(), talkSec, voicemail: voice,
      waitSec: Math.max(0, Math.round(((c.answeredAt || end) - c.startedAt) / 1000)), recordingKey: recorded ? c.id : null,
    })
    calls.delete(key)
    save()
    recordings.finish(c.id, { voice, keep: recorded })
  }

  ami.on('Newchannel', (e) => { const c = calls.get(e.Linkedid); if (c) { c.channels[e.Uniqueid] = e.Channel; save() } })

  const entered = (e, since = Date.now()) => {
    const c = calls.get(e.Linkedid)
    if (!c || c.over) return
    c.channels[e.Uniqueid] = e.Channel
    const ext = extOf(e.Channel)
    const outside = isTrunk(e.Channel) && !(c.dir === 'in' && e.Uniqueid === key(e))
    if (outside) {
      if (c.dir === 'out') c.client = e.Uniqueid
      if (!c.free && !c.paid[e.Uniqueid]) { c.paid[e.Uniqueid] = since; c.spent = true; limits.begin(e.Uniqueid, e.Channel, since) }
    }
    const who = ext ? { ext, employeeId: personOf(ext)?.id || null } : outside && c.dir === 'in' ? { ext: null, employeeId: c.duty || null } : null
    if (who) {
      const same = c.answeredAt && c.employeeId === who.employeeId && c.ext === who.ext
      c.answeredAt ??= since
      Object.assign(c, who)
      if (ext) c.agentChannel = e.Channel
      if (!same) tell(shape(c, 'talking'))
    }
    save()
  }
  const key = (e) => e.Linkedid
  ami.on('BridgeEnter', (e) => entered(e))

  ami.on('Hangup', (e) => {
    for (const [k, c] of calls) {
      if (!(e.Uniqueid in c.channels)) continue
      delete c.channels[e.Uniqueid]
      if (c.paid[e.Uniqueid]) { limits.end(e.Uniqueid); delete c.paid[e.Uniqueid] }
      if (e.Uniqueid === c.client) c.clientGoneAt = Date.now()
      if (!Object.keys(c.channels).length || c.clientGoneAt) finish(k).catch(err => log.error(`звонок не закрыт: ${err.stack}`))
      else save()
    }
  })

  // After a break in the connection: what ended meanwhile
  ami.on('ready', async () => {
    try {
      // as of now: what begins while the list is on its way is not in it, but is seen anyway
      const known = [...calls].map(([k, c]) => [k, c, Object.keys(c.channels)])
      const channels = await ami.list({ Action: 'CoreShowChannels' }, 'CoreShowChannel')
      const alive = new Set(channels.map(x => x.Uniqueid))
      await Promise.all(known.map(async ([k, c, ids]) => {
        for (const id of ids) if (!alive.has(id)) { delete c.channels[id]; if (c.paid[id]) { limits.end(id); delete c.paid[id] } }
        const here = channels.filter(x => x.Linkedid === k)
        for (const x of here) c.channels[x.Uniqueid] = x.Channel
        if (!here.length || (c.client && !alive.has(c.client))) return finish(k)
        // picked up while the bridge was away: since when, tells the recording
        const wave = await recordings.wave(c.id)
        for (const x of here) if (x.BridgeId) entered(x, wave ? Date.now() - wave.sec * 1000 : undefined)
      }))
    } catch (err) { log.error(`сверка звонков: ${err.message}`) }
  })

  return {
    async start() {
      for (const [k, c] of await readJson(file, [])) {
        delete c.over
        calls.set(k, c)
        if (c.dir === 'out' && !c.free) limits.hold(c.id, c.ext)
        for (const [id, since] of Object.entries(c.paid)) limits.begin(id, c.channels[id], since)
      }
    },
    /** dir: 'in' — the channel is the client's; 'out' — the employee's. */
    begin({ id, dir, uniqueid, channel, phone, number, ext = null, employeeId = null, free = false }) {
      const c = { id, dir, phone, number, ext, employeeId, free, startedAt: Date.now(), answeredAt: null, client: dir === 'in' ? uniqueid : null, channels: { [uniqueid]: channel }, paid: {} }
      if (dir === 'out') { c.agentChannel = channel; if (!free) limits.hold(id, ext) }
      calls.set(uniqueid, c)
      save()
      tell(shape(c, 'ringing'))
      return c
    },
    of: (uniqueid) => calls.get(uniqueid) || null,
    byId: (id) => [...calls.values()].find(c => c.id === id) || null,
    note(uniqueid, patch) { const c = calls.get(uniqueid); if (c) { Object.assign(c, patch); save() } },
    count: () => calls.size,
  }
}
