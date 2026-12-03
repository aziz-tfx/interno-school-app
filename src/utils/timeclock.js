// Shared bits of «Учёт времени» (src/pages/Timeclock.jsx). The roles mirror
// server/src/routes/timeclock.js — the server enforces them, the app only
// hides what would be refused anyway.

import { API_URL, getToken } from '../backend/api'

export const TC_MANAGE = new Set(['owner', 'admin', 'hr'])
export const TC_VIEW_ALL = new Set([...TC_MANAGE, 'branch_director', 'branch_admin', 'accountant', 'financier'])
// Roles whose view is narrowed to their own branch in the app
export const TC_BRANCH_SCOPED = new Set(['branch_director', 'branch_admin'])

export const STATUS = {
  present:  { label: 'Пришёл',      cls: 'bg-emerald-100 text-emerald-700' },
  late:     { label: 'Опоздал',     cls: 'bg-amber-100 text-amber-700' },
  absent:   { label: 'Не пришёл',   cls: 'bg-red-100 text-red-700' },
  expected: { label: 'Ещё не пришёл', cls: 'bg-slate-100 text-slate-600' },
  leave:    { label: 'Отпуск / больничный', cls: 'bg-sky-100 text-sky-700' },
  unpaid:   { label: 'За свой счёт', cls: 'bg-violet-100 text-violet-700' },
  off:      { label: 'Выходной',    cls: 'bg-slate-100 text-slate-500' },
  future:   { label: '',            cls: 'bg-slate-50 text-slate-400' },
}

export const MARKS = [
  { id: 'vacation', label: 'Отпуск', short: 'О' },
  { id: 'sick', label: 'Больничный', short: 'Б' },
  { id: 'unpaid', label: 'За свой счёт', short: 'С' },
  { id: 'off', label: 'Выходной / праздник', short: 'В' },
]
export const MARK_LABEL = Object.fromEntries(MARKS.map(m => [m.id, m.label]))

export const WEEKDAYS = [[1, 'Пн'], [2, 'Вт'], [3, 'Ср'], [4, 'Чт'], [5, 'Пт'], [6, 'Сб'], [7, 'Вс']]

export const PAY_TYPES = [
  { id: 'monthly', label: 'Оклад в месяц', hint: 'делится на рабочие дни графика; прогулы не оплачиваются' },
  { id: 'daily', label: 'За выход (день)', hint: 'ставка × дни, когда сотрудник пришёл' },
  { id: 'hourly', label: 'Почасовая', hint: 'ставка × часы от прихода до ухода' },
]
export const PENALTY_TYPES = [
  { id: 'none', label: 'Без штрафа' },
  { id: 'per_minute', label: 'За каждую минуту опоздания' },
  { id: 'per_case', label: 'За каждое опоздание' },
]

/** Status shown for a day: late is a kind of present */
export const dayStatus = (d) => (d.status === 'present' && d.lateMin > 0 ? 'late' : d.status)

export const fmtSum = (n) => Math.round(Number(n) || 0).toLocaleString('ru-RU')
export const fmtHours = (min) => {
  const h = (Number(min) || 0) / 60
  return h % 1 === 0 ? String(h) : h.toFixed(1).replace('.', ',')
}
export const fmtMin = (min) => {
  const m = Math.round(Number(min) || 0)
  if (m < 60) return `${m} мин`
  return `${Math.floor(m / 60)} ч${m % 60 ? ` ${m % 60} мин` : ''}`
}

/** «Пн–Пт 09:00–18:00» / «Пн, Ср 10:00–14:00; Сб 10:00–13:00» */
export function scheduleSummary(schedule) {
  const days = schedule?.days || {}
  const groups = []
  for (const [n, label] of WEEKDAYS) {
    const d = days[String(n)]
    if (!d) continue
    const key = `${d.start}–${d.end}`
    const last = groups[groups.length - 1]
    if (last && last.key === key && last.to === n - 1) { last.to = n; last.toLabel = label }
    else groups.push({ key, from: n, to: n, fromLabel: label, toLabel: label })
  }
  if (!groups.length) return ''
  return groups.map(g => `${g.from === g.to ? g.fromLabel : `${g.fromLabel}–${g.toLabel}`} ${g.key}`).join('; ')
}

export function paySummary(pay) {
  if (!pay?.type || !pay.rate) return ''
  const unit = pay.type === 'hourly' ? '/час' : pay.type === 'daily' ? '/день' : '/мес'
  let s = `${fmtSum(pay.rate)} сум${unit}`
  if (pay.penalty?.type === 'per_minute') s += ` · штраф ${fmtSum(pay.penalty.amount)}/мин`
  if (pay.penalty?.type === 'per_case') s += ` · штраф ${fmtSum(pay.penalty.amount)} за опоздание`
  return s
}

export const monthLabel = (month) => {
  const s = new Date(`${month}-01T00:00:00`).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })
  return s.charAt(0).toUpperCase() + s.slice(1)
}
export const shiftMonth = (month, delta) => {
  const [y, m] = month.split('-').map(Number)
  const d = new Date(Date.UTC(y, m - 1 + delta, 1))
  return d.toISOString().slice(0, 7)
}
export const ago = (iso) => {
  if (!iso) return 'никогда'
  const min = Math.round((Date.now() - new Date(iso).getTime()) / 60000)
  if (min < 1) return 'только что'
  if (min < 60) return `${min} мин назад`
  const h = Math.round(min / 60)
  if (h < 24) return `${h} ч назад`
  return new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

/**
 * A photo from the phone camera → JPEG small enough for the terminal
 * (Hikvision takes up to ~200 KB), with the face still sharp.
 */
export async function photoToJpeg(file, { maxSide = 720, maxBytes = 190 * 1024 } = {}) {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image()
      i.onload = () => resolve(i)
      i.onerror = () => reject(new Error('Не удалось открыть фото'))
      i.src = url
    })
    const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.naturalWidth * scale)
    canvas.height = Math.round(img.naturalHeight * scale)
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height)
    let dataUrl = ''
    for (let q = 0.9; q >= 0.4; q -= 0.1) {
      dataUrl = canvas.toDataURL('image/jpeg', q)
      if (dataUrl.length * 0.75 <= maxBytes) break
    }
    return dataUrl
  } finally {
    URL.revokeObjectURL(url)
  }
}

/** The stored face photo (an image, so not through api()) → object URL or null */
export async function loadStaffPhoto(employeeId) {
  try {
    const res = await fetch(`${API_URL}/api/timeclock/staff/${encodeURIComponent(employeeId)}/photo`, {
      headers: { Authorization: `Bearer ${getToken()}` },
    })
    if (!res.ok) return null
    return URL.createObjectURL(await res.blob())
  } catch {
    return null
  }
}
