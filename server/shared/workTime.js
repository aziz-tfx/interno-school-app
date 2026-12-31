// Working time of the school (Tashkent, UTC+5, no daylight saving). Used by
// the server for its rules and by the site to show how long a request waits.
//
// hours = { days: { 1: { start: '09:00', end: '18:00' }, … 7 } }; 1 is Monday,
// a missing day is a day off — the same shape as schedules in time tracking.

const MIN = 60_000
const DAY = 86_400_000
const TZ = 5 * 3_600_000

export const DEFAULT_HOURS = { days: Object.fromEntries([1, 2, 3, 4, 5, 6].map(d => [d, { start: '09:00', end: '18:00' }])) }

const ms = (t) => (t instanceof Date ? t.getTime() : new Date(t).getTime())
const minutes = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m }
/** Tashkent midnight of the day `t` belongs to. */
export const dayStart = (t) => Math.floor((ms(t) + TZ) / DAY) * DAY - TZ

/** Working interval [from, to] of the day that starts at `midnight`, or null. */
function shift(midnight, hours) {
  const weekday = new Date(midnight + TZ).getUTCDay() || 7
  const d = hours?.days?.[weekday]
  return d ? [midnight + minutes(d.start) * MIN, midnight + minutes(d.end) * MIN] : null
}
const works = (hours) => Object.keys(hours?.days || {}).length > 0

export function isWorkTime(t, hours) {
  const s = shift(dayStart(t), hours)
  return !!s && ms(t) >= s[0] && ms(t) < s[1]
}

/** Whole working minutes between two moments. */
export function workMinutes(from, to, hours) {
  const [a, b] = [ms(from), ms(to)]
  let sum = 0
  for (let day = dayStart(a); day < b; day += DAY) {
    const s = shift(day, hours)
    if (s) sum += Math.max(0, Math.min(b, s[1]) - Math.max(a, s[0]))
  }
  return Math.floor(sum / MIN)
}

/** The moment `n` working minutes after `from`; with n = 0 — `from` itself or the next opening. */
export function addWorkMinutes(from, n, hours) {
  if (!works(hours)) return new Date(ms(from) + n * MIN)
  let left = n * MIN
  let at = ms(from)
  for (let day = dayStart(at); ; day += DAY) {
    const s = shift(day, hours)
    if (!s || at >= s[1]) continue
    at = Math.max(at, s[0])
    if (at + left <= s[1]) return new Date(at + left)
    left -= s[1] - at
    at = s[1]
  }
}
export const nextWorkTime = (t, hours) => addWorkMinutes(t, 0, hours)

/** When the last working day ended, not later than `t` (null within a week of days off). */
export function lastWorkEnd(t, hours) {
  for (let i = 0, day = dayStart(t); i < 8; i++, day -= DAY) {
    const s = shift(day, hours)
    if (s && s[1] <= ms(t)) return new Date(s[1])
  }
  return null
}
