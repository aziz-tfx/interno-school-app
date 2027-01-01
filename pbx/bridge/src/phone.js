// Numbers as the CRM keeps them: digits, 998 and nine more.

export function normal(raw) {
  let d = String(raw || '').replace(/^sip:/i, '').replace(/[@;].*$/, '').replace(/\D/g, '')
  if (/^(810|00)998\d{9}$/.test(d)) d = d.replace(/^(810|00)/, '')
  if (/^8\d{9}$/.test(d)) d = d.slice(1)
  return /^\d{9}$/.test(d) ? `998${d}` : d
}
export const isUzbek = (n) => /^998\d{9}$/.test(n)
/** Always allowed, never counted against the limit. */
export const isEmergency = (n) => /^(10[1-4]|112)$/.test(n)

/** What the operator wants to be dialled: TRUNK_FORMAT = 998 | +998 | 9 (without the country). */
export function forTrunk(n, format = '998') {
  if (!isUzbek(n)) return n
  return format === '+998' ? `+${n}` : format === '9' ? n.slice(3) : n
}
