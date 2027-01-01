// The school's clock: Tashkent, UTC+5 without summer time.

const TZ = 5 * 3600_000
/** '2026-12-31' */
export const today = (now = Date.now()) => new Date(now + TZ).toISOString().slice(0, 10)

/** hours: { days: { 1: { start: '09:00', end: '18:00' } … 7 } }, Monday is 1; null — always open. */
export function isOpen(hours, holidays = [], now = Date.now()) {
  if (holidays.includes(today(now))) return false
  if (!hours?.days) return true
  const d = new Date(now + TZ)
  const day = hours.days[d.getUTCDay() || 7]
  const at = d.toISOString().slice(11, 16)
  return !!day && at >= day.start && at < day.end
}
