// ─── Зачёт продаж по порогу «месячная оплата курса» ────────────────────────
// Небольшая предоплата (бронь) после открытого урока — например 100–500 тыс.
// при курсе за 5–6 млн — не считается продажей: клиент ещё может не выкупить
// остаток. Продажа засчитывается за тем платежом, с которым суммарно
// оплаченное учеником ВПЕРВЫЕ достигает стоимости одного месяца курса.
// Все последующие платежи — доплаты, они тоже не продажи: один ученик даёт
// максимум одну продажу. Выручка (revenue) при этом всегда учитывается
// полностью, включая брони и доплаты.
//
// Второе условие — договор: продажа засчитывается только после того, как
// ученик подписал онлайн-договор (по ссылке или подписью в форме оплаты).
// Пока договор не подписан, платёж остаётся в выручке, но в продажи не
// попадает; как только подпись появилась — продажа засчитывается за тем же
// платежом (той же датой). Правило действует для платежей, созданных начиная
// с CONTRACT_REQUIRED_SINCE: более ранние продажи подписи не требуют, иначе
// задним числом пропала бы вся история.

export const CONTRACT_REQUIRED_SINCE = '2026-12-19'

// Подписан ли договор по платежу. В списках с сервера подпись заменена
// флагом hasSignature (см. utils/paymentFiles).
export const isContractSigned = (p) =>
  p?.contractSigned === true || !!p?.signatureData || !!p?.hasSignature

// Требует ли этот платёж подписанного договора для зачёта продажи.
export const needsSignedContract = (p) =>
  ((p?.createdAt || p?.date || '').slice(0, 10)) >= CONTRACT_REQUIRED_SINCE

// Порядок платежей ученика: по дате оплаты, затем по времени создания.
const paymentOrder = (a, b) =>
  (a.date || '').localeCompare(b.date || '') ||
  (a.createdAt || '').localeCompare(b.createdAt || '')

// Порог зачёта для набора платежей одного ученика: явная месячная цена
// тарифа (monthlyPrice — пишется формой оплаты у новых платежей), иначе
// стоимость курса, делённая на длительность; 0 — когда цена курса неизвестна
// (легаси-данные без totalCoursePrice).
export function monthlyThresholdFor(studentPays) {
  const newestFirst = [...studentPays].sort((a, b) => paymentOrder(b, a))
  for (const p of newestFirst) {
    const monthly = Number(p.monthlyPrice)
    if (monthly > 0) return monthly
  }
  for (const p of newestFirst) {
    const total = Number(p.totalCoursePrice)
    if (total > 0) {
      const months = Number(p.durationMonths) > 0 ? Number(p.durationMonths) : 3
      return total / months
    }
  }
  return 0
}

// Считает продажей ли данный платёж переход через порог: до него оплачено
// меньше месяца, вместе с ним — не меньше. При неизвестном пороге (0)
// продажей остаётся первый платёж ученика — прежнее поведение для легаси.
export function crossesThreshold(paidBefore, amount, threshold) {
  if (threshold > 0) return paidBefore < threshold && paidBefore + amount >= threshold
  return paidBefore === 0
}

// Возвращает Set из id платежей, которые засчитываются как продажи.
// Принимает весь массив payments (любые типы) — фильтрует сам.
export function computeCountedSaleIds(payments) {
  const counted = new Set()
  const byStudent = new Map()
  for (const p of payments || []) {
    if (p.type !== 'income' || p.cancelled) continue
    if (!p.studentId) {
      // Платёж без привязки к ученику (легаси): старое правило «первый транш».
      if ((p.trancheNumber || 1) <= 1 && (!needsSignedContract(p) || isContractSigned(p))) counted.add(p.id)
      continue
    }
    const key = String(p.studentId)
    if (!byStudent.has(key)) byStudent.set(key, [])
    byStudent.get(key).push(p)
  }
  for (const pays of byStudent.values()) {
    pays.sort(paymentOrder)
    const threshold = monthlyThresholdFor(pays)
    // Договор ученика может быть подписан по любому его платежу (обычно по
    // брони или первому платежу — к доплатам договор не формируется).
    const signed = pays.some(isContractSigned)
    let paid = 0
    for (const p of pays) {
      const amount = Number(p.amount) || 0
      if (crossesThreshold(paid, amount, threshold)) {
        if (signed || !needsSignedContract(p)) counted.add(p.id)
        break
      }
      paid += amount
    }
  }
  return counted
}

/**
 * Что с оплатой у одного ученика — для сделки в CRM. Правило то же, что выше.
 *   paid       сколько оплачено всего
 *   threshold  стоимость месяца (0 — неизвестна)
 *   remaining  сколько не хватает до месяца
 *   signed     подписан ли договор
 *   sale       платёж, засчитанный продажей, или null
 */
export function studentSaleState(studentPays) {
  const pays = (studentPays || []).filter(p => p.type === 'income' && !p.cancelled)
  const saleIds = computeCountedSaleIds(pays)
  const paid = pays.reduce((sum, p) => sum + (Number(p.amount) || 0), 0)
  const threshold = Math.round(monthlyThresholdFor(pays))
  return {
    paid,
    threshold,
    remaining: Math.max(0, threshold - paid),
    signed: pays.some(isContractSigned),
    sale: pays.find(p => saleIds.has(p.id)) || null,
  }
}
