// CRM API client (server backend only — see server/src/routes/crm).

import { api as request, apiFetch, ApiError } from './api'
import { live } from './serverStore'
import { tr, currentLanguage } from '../i18n'
import { errorUz, nameUz, systemTextUz, taskTextUz } from '../locales/crmDataUz'

const qs = (params) => {
  const p = new URLSearchParams()
  for (const [k, v] of Object.entries(params || {})) if (v !== undefined && v !== null && v !== '') p.set(k, v)
  const s = p.toString()
  return s ? `?${s}` : ''
}
const json = (method, body) => ({ method, body })

// The server answers in Russian; its messages are translated here
const inLanguage = (message, status) =>
  currentLanguage() === 'uz' ? errorUz(message) || tr('crm.err.generic', { status }) : message
const api = (path, options) => request(path, options).catch(err => {
  err.message = inLanguage(err.message, err.status)
  throw err
})

export const crm = {
  pipelines: () => api('/api/crm/pipelines'),
  createPipeline: (body) => api('/api/crm/pipelines', json('POST', body)),
  updatePipeline: (id, body) => api(`/api/crm/pipelines/${id}`, json('PATCH', body)),
  addStage: (pipelineId, body) => api(`/api/crm/pipelines/${pipelineId}/stages`, json('POST', body)),
  updateStage: (id, body) => api(`/api/crm/stages/${id}`, json('PATCH', body)),
  deleteStage: (id) => api(`/api/crm/stages/${id}`, { method: 'DELETE' }),

  settings: () => api('/api/crm/settings'),
  updateSettings: (body) => api('/api/crm/settings', json('PATCH', body)),
  // Automation rules and «На линии» — see server/src/routes/crm/automation.js
  updateRule: (key, body) => api(`/api/crm/settings/rules/${key}`, json('PATCH', body)),
  saveWorkHours: (days) => api('/api/crm/settings/work-hours', json('PUT', { days })),
  line: () => api('/api/crm/line'),
  setLine: (online, employeeId, pause) => api('/api/crm/line', json('POST', { online, employeeId, pause })),
  mapping: () => api('/api/crm/mapping'),
  applyMapping: (body) => api('/api/crm/mapping', json('POST', body)),
  lossReasons: () => api('/api/crm/loss-reasons'),
  createLossReason: (body) => api('/api/crm/loss-reasons', json('POST', body)),
  updateLossReason: (id, body) => api(`/api/crm/loss-reasons/${id}`, json('PATCH', body)),
  deleteLossReason: (id) => api(`/api/crm/loss-reasons/${id}`, { method: 'DELETE' }),
  // Erasing a person's data on their request — see server/src/crm/erase.js
  eraseSearch: (q) => api(`/api/crm/erase/search${qs({ q })}`),
  erasePreview: (cards) => api('/api/crm/erase/preview', json('POST', { cards: cards.map(({ kind, id }) => ({ kind, id })) })),
  erase: (cards) => api('/api/crm/erase', json('POST', { confirm: true, cards: cards.map(({ kind, id }) => ({ kind, id })) })),
  // Moving from amoCRM — see server/src/routes/crm/transfer.js
  transfer: () => api('/api/crm/transfer'),
  setTransferMode: (body) => api('/api/crm/transfer/mode', json('PUT', body)),
  startTransfer: (body) => api('/api/crm/transfer/runs', json('POST', body)),
  cancelTransfer: (id) => api(`/api/crm/transfer/runs/${id}/cancel`, json('POST', {})),
  transferItems: (id, kind, offset) => api(`/api/crm/transfer/runs/${id}/items${qs({ kind, offset })}`),
  transferFile: (id) => download(`/api/crm/transfer/runs/${id}/export`, `amocrm-crm-${new Date().toISOString().slice(0, 10)}.csv`),
  transferDoubles: () => api('/api/crm/transfer/doubles'),
  mergeDoubles: (body) => api('/api/crm/transfer/doubles', json('POST', body)),
  transferDaily: () => api('/api/crm/transfer/daily'),
  transferRollback: (from) => download(`/api/crm/transfer/rollback${qs({ from })}`, `vozvrat-v-amocrm-${from}.csv`),
  performance: (month) => api(`/api/crm/reports/performance${qs({ month })}`),
  salesCheck: (params) => api(`/api/crm/reports/sales-check${qs(params)}`),

  board: (params) => api(`/api/crm/board${qs(params)}`),
  leads: (params) => api(`/api/crm/leads${qs(params)}`),
  lead: (id) => api(`/api/crm/leads/${id}`),
  createLead: (body) => api('/api/crm/leads', json('POST', body)),
  updateLead: (id, body) => api(`/api/crm/leads/${id}`, json('PATCH', body)),
  requestTransfer: (body) => api('/api/crm/leads/request-transfer', json('POST', body)),
  deleteLead: (id) => api(`/api/crm/leads/${id}`, { method: 'DELETE' }),

  activities: (leadId) => api(`/api/crm/leads/${leadId}/activities`),
  addNote: (leadId, body) => api(`/api/crm/leads/${leadId}/notes`, json('POST', { body })),

  contacts: (params) => api(`/api/crm/contacts${qs(params)}`),
  contact: (id) => api(`/api/crm/contacts/${id}`),
  contactActivities: (id) => api(`/api/crm/contacts/${id}/activities`),
  createContact: (body) => api('/api/crm/contacts', json('POST', body)),
  updateContact: (id, body) => api(`/api/crm/contacts/${id}`, json('PATCH', body)),
  deleteContact: (id) => api(`/api/crm/contacts/${id}`, { method: 'DELETE' }),
  duplicates: () => api('/api/crm/contacts/duplicates'),
  mergeContacts: (id, ids) => api(`/api/crm/contacts/${id}/merge`, json('POST', { ids })),

  // «Сегодня»: what to do now — see server/src/routes/crm/today.js
  today: (assigneeId = 'me') => api(`/api/crm/today${qs({ assigneeId })}`),
  tasks: (params) => api(`/api/crm/tasks${qs(params)}`),
  createTask: (body) => api('/api/crm/tasks', json('POST', body)),
  updateTask: (id, body) => api(`/api/crm/tasks/${id}`, json('PATCH', body)),

  // «Открытые уроки» — see server/src/routes/crm/lessons.js
  lessons: (params) => api(`/api/crm/lessons${qs(params)}`),
  freeLessons: () => api('/api/crm/lessons/free'),
  createLesson: (body) => api('/api/crm/lessons', json('POST', body)),
  updateLesson: (id, body) => api(`/api/crm/lessons/${id}`, json('PATCH', body)),
  cancelLesson: (id) => api(`/api/crm/lessons/${id}/cancel`, json('POST', {})),
  bookLesson: (id, leadId) => api(`/api/crm/lessons/${id}/bookings`, json('POST', { leadId })),
  markBooking: (id, status) => api(`/api/crm/bookings/${id}`, json('PATCH', { status })),

  // «Доплаты» — see server/src/routes/crm/payments.js
  payCard: (studentId) => api(`/api/crm/payments/students/${encodeURIComponent(studentId)}`),
  savePlan: (studentId, body) => api(`/api/crm/payments/students/${encodeURIComponent(studentId)}/plan`, json('PUT', body)),
  /** promise | postpone | freeze | unfreeze | terminate | refund */
  payAction: (studentId, action, body = {}) => api(`/api/crm/payments/students/${encodeURIComponent(studentId)}/${action}`, json('POST', body)),
  payRequests: () => api('/api/crm/payments/requests'),
  decideRequest: (id, body) => api(`/api/crm/payments/requests/${id}`, json('POST', body)),
  payReport: (params) => api(`/api/crm/payments/report${qs(params)}`),
  noSchedule: () => api('/api/crm/payments/no-schedule'),
  transferReport: () => api('/api/crm/payments/transfer'),

  funnel: (params) => api(`/api/crm/analytics/funnel${qs(params)}`),
  insights: (params) => api(`/api/crm/analytics/insights${qs(params)}`),

  // «Аналитика» — see server/src/routes/crm/reports.js
  reports: () => api('/api/crm/reports'),
  report: (name, params) => api(`/api/crm/reports/${name}${qs(params)}`),
  /** The list behind a number: { total, items }. */
  reportItems: (name, params) => api(`/api/crm/reports/${name}/items${qs(params)}`),

  leadIds: (params) => api(`/api/crm/leads/ids${qs(params)}`),
  bulk: (body) => api('/api/crm/leads/bulk', json('POST', body)),
  exportLeads: (params) => download(`/api/crm/leads/export${qs(params)}`, `crm-${new Date().toISOString().slice(0, 10)}.csv`),
  tags: () => api('/api/crm/tags'),

  fields: () => api('/api/crm/fields'),
  createField: (body) => api('/api/crm/fields', json('POST', body)),
  updateField: (id, body) => api(`/api/crm/fields/${id}`, json('PATCH', body)),
  deleteField: (id) => api(`/api/crm/fields/${id}`, { method: 'DELETE' }),

  // «Чаты» — see server/src/routes/crm/chats.js and channels.js
  chats: (params) => api(`/api/crm/chats${qs(params)}`),
  chatCounts: () => api('/api/crm/chats/counts'),
  chat: (id) => api(`/api/crm/chats/${id}`),
  messages: (id, before) => api(`/api/crm/chats/${id}/messages${qs({ before })}`),
  /** { text, key, replyTo, isPrivate }; the same key never sends twice */
  sendMessage: (id, body) => api(`/api/crm/chats/${id}/messages`, json('POST', body)),
  sendFile: (id, file, { key, text }) => upload(`/api/crm/chats/${id}/files${qs({ name: file.name, type: file.type, key, text })}`, file),
  readChat: (id, done = false) => api(`/api/crm/chats/${id}/read`, json('POST', { done })),
  setChatMode: (id, mode) => api(`/api/crm/chats/${id}/mode`, json('POST', { mode })),
  chatLead: (id) => api(`/api/crm/chats/${id}/lead`, json('POST', {})),
  retryMessage: (id) => api(`/api/crm/messages/${id}/retry`, json('POST', {})),
  /** hide | unhide | delete */
  moderateComment: (id, action) => api(`/api/crm/messages/${id}/comment`, json('POST', { action })),
  templates: () => api('/api/crm/templates'),
  createTemplate: (body) => api('/api/crm/templates', json('POST', body)),
  updateTemplate: (id, body) => api(`/api/crm/templates/${id}`, json('PATCH', body)),
  deleteTemplate: (id) => api(`/api/crm/templates/${id}`, { method: 'DELETE' }),
  channels: () => api('/api/crm/channels'),
  connectTelegram: (token, confirm) => api('/api/crm/channels/telegram', json('POST', { token, confirm })),
  saveMetaApp: (body) => api('/api/crm/channels/instagram/app', json('PUT', body)),
  instagramLogin: () => api('/api/crm/channels/instagram/login', json('POST', { origin: window.location.origin })),
  updateChannel: (id, body) => api(`/api/crm/channels/${id}`, json('PATCH', body)),
  checkChannel: (id) => api(`/api/crm/channels/${id}/check`, json('POST', {})),
  disconnectChannel: (id) => api(`/api/crm/channels/${id}`, { method: 'DELETE' }),

  files: (leadId) => api(`/api/crm/leads/${leadId}/files`),
  uploadFile: (leadId, file) => upload(`/api/crm/leads/${leadId}/files${qs({ name: file.name, type: file.type })}`, file),
  /** The file itself, to show a photo or play a voice message. */
  fileBlob: async (id) => (await fetchFile(`/api/crm/files/${id}`)).blob(),
  downloadFile: (file) => download(`/api/crm/files/${file.id}`, file.name),
  deleteFile: (id) => api(`/api/crm/files/${id}`, { method: 'DELETE' }),

  // The CRM history of a student for the client card (contacts, deals, timeline)
  studentHistory: (studentId) => api(`/api/crm/students/${encodeURIComponent(studentId)}/history`),
  // CRM items for the notification centre — see server/src/routes/workday.js
  notifications: () => api('/api/notifications'),

  // «Звонки» — see server/src/routes/crm/telephony.js
  calls: (params) => api(`/api/crm/calls${qs(params)}`),
  callCounts: () => api('/api/crm/calls/counts'),
  callSummary: (params) => api(`/api/crm/calls/summary${qs(params)}`),
  liveCalls: () => api('/api/crm/calls/live'),
  callsSetup: () => api('/api/crm/calls/setup'),
  dial: (phone) => api('/api/crm/calls/dial', { method: 'POST', body: { phone } }),
  // { url } for <audio>; the sound itself needs the login token, so it is a blob
  callSound: (callId) => sound(`/api/crm/calls/${callId}/recording`),
  // by a line of a timeline; with the rule `calls` off the server gives a link instead
  callRecord: (activityId) => api(`/api/crm/activities/${activityId}/record`).catch((err) => {
    if (err.status !== 409) throw err
    return sound(`/api/crm/activities/${activityId}/recording`)
  }),
  syncCalls: () => api('/api/crm/calls/sync', { method: 'POST' }),

  // The phone in the browser and «Своя АТС» — see server/src/routes/crm/phone.js, phoneSetup.js
  phone: (states) => api(`/api/crm/phone${states ? '?states=1' : ''}`),
  phoneSession: () => api('/api/crm/phone/session', json('POST', {})),
  phoneCard: (phone) => api(`/api/crm/phone/card${qs({ phone })}`),
  callOutcome: (callId, body) => api(`/api/crm/phone/calls/${callId}/outcome`, json('POST', body)),
  listen: (callId, mode) => api(`/api/crm/calls/${callId}/listen`, json('POST', { mode })),
  pinCall: (callId, pinned) => api(`/api/crm/calls/${callId}/pin`, json('POST', { pinned })),
  pbxSetup: () => api('/api/crm/phone/setup'),
  savePbx: (body) => api('/api/crm/phone/setup', json('PATCH', body)),
  connectPbx: (url) => api('/api/crm/phone/setup/connect', json('POST', { url })),
  forgetPbx: () => api('/api/crm/phone/setup', { method: 'DELETE' }),
  pbxHealth: async () => { const h = await api('/api/crm/phone/setup/health'); return h?.error ? { ...h, error: inLanguage(h.error, 502) } : h },
  pbxSound: (slot) => sound(`/api/crm/phone/setup/sounds/${slot}`),
  putPbxSound: (slot, file) => upload(`/api/crm/phone/setup/sounds/${slot}`, file, 'PUT'),
  deletePbxSound: (slot) => api(`/api/crm/phone/setup/sounds/${slot}`, { method: 'DELETE' }),
}

