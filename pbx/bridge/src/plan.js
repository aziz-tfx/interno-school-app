// The questions of the dialplan (asterisk/conf/extensions.conf) and the answers.

import { randomInt, randomUUID } from 'node:crypto'
import { isOpen } from './time.js'
import { forTrunk, isEmergency, isUzbek, normal } from './phone.js'
import { CALL_MAX_SEC, CAUSE } from './limits.js'
import { extOf } from './agents.js'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/
const FRESH_MS = 5 * 60_000
const PASS_MS = 30_000
export const SPY = { listen: 'qES', whisper: 'qwES', join: 'qBES' } // S, E: ends with the conversation

export function createPlan({ cfg, crm, agents, calls, limits, sounds }) {
  const spies = new Map() // one-time pass → { ext, callId, mode, until }
  const S = () => crm.settings
  // The browser names its outgoing call so that it can write down the outcome. The id of
  // another call would hide this one and replace that one's recording: so it must
  // carry the time of now (UUID v7) and is taken once.
  const named = new Map() // id → when it may be forgotten
  function ownId(said) {
    const id = String(said || '').toLowerCase(), now = Date.now()
    for (const [k, until] of named) if (until < now) named.delete(k)
    if (!UUID.test(id) || named.has(id) || Math.abs(parseInt(id.slice(0, 8) + id.slice(9, 13), 16) - now) > FRESH_MS) return randomUUID()
    named.set(id, now + 3 * FRESH_MS)
    return id
  }
  /** The school's number that was called. */
  const numberOf = (...said) => { const all = said.map(normal); return S().numbers.find(n => all.includes(n.number)) || null }
  const own = (number) => S().numbers.find(n => n.number === number)?.number
  const shown = (number) => own(number) || own(S().defaultNumber) || S().numbers[0]?.number || ''
  const speech = (lang) => ({ GREETING: sounds.say('greeting'), CLOSED_SOUND: sounds.say('closed', lang), VOICEMAIL: sounds.say('voicemail', lang) })

  return {
    async in({ uniqueid, channel, callerid, args }) {
      const phone = normal(callerid)
      const number = numberOf(args[0], args[1])
      const c = calls.begin({ id: randomUUID(), dir: 'in', uniqueid, channel, phone: phone.length >= 7 ? phone : '', number: number?.number || null })
      const queue = number && S().queues[number.queue] ? number.queue : 'all'
      const closed = !isOpen(number?.hours || S().hours, S().holidays)
      const { employeeId } = closed || !c.phone ? {} : await crm.route({ direction: 'in', callId: c.id, phone: c.phone, number: number?.number || null })
      const known = employeeId && agents.byId(employeeId)
      calls.note(uniqueid, { queue })
      return {
        __CALLID: c.id, __CLIENT: c.phone, __QUEUE: queue, QUEUE_SEC: S().queueSec || 45, CLOSED: closed ? 1 : 0, __NO_RECORD: S().record === false ? 1 : 0,
        ...speech(), MENU: sounds.say('menu'),
        // busy or away — straight to the others
        FIRST: known?.online && agents.free(known.ext) ? `e${known.ext}` : '', FIRST_SEC: S().firstSec || 15,
      }
    },

    async language({ uniqueid, args }) {
      const lang = { 1: 'uz', 2: 'ru' }[args[0]]
      if (!lang) return {}
      calls.note(uniqueid, { lang })
      const { GREETING, ...rest } = speech(lang)
      return rest
    },

    async mobile({ uniqueid }) {
      const c = calls.of(uniqueid)
      const duty = S().duty[c?.queue] || S().duty.all
      const phone = normal(duty?.phone)
      if (!c || !cfg.trunk || !isUzbek(phone) || limits.refuse(null, phone)) return { MOBILE: '' }
      calls.note(uniqueid, { duty: duty.employeeId || null })
      return { MOBILE: forTrunk(phone, cfg.trunkFormat), MOBILE_SEC: S().mobileSec || 25, MAX_SEC: limits.maxSec(), SHOW_NUMBER: forTrunk(shown(c.number), cfg.trunkFormat) }
    },

    async out({ uniqueid, channel, args }) {
      const person = agents.person(extOf(channel))
      const to = normal(args[0])
      if (!person) return { ALLOW: 0, WHY: CAUSE.limit }
      if (!cfg.trunk) return { ALLOW: 0, WHY: CAUSE.trunk }
      const why = limits.refuse(person.ext, to)
      if (why) return { ALLOW: 0, WHY: CAUSE[why] }
      const asked = ownId(args[1])
      const free = isEmergency(to)
      // before the question to the CRM: the person may hang up meanwhile, and a second call must see this one
      calls.begin({ id: asked, dir: 'out', uniqueid, channel, phone: to, number: null, ext: person.ext, employeeId: person.id, free })
      const { number } = free ? {} : await crm.route({ direction: 'out', callId: asked, phone: to, employeeId: person.id })
      const from = shown(number)
      calls.note(uniqueid, { number: from })
      if (!free && limits.maxSec() < 60) return { ALLOW: 0, WHY: CAUSE.limit } // others have talked it out in that second
      return {
        ALLOW: 1, __CALLID: asked, __CLIENT: to, __NO_RECORD: S().record === false ? 1 : 0, MAX_SEC: free ? CALL_MAX_SEC : limits.maxSec(),
        DIAL_NUMBER: forTrunk(to, cfg.trunkFormat), SHOW_NUMBER: forTrunk(from, cfg.trunkFormat),
      }
    },

    async spy({ channel, args }) {
      const s = spies.get(args[0])
      spies.delete(args[0])
      const c = s && calls.byId(s.callId)
      if (!c?.agentChannel || !c.answeredAt || s.until < Date.now() || s.ext !== extOf(channel)) return { SPY: '' }
      return { SPY: c.agentChannel, SPY_MODE: SPY[s.mode] }
    },

    /** A head may listen: the number to dial once, within half a minute. */
    allowSpy({ callId, mode, ext }) {
      const c = calls.byId(callId)
      if (!c?.answeredAt || !c.agentChannel || !SPY[mode] || !agents.person(ext) || extOf(c.agentChannel) === ext) return null
      for (const [k, s] of spies) if (s.until < Date.now()) spies.delete(k)
      const pass = String(randomInt(1e11, 1e12))
      spies.set(pass, { ext, callId, mode, until: Date.now() + PASS_MS })
      return `spy-${pass}`
    },
  }
}
