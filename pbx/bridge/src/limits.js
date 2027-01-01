// Money. A broken-into PBX is used to call abroad at the school's expense, so
// whatever the browser asks for, only these calls go out:
//
//   numbers    of Uzbekistan, emergency ones, and what the owner allowed
//   per day    no more minutes and no more sums than the owner set
//   at once    two calls of one person, ten a minute

import { join } from 'node:path'
import { readJson, series, writeJson } from './files.js'
import { isEmergency, isUzbek } from './phone.js'
import { today } from './time.js'

export const CALL_MAX_SEC = 3600
const AT_ONCE = 2
const PER_MINUTE = 10
const WATCH_MS = 10_000
// the reason as a hang-up cause: the browser sees it as the SIP answers 484, 403, 486, 503
export const CAUSE = { number: 28, limit: 21, busy: 17, trunk: 34 }

export function createLimits({ cfg, log, onLimit, hangup = () => {} }) {
  const file = join(cfg.dirs.data, 'usage.json')
  const inTurn = series()
  const legs = new Map() // channel id → { since, channel } — the operator counts these now
  const held = new Map() // call id → ext: outgoing calls from the first ring to the end
  const tries = new Map() // ext → times
  let used = { day: today(), minutes: 0 }
  let rules = { limits: {}, allow: [] }, timer = null

  const roll = () => { if (used.day !== today()) used = { day: today(), minutes: 0 } }
  const minutes = (since) => Math.ceil((Date.now() - since) / 60_000) // as operators round
  const total = () => { roll(); return used.minutes + [...legs.values()].reduce((n, l) => n + minutes(l.since), 0) }

  /** Minutes allowed today by both limits; Infinity — none is set. */
  function cap() {
    const { minutes: m, cost, price } = rules.limits
    return Math.min(m > 0 ? m : Infinity, cost > 0 && price > 0 ? Math.floor(cost / price) : Infinity)
  }
  const left = () => Math.max(0, cap() - total())

  /** Several calls at once could each get the whole rest: the ones over the limit are ended. */
  function watch() {
    if (total() <= cap()) return
    onLimit({ day: used.day, minutes: total() })
    for (const { channel } of legs.values()) hangup(channel)
  }

  return {
    async start() { used = { ...used, ...await readJson(file, {}) }; roll(); timer = setInterval(watch, WATCH_MS); timer.unref() },
    stop() { clearInterval(timer) },
    set(settings) { rules = { limits: settings.limits || {}, allow: settings.allow || [] } },
    /** null — may call; else the reason. */
    refuse(ext, number) {
      if (isEmergency(number)) return null
      if (!isUzbek(number) && !rules.allow.some(a => a && (a.endsWith('*') ? number.startsWith(a.slice(0, -1)) : number === a))) return 'number'
      if (ext) {
        const now = Date.now(), mine = (tries.get(ext) || []).filter(t => now - t < 60_000)
        tries.set(ext, [...mine, now])
        if (mine.length >= PER_MINUTE || [...held.values()].filter(e => e === ext).length >= AT_ONCE) return 'busy'
      }
      if (left() < 1) { onLimit({ day: used.day, minutes: total() }); return 'limit' }
      return null
    },
    hold(callId, ext) { held.set(callId, ext) },
    release(callId) { held.delete(callId) },
    /** How long a call that starts now may last. */
    maxSec: () => Math.min(CALL_MAX_SEC, left() * 60),
    begin(id, channel, since = Date.now()) { if (!legs.has(id)) legs.set(id, { channel, since }) },
    end(id) {
      const leg = legs.get(id)
      if (!leg) return
      legs.delete(id)
      this.spend(minutes(leg.since))
    },
    /** Minutes that are known only afterwards. */
    spend(n) {
      roll()
      used.minutes += n
      inTurn(() => writeJson(file, used)).catch(err => log.error(`расход не записан: ${err.message}`))
    },
    usage: () => ({ day: today(), minutes: total(), cost: rules.limits.price > 0 ? total() * rules.limits.price : null }),
  }
}
