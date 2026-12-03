// Time tracking arithmetic: from the raw recognitions of a month to the
// табель (per day: arrival, leaving, lateness) and the pay for it. Pure
// functions — the routes load the rows, this turns them into numbers.
//
// Rules:
//   - the first recognition of the day is the arrival, the last one the
//     leaving; a single recognition means the person forgot to check out
//     (worked time 0 until someone adds the missing mark by hand);
//   - late = arrival − start of the schedule, counted only when it is more
//     than graceMin (then in full: 12 minutes late with 5 grace = 12);
//   - a scheduled day with no recognition and no mark is an absence — once
//     the day is over (today: once the start + grace has passed);
//   - days are Tashkent days (UTC+5, no daylight saving).

export const TZ_OFFSET_MIN = 5 * 60
const DAY_MS = 86_400_000

export const MARK_KINDS = ['vacation', 'sick', 'unpaid', 'off']
const PAID_MARKS = new Set(['vacation', 'sick'])
export const PAY_TYPES = ['monthly', 'daily', 'hourly']
export const PENALTY_TYPES = ['none', 'per_minute', 'per_case']

/** Date → 'YYYY-MM-DD' in Tashkent */
export function localDate(at) {
  return new Date(new Date(at).getTime() + TZ_OFFSET_MIN * 60_000).toISOString().slice(0, 10)
}

/** Date → minutes since Tashkent midnight */
export function localMinutes(at) {
  const d = new Date(new Date(at).getTime() + TZ_OFFSET_MIN * 60_000)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

/** 'YYYY-MM-DD' (+ 'HH:MM') in Tashkent → Date */
export function fromLocal(date, time = '00:00') {
  return new Date(`${date}T${time}:00+05:00`)
}

export const hhmm = (min) => `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`

/** '09:30' → 570, or null */
export function parseHHMM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s ?? '').trim())
  if (!m) return null
  const h = Number(m[1]), min = Number(m[2])
  return h < 24 && min < 60 ? h * 60 + min : null
}

/** 1 = Monday … 7 = Sunday, for a 'YYYY-MM-DD' */
export function isoWeekday(date) {
  const d = new Date(`${date}T00:00:00Z`).getUTCDay()
  return d === 0 ? 7 : d
}

/** Every 'YYYY-MM-DD' of a 'YYYY-MM' month */
export function monthDays(month) {
  const start = new Date(`${month}-01T00:00:00Z`)
  const days = []
  for (let d = start; d.getUTCMonth() === start.getUTCMonth(); d = new Date(d.getTime() + DAY_MS)) {
    days.push(d.toISOString().slice(0, 10))
  }
  return days
}

/** Clean a schedule from the client; throws a message on bad input */
export function normalizeSchedule(input) {
  const out = { days: {}, graceMin: 0 }
  if (!input || typeof input !== 'object') return out
  for (const [k, v] of Object.entries(input.days || {})) {
    if (!/^[1-7]$/.test(k) || !v) continue
    const start = parseHHMM(v.start), end = parseHHMM(v.end)
    if (start == null || end == null) throw new Error('Время в графике — в формате ЧЧ:ММ')
    if (end <= start) throw new Error('Конец рабочего дня должен быть позже начала')
    out.days[k] = { start: hhmm(start), end: hhmm(end) }
  }
  const grace = Number(input.graceMin ?? 0)
  out.graceMin = Number.isFinite(grace) ? Math.min(Math.max(Math.round(grace), 0), 180) : 0
  return out
}

/** Clean pay settings from the client */
export function normalizePay(input) {
  if (!input || typeof input !== 'object') return {}
  const type = PAY_TYPES.includes(input.type) ? input.type : 'monthly'
  const rate = Math.max(0, Math.round(Number(input.rate) || 0))
  const pType = PENALTY_TYPES.includes(input.penalty?.type) ? input.penalty.type : 'none'
  const amount = Math.max(0, Math.round(Number(input.penalty?.amount) || 0))
  return { type, rate, penalty: { type: pType, amount: pType === 'none' ? 0 : amount } }
}