async function upload(path, file, method = 'POST') {
  const res = await apiFetch(path, { method, headers: { 'Content-Type': 'application/octet-stream' }, body: file })
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(res.status, res.status === 413 ? tr('crm.err.file_big') : data?.error ? inLanguage(data.error, res.status) : tr('crm.err.upload'), data)
  return data
}

async function fetchFile(path) {
  const res = await apiFetch(path)
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw new ApiError(res.status, data?.error ? inLanguage(data.error, res.status) : tr('crm.err.download'), data)
  }
  return res
}

const sound = async (path) => ({ url: URL.createObjectURL(await (await fetchFile(path)).blob()) })

/** Fetch with the login token and hand the result to the browser as a file. */
async function download(path, filename) {
  const res = await fetchFile(path)
  const url = URL.createObjectURL(await res.blob())
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

/** Live CRM changes: calls onChange(evt) for each event on the given tables. */
export function watchCrm(tables, onChange) {
  const stops = tables.map(t => live.listenTable(t, onChange))
  return () => stops.forEach(stop => stop())
}

// ─── Display helpers shared by the CRM screens ─────────────────────────

const SOURCE_COLORS = {
  instagram: 'bg-pink-100 text-pink-700',
  instagram_comment: 'bg-pink-100 text-pink-700',
  telegram: 'bg-sky-100 text-sky-700',
  landing: 'bg-violet-100 text-violet-700',
  call: 'bg-amber-100 text-amber-700',
  manual: 'bg-slate-100 text-slate-600',
  amo: 'bg-blue-100 text-blue-700',
  return: 'bg-emerald-100 text-emerald-700',
}
export const SOURCES = Object.keys(SOURCE_COLORS)

export const sourceMeta = (source) => ({
  label: SOURCE_COLORS[source] ? tr(`crm.source.${source}`) : source || '—',
  color: SOURCE_COLORS[source] || 'bg-slate-100 text-slate-600',
})

/** Name of a stage, funnel or branch: the standard ones have an Uzbek name. */
/** A failure the server has kept as text, in the interface language. */
export const savedError = (message) => (currentLanguage() === 'uz' && errorUz(message)) || message || ''
export const dataName = (name) => (currentLanguage() === 'uz' && nameUz(name)) || name || ''

/** Text the server itself wrote into the timeline. */
/** A task in the interface language: only those the system sets have a pair. */
export const taskText = (text) => (currentLanguage() === 'uz' && taskTextUz(text)) || text || ''
export const systemText = (text) => (currentLanguage() === 'uz' && systemTextUz(text)) || text || ''

export function formatPhone(digits) {
  const d = String(digits || '').replace(/\D/g, '')
  if (d.length === 12 && d.startsWith('998')) {
    return `+998 ${d.slice(3, 5)} ${d.slice(5, 8)}-${d.slice(8, 10)}-${d.slice(10)}`
  }
  return digits || ''
}

export function formatSum(n) {
  return `${Number(n || 0).toLocaleString('ru-RU').replace(/,/g, ' ')} ${tr('crm.sum')}`
}

/** The rule `key` of the automation: its parameters while it is on, else null. */
export const ruleOf = (settings, key) => (settings?.automation?.[key]?.enabled ? settings.automation[key].params : null)

/** What a booking still lacks to become a sale; [] for other deals. */
export function bookingGaps(lead, stage) {
  if (stage?.code !== 'booking' || !lead.saleState) return []
  const { remaining, signed } = lead.saleState
  return [
    remaining > 0 && tr('crm.gap.money', { sum: formatSum(remaining) }),
    !signed && tr('crm.gap.contract'),
  ].filter(Boolean)
}

/** '2027-01-31' → '31.01.2027', or '31.01' with `short`. */
export const formatDay = (iso, short = false) => {
  const [y, m, d] = String(iso || '').slice(0, 10).split('-')
  return d ? (short ? `${d}.${m}` : `${d}.${m}.${y}`) : ''
}

/** "1 день", "4 дня", "11 дней". */
export function daysText(n) {
  const a = Math.abs(n) % 100
  const b = a % 10
  return tr(a > 10 && a < 20 ? 'crm.days.many' : b === 1 ? 'crm.days.one' : b > 1 && b < 5 ? 'crm.days.few' : 'crm.days.many', { n })
}

/** A deal the payment schedule moves: its stage and tasks are set by the server. */
export const isPostpay = (lead) => lead?.saleState?.kind === 'postpay'

const PAY_TONE = {
  overdue: 'bg-red-100 text-red-700', due_soon: 'bg-amber-100 text-amber-700', no_schedule: 'bg-amber-100 text-amber-700',
  paid: 'bg-emerald-100 text-emerald-700', on_schedule: 'bg-emerald-100 text-emerald-700',
}
/** The payment in a few words: { text, cls }. `s` — a deal's saleState or the payment card. */
export function payState(s, frozen = false) {
  if (frozen || s.frozenUntil) return { text: s.frozenUntil ? tr('crm.pay.frozen_until', { date: formatDay(s.frozenUntil, true) }) : tr('crm.pay.frozen'), cls: 'bg-slate-200 text-slate-700' }
  const date = formatDay(s.next?.date, true)
  const text = s.state === 'overdue' ? tr('crm.pay.overdue', { days: daysText(s.overdueDays) })
    : s.state === 'due_soon' ? tr('crm.pay.due_soon', { date })
      : s.state === 'on_schedule' ? tr('crm.pay.on_schedule', { date })
        : tr(`crm.pay.${s.state}`)
  return { text, cls: PAY_TONE[s.state] || 'bg-slate-200 text-slate-700' }
}

/** "5 мин", "3 ч", "2 дн" since an ISO date. */
export function ago(iso) {
  if (!iso) return ''
  return duration(Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000)))
}

