// Settings of the school's own telephony, as the owner fills them in
// («Своя АТС» in the CRM's settings). Checked here, for the site and the server.
//
//   numbers    [{ number: '998…', branchId, hours: { days } | null }]   null — the school's hours
//   main       the number shown when a client's branch has none of its own
//   people     { employeeId: { ext: '201', mobile: '998…' | '' } }
//   duty       { all: employeeId, [branchId]: employeeId }   whose mobile rings last
//   holidays   ['2027-03-08', …]
//   limits     { minutes, cost, price }   per day; 0 — no such limit
//   allow      ['7*', '998…', …]   numbers outside Uzbekistan, * — whatever follows

import { normalizePhone } from './phone.js'

export const SOUND_SLOTS = ['greeting_uz', 'greeting_ru', 'menu', 'closed_uz', 'closed_ru', 'voicemail_uz', 'voicemail_ru', 'hold']
export const PBX_DEFAULTS = {
  numbers: [], main: null, people: {}, duty: {}, holidays: [], allow: [],
  limits: { minutes: 600, cost: 0, price: 0 }, firstSec: 15, queueSec: 45, mobileSec: 25, keepMonths: 6, record: true, autoLeads: true,
}
const RANGES = { firstSec: [5, 60], queueSec: [10, 300], mobileSec: [10, 60], keepMonths: [1, 36] }
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/
const isUz = (n) => /^998\d{9}$/.test(n || '')

const uz = (raw, what) => { const n = normalizePhone(raw); if (!isUz(n)) throw new Error(`${what}: нужен номер Узбекистана, например +998 71 123 45 67`); return n }
const whole = (v, [min, max], what) => { if (!Number.isInteger(v) || v < min || v > max) throw new Error(`${what}: число от ${min} до ${max}`); return v }

function hoursOf(h) {
  if (!h) return null
  const days = {}
  for (const [d, x] of Object.entries(h.days || {})) {
    if (!/^[1-7]$/.test(d) || !TIME.test(x?.start || '') || !TIME.test(x?.end || '') || x.start >= x.end) throw new Error('Проверьте рабочие часы: конец дня позже начала')
    days[d] = { start: x.start, end: x.end }
  }
  if (!Object.keys(days).length) throw new Error('Нужен хотя бы один рабочий день')
  return { days }
}

/** The settings with `patch` applied; throws a message a person can read. */
export function patchPbxConfig(current, patch) {
  const c = { ...PBX_DEFAULTS, ...current }
  const has = (k) => patch[k] !== undefined
  if (has('numbers')) {
    c.numbers = (Array.isArray(patch.numbers) ? patch.numbers : []).slice(0, 50).map(n => ({ number: uz(n?.number, 'Номер школы'), branchId: n.branchId ? String(n.branchId) : null, hours: hoursOf(n.hours) }))
    if (new Set(c.numbers.map(n => n.number)).size !== c.numbers.length) throw new Error('Один номер указан дважды')
  }
  if (has('main')) c.main = patch.main || null
  if (!c.numbers.some(n => n.number === c.main)) c.main = c.numbers[0]?.number || null
  if (has('people')) {
    c.people = Object.fromEntries(Object.entries(patch.people || {}).slice(0, 200).map(([id, p]) => {
      if (!/^[2-4]\d\d$/.test(p?.ext || '')) throw new Error('Внутренний номер — от 200 до 499')
      return [id, { ext: p.ext, mobile: p.mobile ? uz(p.mobile, 'Мобильный') : '' }]
    }))
    if (new Set(Object.values(c.people).map(p => p.ext)).size !== Object.keys(c.people).length) throw new Error('Один внутренний номер указан у двух сотрудников')
  }
  if (has('duty')) c.duty = Object.fromEntries(Object.entries(patch.duty || {}).slice(0, 50).filter(([, id]) => id).map(([k, id]) => [k, String(id)]))
  if (has('holidays')) {
    c.holidays = [...new Set(Array.isArray(patch.holidays) ? patch.holidays : [])].sort().slice(0, 200)
    if (c.holidays.some(d => !/^\d{4}-\d\d-\d\d$/.test(d) || Number.isNaN(Date.parse(d)))) throw new Error('Праздник: дата в виде ГГГГ-ММ-ДД')
  }
  if (has('allow')) {
    c.allow = [...new Set((Array.isArray(patch.allow) ? patch.allow : []).map(a => String(a).replace(/[^\d*]/g, '')).filter(Boolean))].slice(0, 50)
    if (c.allow.some(a => !/^\d{1,15}\*?$/.test(a))) throw new Error('Разрешённый номер: цифры, в конце можно поставить *')
  }
  if (has('limits')) c.limits = Object.fromEntries(['minutes', 'cost', 'price'].map(k => [k, whole(patch.limits?.[k] ?? c.limits[k] ?? 0, [0, 1e9], 'Предел')]))
  if (c.limits.cost > 0 && !(c.limits.price > 0)) throw new Error('Чтобы считать расход в сумах, укажите цену минуты')
  for (const k of Object.keys(RANGES)) if (has(k)) c[k] = whole(patch[k], RANGES[k], 'Настройка')
  for (const k of ['record', 'autoLeads']) if (has(k)) c[k] = patch[k] === true
  return Object.fromEntries(Object.keys(PBX_DEFAULTS).map(k => [k, c[k]]))
}