/**
 * One employee, one day.
 * @param {object} p
 * @param {string} p.date        'YYYY-MM-DD'
 * @param {Date[]} p.punches     that day's recognitions
 * @param {object} [p.schedule]  normalized schedule
 * @param {string} [p.mark]      vacation | sick | unpaid | off
 * @param {Date}   p.now
 */
export function summarizeDay({ date, punches = [], schedule, mark, now }) {
  const sorted = [...punches].map(d => new Date(d)).sort((a, b) => a - b)
  const sched = schedule?.days?.[String(isoWeekday(date))] || null
  const planned = Boolean(sched) && mark !== 'off'
  const startMin = sched ? parseHHMM(sched.start) : null
  const endMin = sched ? parseHHMM(sched.end) : null
  const grace = schedule?.graceMin || 0

  const today = localDate(now)
  const nowMin = localMinutes(now)
  const isPast = date < today
  const isToday = date === today

  const day = {
    date,
    planned,
    start: sched?.start || null,
    end: sched?.end || null,
    mark: mark || null,
    in: null, out: null,
    punches: sorted.length,
    workedMin: 0, lateMin: 0, earlyMin: 0,
    noExit: false,
    status: 'off',
  }

  if (sorted.length) {
    const first = localMinutes(sorted[0])
    const last = localMinutes(sorted[sorted.length - 1])
    day.in = hhmm(first)
    day.status = 'present'
    if (sorted.length > 1 && last > first) {
      day.out = hhmm(last)
      day.workedMin = last - first
    } else if (isPast || (isToday && endMin != null && nowMin > endMin + 60)) {
      day.noExit = true
    }
    if (planned) {
      const late = first - startMin
      if (late > grace) day.lateMin = late
      const dayOver = isPast || (isToday && nowMin >= endMin)
      if (day.out && dayOver && last < endMin) day.earlyMin = endMin - last
    }
    return day
  }

  if (mark) {
    day.status = mark === 'off' ? 'off' : PAID_MARKS.has(mark) ? 'leave' : 'unpaid'
    return day
  }
  if (!planned) { day.status = 'off'; return day }
  if (isPast || (isToday && nowMin > startMin + grace)) day.status = 'absent'
  else day.status = isToday ? 'expected' : 'future'
  return day
}

/**
 * Totals and pay for one employee over a month.
 * @param {object} p
 * @param {string[]} p.dates   the month's days
 * @param {object[]} p.days    summarizeDay() results for those dates
 * @param {object} [p.pay]     normalized pay settings
 */
export function summarizeMonth({ days, pay }) {
  const t = {
    plannedDays: 0, presentDays: 0, plannedPresentDays: 0, absentDays: 0,
    paidLeaveDays: 0, unpaidDays: 0, lateDays: 0, lateMin: 0, earlyMin: 0,
    workedMin: 0, noExitDays: 0,
  }
  for (const d of days) {
    if (d.planned) t.plannedDays++
    if (d.status === 'present') {
      t.presentDays++
      if (d.planned) t.plannedPresentDays++
    }
    if (d.status === 'absent') t.absentDays++
    if (d.status === 'leave' && d.planned) t.paidLeaveDays++
    if (d.status === 'unpaid' && d.planned) t.unpaidDays++
    if (d.lateMin > 0) { t.lateDays++; t.lateMin += d.lateMin }
    t.earlyMin += d.earlyMin
    t.workedMin += d.workedMin
    if (d.noExit) t.noExitDays++
  }
  return { totals: t, pay: pay?.type ? computePay(t, pay) : null }
}

/** Accrued pay from month totals (rounded to сум) */
export function computePay(t, pay) {
  const rate = pay.rate || 0
  let base = 0
  if (pay.type === 'hourly') base = rate * t.workedMin / 60
  else if (pay.type === 'daily') base = rate * t.presentDays
  else if (t.plannedDays > 0) base = rate * (t.plannedPresentDays + t.paidLeaveDays) / t.plannedDays
  else base = rate // no schedule: nothing to prorate against

  const p = pay.penalty || {}
  const penalty = p.type === 'per_minute' ? (p.amount || 0) * t.lateMin
    : p.type === 'per_case' ? (p.amount || 0) * t.lateDays
    : 0
  base = Math.round(base)
  const fine = Math.min(Math.round(penalty), base)
  return { type: pay.type, rate, base, penalty: fine, total: base - fine }
}