/** "45 сек", "3 мин 20 сек", "2 ч 5 мин": the length of a call. */
export function secondsText(sec) {
  const s = Math.max(0, Math.round(sec || 0))
  const two = (a, an, b, bn) => tr(a, { n: an }) + (bn ? ` ${tr(b, { n: bn })}` : '')
  if (s < 60) return tr('crm.time.sec', { n: s })
  return s < 3600 ? two('crm.time.min', Math.floor(s / 60), 'crm.time.sec', s % 60)
    : two('crm.time.h', Math.floor(s / 3600), 'crm.time.min', Math.floor(s % 3600 / 60))
}

export function duration(min) {
  if (min < 60) return tr('crm.time.min', { n: min })
  const h = Math.round(min / 60)
  return h < 24 ? tr('crm.time.h', { n: h }) : tr('crm.time.d', { n: Math.round(h / 24) })
}

export function formatDateTime(iso) {
  if (!iso) return ''
  return new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
}

const dayStart = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate())

/** "сегодня, 18:00", "завтра, 10:00", "03.01, 10:00" */
export function formatDue(iso) {
  const d = new Date(iso)
  const days = Math.round((dayStart(d) - dayStart(new Date())) / 86400_000)
  const word = { '-1': 'yesterday', 0: 'today', 1: 'tomorrow' }[days]
  if (!word) return formatDateTime(iso)
  return `${tr(`crm.time.${word}`)}, ${d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`
}

