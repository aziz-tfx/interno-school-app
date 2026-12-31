// ─── График доплат (docs/ТЗ_CRM.md, раздел 6) ──────────────────────────────
// Один расчёт для формы оплаты, карточки сделки и сервера: как разбить
// остаток на части, какие части закрыты деньгами ученика и что с оплатой
// сегодня. Даты — строки 'YYYY-MM-DD', суммы — целые сумы.
//
// Инвариант графика: total = prepaid + сумма частей. prepaid — деньги,
// уплаченные до графика; всё, что сверх них, гасит части по очереди.

export const DUE_SOON_DAYS = 3
export const LONG_OVERDUE_DAYS = 7      // дальше — «Просрочка 8+ дней»
export const MAX_PARTS = 24
export const SELF_POSTPONES = 2         // столько раз срок части переносит сам менеджер
export const SELF_POSTPONE_DAYS = 14    // и не дальше этого от согласованной даты
export const PROMISE_DAYS = 14          // обещание — не перенос: дальше нужен перенос срока
export const REMINDER_DAYS = [3, 1, 0, -1, -3, -7] // дней до срока; минус — просрочка
export const PLAN_MODES = ['monthly', 'one', 'two', 'custom']

const DAY = 86_400_000
const num = (v) => Math.round(Number(v) || 0)
const parse = (d) => Date.parse(`${d}T00:00:00Z`)
const iso = (t) => new Date(t).toISOString().slice(0, 10)

export const isDate = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || '') && !Number.isNaN(parse(d)) && iso(parse(d)) === d
export const addDays = (d, n) => iso(parse(d) + n * DAY)
/** Дней от a до b (минус — b раньше). */
export const diffDays = (a, b) => Math.round((parse(b) - parse(a)) / DAY)

/** Тот же день через n месяцев; 31 января + 1 месяц = 28 (29) февраля. */
export function addMonths(d, n) {
  const [y, m, day] = d.split('-').map(Number)
  const last = new Date(Date.UTC(y, m + n, 0)).getUTCDate()
  return iso(Date.UTC(y, m - 1 + n, Math.min(day, last)))
}

export const isPaidPayment = (p) => p?.type === 'income' && !p.cancelled
export const paidTotal = (pays) => (pays || []).filter(isPaidPayment).reduce((s, p) => s + num(p.amount), 0)

/** Основной курс подарен или открыт бесплатно (и ничего не оплачено) — долга нет. */
export const isFreeOfCharge = (student, paid = 0) =>
  (student?.freeAccess === true && !(paid > 0)) || (Array.isArray(student?.bonusCourses) && !!student?.course && student.bonusCourses.includes(student.course))

/** Сколько ученик должен школе. После расторжения — ничего. */
export function studentDebt(student, paid) {
  if (!student || student.paymentState === 'cancelled' || isFreeOfCharge(student, paid)) return 0
  return Math.max(0, num(student.totalCoursePrice) - num(paid))
}

/**
 * Части графика на остаток `rest`, начиная через месяц после `from`.
 *   monthly  по цене месяца, последняя — остаток (хвост меньше 10 % — в последней)
 *   one      одна доплата        two  две равные
 */
export function buildParts(mode, { rest, monthly, from }) {
  const sum = num(rest)
  if (sum <= 0) return []
  const month = num(monthly)
  let n = 1
  if (mode === 'two') n = sum > 1 ? 2 : 1
  else if (mode === 'monthly' && month > 0) n = Math.min(MAX_PARTS, Math.max(1, Math.ceil(sum / month - 0.1)))
  const each = mode === 'two' ? Math.floor(sum / n) : month
  return Array.from({ length: n }, (_, i) => ({
    date: addMonths(from, i + 1), amount: i < n - 1 ? each : sum - each * (n - 1),
  }))
}

/** Почему такой график нельзя сохранить: empty | many | amount | date | sum — или null. */
export function partsProblem(parts, rest) {
  if (!Array.isArray(parts) || !parts.length) return 'empty'
  if (parts.length > MAX_PARTS) return 'many'
  if (parts.some(p => !(Number(p.amount) > 0) || !Number.isInteger(Number(p.amount)))) return 'amount'
  if (parts.some(p => !isDate(p.date))) return 'date'
  if (parts.reduce((s, p) => s + Number(p.amount), 0) !== num(rest)) return 'sum'
  return null
}

const byDate = (a, b) => a.date.localeCompare(b.date) || (a.seq ?? 0) - (b.seq ?? 0)
export const sortParts = (parts) => [...parts].sort(byDate)

/**
 * Изменить сумму частей на delta: прибавка идёт в последнюю часть, скидка
 * снимается с конца. Опустевшие части убираются. `left` — что снять не с чего.
 */
export function fitParts(parts, delta) {
  const out = sortParts(parts).map(p => ({ ...p }))
  let left = num(delta)
  if (left > 0 && out.length) { out[out.length - 1].amount += left; left = 0 }
  while (left < 0 && out.length) {
    const last = out[out.length - 1]
    const cut = Math.min(last.amount, -left)
    last.amount -= cut
    left += cut
    if (!last.amount) out.pop()
  }
  return { parts: out, left }
}

/**
 * Разложить платежи по частям: сначала prepaid, потом части от самой ранней,
 * переплата переходит на следующую.
 * @returns части по порядку с полями paid, rest, paidAt (день закрытия), by: [{ paymentId, date, amount }]
 */
export function allocate(parts, prepaid, pays) {
  const out = sortParts(parts).map(p => ({ ...p, amount: num(p.amount), paid: 0, rest: num(p.amount), paidAt: null, by: [] }))
  let before = num(prepaid)
  let i = 0
  const money = (pays || []).filter(isPaidPayment)
    .sort((a, b) => (a.date || '').localeCompare(b.date || '') || (a.createdAt || '').localeCompare(b.createdAt || ''))
  for (const p of money) {
    let left = num(p.amount)
    const used = Math.min(left, before)
    before -= used
    left -= used
    while (left > 0 && i < out.length) {
      const part = out[i]
      const take = Math.min(left, part.rest)
      part.paid += take
      part.rest -= take
      left -= take
      part.by.push({ paymentId: p.id, date: p.date, amount: take })
      if (part.rest) break
      part.paidAt = p.date || null
      i++
    }
  }
  return out
}

/**
 * Состояние оплаты на день `today` по разложенным частям (allocate).
 *   state  paid | on_schedule | due_soon | overdue
 *   next   ближайшая неоплаченная часть, days — дней до неё (минус — просрочено)
 */
export function planState(parts, today) {
  const next = parts.find(p => p.rest > 0) || null
  const rest = parts.reduce((s, p) => s + p.rest, 0)
  if (!next) return { state: 'paid', next: null, days: null, overdueDays: 0, rest: 0, overdue: 0 }
  const days = diffDays(today, next.date)
  return {
    state: days < 0 ? 'overdue' : days <= DUE_SOON_DAYS ? 'due_soon' : 'on_schedule',
    next, days, overdueDays: Math.max(0, -days), rest,
    overdue: parts.filter(p => p.date < today).reduce((s, p) => s + p.rest, 0),
  }
}

/** Ссылка Payme на сумму в сумах (toBase64 — своя у сайта и у сервера). */
export const paymeUrl = ({ merchantId, studentId, tenantId, amount }, toBase64) =>
  `https://checkout.paycom.uz/${toBase64(`m=${merchantId};ac.student_id=${studentId};ac.tenant_id=${tenantId};a=${num(amount) * 100}`)}`