/** 'overdue' | 'today' | 'later' — the only reasons for a colour. */
export function dueState(iso) {
  const d = new Date(iso)
  if (d < new Date()) return 'overdue'
  return +dayStart(d) === +dayStart(new Date()) ? 'today' : 'later'
}
export const DUE_TEXT = { overdue: 'text-red-600 font-medium', today: 'text-amber-700 font-medium', later: 'text-slate-500' }

/** <input type="datetime-local"> value of a Date, in local time. */
export const toInputTime = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)

/**
 * Where to write to a client until the CRM has its own chat: Telegram (by
 * username, else by phone) and Instagram; the channel they came from first.
 */
export function writeLinks(contact, source) {
  if (!contact) return []
  const links = []
  const tg = String(contact.telegramUsername || '').replace(/^@/, '')
  const phone = contact.phones?.[0]
  if (tg) links.push({ id: 'telegram', label: `Telegram · @${tg}`, href: `https://t.me/${encodeURIComponent(tg)}` })
  else if (phone) links.push({ id: 'telegram', label: tr('crm.write.tg_phone'), href: `https://t.me/+${phone}` })
  const ig = String(contact.instagram || '').replace(/^@|^https?:\/\/(www\.)?instagram\.com\/|[/?].*$/g, '')
  // a bare number is Instagram's internal id, there is no page behind it
  if (ig && !/^\d+$/.test(ig)) links.push({ id: 'instagram', label: `Instagram · @${ig}`, href: `https://www.instagram.com/${encodeURIComponent(ig)}/` })
  return String(source).startsWith('instagram') ? links.sort((a, b) => (a.id === 'instagram' ? -1 : 0) - (b.id === 'instagram' ? -1 : 0)) : links
}

const MAIN_FUNNELS = ['sales', 'postpay', 'return']
/**
 * The funnels to work in: once the school has the three standard ones, the
 * rest (all that amoCRM had) are out of sight. Their deals stay and open by
 * link, from a contact and from the settings. The funnel new requests land in
 * is never hidden.
 */
export function mainFunnels(pipelines) {
  if (!MAIN_FUNNELS.every(code => pipelines.some(p => p.code === code))) return pipelines
  return pipelines.filter(p => p.code || p.isDefault)
}
