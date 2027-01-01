// AI sales agent for Instagram chats that live in amoCRM (native Instagram
// integration). No amo widget is needed (a private integration would require
// a passport statement and waiving amo support), so the loop is:
//
//   amo webhook «Входящее сообщение добавлено»
//     ─▶ POST /api/ai/amo-agent?mode=webhook&tenantId=…&key=…
//     ↳ we reply 200 immediately (amo disables slow webhooks)
//     ↳ background: debounce bursts → OpenAI (+ tools) → amo actions
//     ↳ write the reply into the contact field «Ответ ИИ» (contactReplyFieldId;
//       legacy: lead field replyFieldId). Editing a lead that sits in
//       «Неразобранное» makes amo accept it, so the lead is left untouched
//       until it qualifies (phone given / open lesson booked) — see qualifyLead
//     ↳ POST /api/v2/salesbot/run → a plain Salesbot whose only step sends
//       {{contact.cf.<contactReplyFieldId>}} to the client
//
// Channels: Instagram Direct, Instagram comments and Telegram (including the
// bare «/start» a client sends by pressing Start in the bot). The channel is
// taken from the webhook's `origin` and changes the prompt (e.g. comment replies
// are public, so they stay short and invite the client to Direct).
//
// Follow-ups: when the client goes silent after a bot reply, the bot nudges
// them after cfg.followUpHours (e.g. "2, 20" → 2 h and 20 h after that reply).
// Due conversations carry followUpDueAt; runFollowUps() sends them. Vercel Hobby
// crons run only daily, so the sweep also runs (throttled) on every webhook and
// via ?mode=followups, which an external cron can hit every 15 minutes.
//
// Managers get a Telegram message on handoff, and on errors (throttled), since
// a failing bot is otherwise silent.
//
// The same agent also answers in the school's own chats, without amoCRM
// (crm/chatAgent.js): there it brings its own history, tools and sending, and
// takes from here one turn with the model (runAgentTurn) and the messages to
// managers. A channel answered from the CRM is left alone here, see servedByCrm.
//
// Conversation history is stored in Firestore: aiAgentConversations/{tenantId}__lead_{leadId}

import crypto from 'node:crypto'
import { waitUntil } from './runtime.js'
import { getDb, getPool, getTenantId, resolveAmo, resolveAiAgent, resolveTelegram, saveTenantIntegration } from './tenantConfig.js'
import { amoFetch } from './amoFetch.js'
import { createAmoClient } from './amoClient.js'
import { agentLessons, agentBook } from '../../crm/lessons.js'
import { isUuid } from '../../crm/leadQuery.js'
import { agentServes } from '../../crm/chats.js'
import { chatLog, chatLogItem, pauseChat } from '../../crm/chatLog.js'
import { crmContext } from '../../crm/access.js'

const HISTORY_LIMIT = 40          // messages kept in Firestore
const HISTORY_TO_MODEL = 20       // messages sent to the model
const MAX_TOOL_ROUNDS = 3
const OPENAI_TIMEOUT_MS = 40000
const DEBOUNCE_MS = 6000          // wait for the client to finish a burst of messages
const PROCESSED_IDS_LIMIT = 50    // amo may redeliver a webhook — dedupe by message id
const FOLLOWUP_BATCH = 10         // follow-ups per sweep, sent in parallel (function limit is 60 s)
const SWEEP_INTERVAL_MS = 5 * 60_000
const IG_WINDOW_MS = 23 * 3600_000 // Instagram allows business messages only 24 h after the client's last one
const WORK_HOURS = [9, 21]        // follow-ups only in the daytime, Tashkent time (UTC+5)
const ALERT_COOLDOWN_MS = 30 * 60_000
const CLOSED_STATUSES = ['142', '143'] // amo «Успешно реализовано» / «Закрыто и не реализовано»
const CATCHUP_BATCH = 10           // failed conversations answered per sweep, one after another
const CATCHUP_MAX_AGE_MS = 72 * 3600_000 // Telegram & co.: answer what failed in the last 3 days
const CATCHUP_SETTLE_MS = 60_000  // leave fresh messages to their own webhook (debounce)
const CATCHUP_BACKOFF_MS = [5, 10, 20, 40, 60].map(m => m * 60_000)

const TARIFF_LABELS = {
  standard: 'Стандарт', vip: 'VIP', premium: 'Премиум', individual: 'Индивидуальный', budget: 'Бюджет',
}
const REGION_LABELS = { tashkent: 'Ташкент', fergana: 'Фергана', samarkand: 'Самарканд', online: 'Онлайн' }

// ─── Knowledge from ERP ─────────────────────────────────────────────────
const fmtPrice = (v) => {
  const n = Number(String(v || '').replace(/\s/g, ''))
  return n ? n.toLocaleString('ru-RU').replace(/,/g, ' ') + ' сум' : ''
}

function describeCourse(c) {
  const lines = [`• ${c.name}${c.duration ? ` (${c.duration})` : ''}`]
  if (c.description) lines.push(`  ${String(c.description).slice(0, 400)}`)
  for (const [region, tariffs] of Object.entries(c.pricing || {})) {
    const prices = Object.entries(tariffs || {})
      .map(([key, t]) => {
        const price = fmtPrice(t?.full)
        if (!price) return null
        const label = t.label || TARIFF_LABELS[key] || key
        return `${label}: ${price}${t.monthly ? ' в месяц' : ''}${t.durationMonths ? `, ${t.durationMonths} мес.` : ''}`
      })
      .filter(Boolean)
    if (prices.length) lines.push(`  ${REGION_LABELS[region] || region} — ${prices.join('; ')}`)
  }
  return lines.join('\n')
}

async function loadErpContext(tenantId) {
  const db = getDb()
  if (!db || !tenantId) return { schoolName: '', courses: '', branches: '' }
  try {
    const [tenantSnap, coursesSnap, branchesSnap] = await Promise.all([
      db.collection('tenants').doc(tenantId).get(),
      db.collection('courses').where('tenantId', '==', tenantId).get(),
      db.collection('branches').where('tenantId', '==', tenantId).get(),
    ])
    return {
      schoolName: tenantSnap.exists ? (tenantSnap.data().name || '') : '',
      courses: coursesSnap.docs.map(d => describeCourse(d.data())).join('\n'),
      branches: branchesSnap.docs
        .map(d => d.data())
        .map(b => `• ${b.name}${b.address ? ` — ${b.address}` : ''}${b.phone ? `, тел. ${b.phone}` : ''}`)
        .join('\n'),
    }
  } catch (e) {
    console.warn('loadErpContext failed:', e.message)
    return { schoolName: '', courses: '', branches: '' }
  }
}

// ─── Channels ───────────────────────────────────────────────────────────
export const CHANNEL_LABELS = {
  instagram: 'Instagram Direct', comment: 'Комментарий Instagram', telegram: 'Telegram', other: 'Другой канал',
}

// amo puts the chat source into `origin` (e.g. "instagram_business", "telegram").
// No origin at all was treated as Instagram before channels existed — keep that.
export function detectChannel(origin) {
  const o = String(origin || '').toLowerCase()
  if (!o) return 'instagram'
  if (/telegram|^tg\b/.test(o)) return 'telegram'
  if (/insta/.test(o)) return /comment/.test(o) ? 'comment' : 'instagram'
  return 'other'
}

function channelIntro(channel, school) {
  if (channel === 'comment') return [
    `Ты — консультант ${school} и отвечаешь на комментарии под постами в Instagram.`,
    'Твой ответ публичный — его видят все. Пиши 1–2 коротких предложения: ответь по сути и пригласи написать в Direct, чтобы подобрать курс и записаться. Не проси телефон в комментариях.',
  ]
  if (channel === 'telegram') return [
    `Ты — консультант ${school} и отвечаешь клиентам в Telegram.`,
    'Если клиент только нажал «Старт» и ещё ничего не написал — коротко поздоровайся, представься и спроси, какое направление его интересует.',
  ]
  if (channel === 'other') return [`Ты — консультант ${school} и отвечаешь клиентам в мессенджере.`]
  return [`Ты — консультант ${school} и отвечаешь клиентам в Instagram Direct.`]
}

// What the model sees for a client message: voice messages arrive
// transcribed, photos are attached to the turn (see answerConversation)
const START_RE = /^\/start(\s|$)/i
export function clientText(text, m = {}) {
  if (m.voice && text) return `[Голосовое сообщение, расшифровка] ${text}`
  if (m.image) return text ? `[Фото] ${text}` : '[Клиент отправил фото без подписи]'
  if (!text) return '[Клиент отправил вложение без текста: видео, файл, стикер или голосовое, которое не удалось расшифровать]'
  if (START_RE.test(text)) return '[Клиент нажал «Старт» и ещё ничего не написал]'
  return text
}

// ─── Voice and photos ───────────────────────────────────────────────────
// amo's webhook carries the attachment's type and link. Voice messages are
// transcribed with OpenAI before they are stored; photos are downloaded at
// answer time and shown to the model (gpt-4o / gpt-4.1 see images).
const isAudio = (type) => /voice|audio/i.test(String(type || ''))
const isImage = (type) => /picture|image|photo/i.test(String(type || ''))
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const MAX_IMAGES_PER_TURN = 3

/** Downloads an attachment: as is, then with the amo token if amo wants it. */
async function downloadAttachment(link, amoCfg) {
  const get = (headers) => fetch(link, { headers, signal: AbortSignal.timeout(20_000) })
  let r = await get({})
  if ((r.status === 401 || r.status === 403) && amoCfg?.accessToken && /\.amocrm\.(ru|com)\//.test(link)) {
    r = await get({ Authorization: `Bearer ${amoCfg.accessToken}` })
  }
  if (!r.ok) throw new Error(`attachment ${r.status}`)
  const buf = Buffer.from(await r.arrayBuffer())
  if (buf.length > MAX_ATTACHMENT_BYTES) throw new Error('attachment too large')
  return { buf, type: (r.headers.get('content-type') || '').split(';')[0] }
}

/** Speech → text (Russian / Uzbek). Newer model first, whisper-1 as a fallback. */
export async function transcribeVoice(cfg, link, amoCfg, fileName = 'voice.ogg') {
  const { buf, type } = await downloadAttachment(link, amoCfg)
  return transcribe(cfg, { buf, type, fileName })
}

export async function transcribe(cfg, { buf, type, fileName }) {
  for (const model of ['gpt-4o-mini-transcribe', 'whisper-1']) {
    const form = new FormData()
    form.append('model', model)
    form.append('file', new Blob([buf], { type: type || 'audio/ogg' }), fileName || 'voice.ogg')
    form.append('prompt', 'Клиент пишет в учебный центр: курсы, цены, филиалы, запись на урок. Русский или узбекский язык.')
    const r = await fetch('https://api.openai.com/v1/audio/transcriptions', {
      method: 'POST', headers: { Authorization: `Bearer ${cfg.openaiKey}` }, body: form, signal: AbortSignal.timeout(60_000),
    })
    if (r.ok) return String((await r.json()).text || '').trim()
    if (r.status !== 400 && r.status !== 404) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 200)}`)
  }
  throw new Error('no transcription model available')
}

async function imageDataUrl(link, amoCfg) {
  const { buf, type } = await downloadAttachment(link, amoCfg)
  if (buf.length > 5 * 1024 * 1024) throw new Error('image too large')
  return `data:${/^image\//.test(type) ? type : 'image/jpeg'};base64,${buf.toString('base64')}`
}

function nowInTashkent(date = new Date()) {
  return date.toLocaleString('ru-RU', {
    timeZone: 'Asia/Tashkent', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit',
  })
}

/** The school's list of open lessons (CRM); null — it doesn't keep one, any time within the hours will do. */
async function openLessons(cfg) {
  if (!getPool()) return null
  return agentLessons(getPool(), cfg.tenantId || 'default').catch((e) => { console.warn('open lessons unavailable:', e.message); return null })
}

const lessonRules = (lessons) => (lessons.length ? [
  '- Открытый (пробный) урок проходит только по расписанию ниже. Предложи 1–2 подходящих варианта (курс, филиал, язык, время), узнай имя и телефон и вызови book_open_lesson с lesson_id выбранного урока. Другое время не предлагай. Не называй запись подтверждённой, пока book_open_lesson не вернул ok. lesson_id клиенту не показывай.',
  '  Ближайшие уроки со свободными местами:', ...lessons.map(l => `  • ${l}`),
].join('\n') : '- Сейчас нет открытых уроков со свободными местами. Не предлагай время сам: узнай имя, телефон и удобное время и вызови handoff_to_manager.')

async function buildSystemPrompt(cfg, channel, rules = []) {
  const erp = cfg.includeCourses ? await loadErpContext(cfg.tenantId || 'default') : { schoolName: '' }
  const school = erp.schoolName || 'нашей школы'
  const lessons = await openLessons(cfg)
  return [
    ...channelIntro(channel, school),
    '',
    'Правила:',
    '- Пиши коротко (1–4 предложения), живо и по-человечески, без markdown, списков со звёздочками и ссылок-заглушек.',
    '- Отвечай на языке клиента: русский или узбекский (латиница или кириллица — как пишет клиент).',
    '- Используй ТОЛЬКО факты из базы знаний и данных ниже. Если ответа нет — не выдумывай: скажи, что уточнишь у менеджера, и вызови handoff_to_manager.',
    '- Твоя цель — понять, какой курс интересен, в каком городе/формате удобно учиться, и получить имя и номер телефона для записи на консультацию или пробный урок.',
    '- Как только клиент сообщил имя или телефон — вызови save_contact. Когда понятно, что именно его интересует — вызови save_lead_info с кратким резюме.',
    lessons ? lessonRules(lessons) : `- Открытый (пробный) урок можно назначить на любой день с ${cfg.openLessonFrom} до ${cfg.openLessonTo} по ташкентскому времени. Предложи клиенту 1–2 ближайших удобных варианта с конкретной датой и временем (не в прошлом и не раньше чем через 2 часа от текущего времени), узнай имя и телефон и вызови book_open_lesson. Время вне этого интервала не предлагай и не принимай. Не называй запись подтверждённой, пока не вызвал book_open_lesson.`,
    `- Сейчас ${nowInTashkent()} (Ташкент).`,
    '- Вызывай handoff_to_manager, если клиент просит живого человека, жалуется, готов оплатить, спрашивает про индивидуальные условия/скидки сверх указанных или ты не уверен в ответе.',
    '- Не обещай скидки, сроки и условия, которых нет в базе знаний.',
    '- Голосовые сообщения клиента приходят тебе расшифрованными (пометка «Голосовое сообщение, расшифровка»); в расшифровке бывают ошибки — если смысл неясен, переспроси. Фото клиента ты видишь. Видео, файлы и стикеры не видишь — вежливо попроси написать вопрос текстом.',
    ...rules.map(x => `- ${x}`),
    cfg.systemPrompt ? `\nДополнительные инструкции школы:\n${cfg.systemPrompt}` : '',
    cfg.knowledge ? `\n## База знаний\n${cfg.knowledge}` : '',
    erp.courses ? `\n## Курсы и цены (из ERP)\n${erp.courses}` : '',
    erp.branches ? `\n## Филиалы\n${erp.branches}` : '',
  ].filter(s => s !== '').join('\n')
}

// ─── Tools exposed to the model ─────────────────────────────────────────
const TOOLS = [
  {
    type: 'function',
    function: {
      name: 'save_contact',
      description: 'Сохранить имя и/или телефон клиента в карточку контакта amoCRM.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Имя клиента' },
          phone: { type: 'string', description: 'Телефон в любом формате, например +998901234567' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'save_lead_info',
      description: 'Записать в сделку, что интересует клиента (примечание для менеджера).',
      parameters: {
        type: 'object',
        properties: {
          course: { type: 'string' },
          city_or_format: { type: 'string', description: 'Город/филиал или онлайн' },
          summary: { type: 'string', description: 'Краткое резюме диалога для менеджера' },
        },
        required: ['summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'book_open_lesson',
      description: 'Записать клиента на открытый (пробный) урок: заявка уходит менеджеру на подтверждение.',
      parameters: {
        type: 'object',
        properties: {
          lesson_id: { type: 'string', description: 'lesson_id урока из расписания открытых уроков, если оно есть в инструкции' },
          course: { type: 'string', description: 'Курс / направление' },
          date_time: { type: 'string', description: 'Дата и время урока, как договорились с клиентом' },
          branch_or_format: { type: 'string', description: 'Филиал или онлайн' },
          name: { type: 'string', description: 'Имя клиента' },
          phone: { type: 'string', description: 'Телефон клиента' },
        },
        required: ['date_time'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'handoff_to_manager',
      description: 'Передать диалог живому менеджеру. После этого бот перестаёт отвечать в этой сделке.',
      parameters: {
        type: 'object',
        properties: { reason: { type: 'string', description: 'Почему нужен менеджер' } },
        required: ['reason'],
      },
    },
  },
]

function normalizePhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '')
  if (!digits) return ''
  if (digits.length === 9) return '+998' + digits
  return '+' + digits
}

// amo accepts an unsorted lead as soon as anything on the lead changes, so the
// agent keeps chat leads in «Неразобранное» and moves them explicitly once they
// qualify. Target: given status, else cfg.qualifiedStatusId, else the first
// regular stage of the lead's own pipeline («Новая заявка»).
const pipelineCache = new Map()
async function pipelineStatuses(amo, pipelineId) {
  if (!pipelineCache.has(pipelineId)) {
    const p = await amo.get(`/api/v4/leads/pipelines/${pipelineId}`)
    pipelineCache.set(pipelineId, (p?._embedded?.statuses || []).sort((a, b) => a.sort - b.sort))
  }
  return pipelineCache.get(pipelineId)
}

async function qualifyLead(amo, cfg, leadId, reason, statusId) {
  const lead = await amo.get(`/api/v4/leads/${leadId}`)
  const statuses = await pipelineStatuses(amo, lead.pipeline_id)
  const current = statuses.find(s => s.id === lead.status_id)
  // A configured stage only applies inside its own pipeline (leads from other
  // channels may live elsewhere) — otherwise fall back to the first stage
  const inPipeline = (id) => statuses.some(s => s.id === Number(id))
  const configured = [statusId, cfg.qualifiedStatusId].find(id => id && inPipeline(id))
  if (statusId && !inPipeline(statusId)) statusId = undefined
  const target = Number(configured) ||
    statuses.find(s => s.type === 0 && s.id !== 142 && s.id !== 143)?.id
  if (!target || target === lead.status_id) return false
  // Accepted leads only ever move forward, and only to an explicitly configured stage
  if (current && current.type !== 1) {
    const targetSort = statuses.find(s => s.id === target)?.sort
    if (!statusId || [142, 143].includes(current.id) || targetSort == null || targetSort <= current.sort) return false
  }
  await amo.patch(`/api/v4/leads/${leadId}`, { status_id: target })
  await amo.post(`/api/v4/leads/${leadId}/notes`, [{
    note_type: 'common',
    params: { text: `🤖 ИИ-агент перевёл сделку на этап «${statuses.find(s => s.id === target)?.name || target}»: ${reason}.` },
  }])
  return true
}

async function saveContactFields(amo, contactId, name, phone) {
  const patch = {}
  if (name) patch.name = name
  if (phone) {
    const contact = await amo.get(`/api/v4/contacts/${contactId}`)
    const phoneField = (contact.custom_fields_values || []).find(f => f.field_code === 'PHONE')
    const existing = (phoneField?.values || []).map(v => ({ value: v.value, enum_code: v.enum_code || 'WORK' }))
    const has = existing.some(v => v.value.replace(/\D/g, '').endsWith(phone.replace(/\D/g, '').slice(-9)))
    if (!has) patch.custom_fields_values = [{ field_code: 'PHONE', values: [...existing, { value: phone, enum_code: 'WORK' }] }]
  }
  if (Object.keys(patch).length) await amo.patch(`/api/v4/contacts/${contactId}`, patch)
}

// Executes a tool call. In dry-run (test) mode nothing is written to amo.
async function executeTool(name, args, ctx) {
  if (ctx.tools) return ctx.tools[name] ? ctx.tools[name](args, ctx.state) : { ok: false, error: 'unknown tool' }
  const { amo, leadId, contactId, cfg, dryRun, state } = ctx
  const log = (text) => state.actions.push({ tool: name, args, text })

  if (name === 'save_contact') {
    const phone = normalizePhone(args.phone)
    log(`Контакт: ${[args.name, phone].filter(Boolean).join(', ') || '—'}`)
    if (dryRun || !contactId) return { ok: true }
    await saveContactFields(amo, contactId, args.name, phone)
    if (phone && leadId) await qualifyLead(amo, cfg, leadId, `получен телефон ${phone}`)
    return { ok: true }
  }

  if (name === 'book_open_lesson') {
    const phone = normalizePhone(args.phone)
    if (await openLessons(cfg)) {
      // the school's own list decides about the place
      if (!isUuid(args.lesson_id)) return { ok: false, error: 'Выбери урок из расписания и передай его lesson_id' }
      if (!phone) return { ok: false, error: 'Нужен телефон клиента' }
      if (!dryRun) {
        try {
          await agentBook(getPool(), cfg.tenantId || 'default', { lessonId: args.lesson_id, phone, name: args.name, channel: ctx.channel === 'comment' ? 'instagram_comment' : ctx.channel })
        } catch (e) {
          if (!e.statusCode) throw e
          return { ok: false, error: `${e.message}. Предложи другой урок` }
        }
      }
    }
    const details = [
      args.course && `Курс: ${args.course}`,
      `Когда: ${args.date_time || 'не указано'}`,
      args.branch_or_format && `Где: ${args.branch_or_format}`,
      (args.name || phone) && `Клиент: ${[args.name, phone].filter(Boolean).join(', ')}`,
    ].filter(Boolean)
    state.booking = { ...args, phone }
    log(`Записан на открытый урок\n${details.join('\n')}`)
    if (dryRun || !leadId) return { ok: true }
    if (contactId) await saveContactFields(amo, contactId, args.name, phone)
    await amo.post(`/api/v4/leads/${leadId}/notes`, [{
      note_type: 'common',
      params: { text: ['🤖 ИИ-агент записал клиента на открытый урок', ...details].join('\n') },
    }])
    await qualifyLead(amo, cfg, leadId, 'записан на открытый урок', cfg.openLessonStatusId)
    await amo.post('/api/v4/tasks', [{
      task_type_id: 1,
      text: `Подтвердить запись на открытый урок. ${details.join('. ')}`,
      complete_till: Math.floor(Date.now() / 1000) + 2 * 3600,
      entity_id: Number(leadId),
      entity_type: 'leads',
    }])
    return { ok: true }
  }

  if (name === 'save_lead_info') {
    const text = [
      '🤖 ИИ-агент:',
      args.course && `Курс: ${args.course}`,
      args.city_or_format && `Город/формат: ${args.city_or_format}`,
      args.summary,
    ].filter(Boolean).join('\n')
    log(text)
    if (dryRun || !leadId) return { ok: true }
    await amo.post(`/api/v4/leads/${leadId}/notes`, [{ note_type: 'common', params: { text } }])
    return { ok: true }
  }

  if (name === 'handoff_to_manager') {
    state.handoff = args.reason || 'Нужен менеджер'
    log(`Передано менеджеру: ${state.handoff}`)
    if (dryRun || !leadId) return { ok: true }
    const patch = { tags_to_add: [{ name: cfg.handoffTag }] }
    if (cfg.handoffStatusId) patch.status_id = Number(cfg.handoffStatusId)
    await amo.patch(`/api/v4/leads/${leadId}`, patch)
    await amo.post(`/api/v4/leads/${leadId}/notes`, [{
      note_type: 'common',
      params: { text: `🤖 ИИ-агент передал диалог менеджеру.\nПричина: ${state.handoff}` },
    }])
    return { ok: true }
  }

  return { ok: false, error: 'unknown tool' }
}

// ─── OpenAI ─────────────────────────────────────────────────────────────
// Reasoning models (o1/o3/o4…, gpt-5…) refuse max_tokens and a custom
// temperature; the gpt-4o / gpt-4.1 family takes both.
export function samplingParams(model) {
  return /^(o\d|gpt-5)/i.test(String(model || ''))
    ? { max_completion_tokens: 2000 }
    : { temperature: 0.4, max_tokens: 600 }
}

async function callOpenAI(cfg, messages) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), OPENAI_TIMEOUT_MS)
  try {
    const r = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      signal: ctrl.signal,
      headers: { Authorization: `Bearer ${cfg.openaiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: cfg.model, messages, tools: TOOLS, ...samplingParams(cfg.model) }),
    })
    if (!r.ok) throw new Error(`OpenAI ${r.status}: ${(await r.text()).slice(0, 300)}`)
    return await r.json()
  } finally {
    clearTimeout(timer)
  }
}

/**
 * One agent turn: history + new client message → reply text (+ amo actions).
 * Returns { reply, actions, handoff, usage }.
 * ctx.tools: the tools done another way — { name: (args, state) => result }.
 */
export async function runAgentTurn({ cfg, history, message, images = [], followUp, lateHours, channel = 'instagram', rules, ctx }) {
  const system = await buildSystemPrompt(cfg, channel, rules)
  const messages = [
    { role: 'system', content: system },
    ...history.slice(-HISTORY_TO_MODEL).map(m => ({ role: m.role, content: m.role === 'user' ? clientText(m.text, m) : m.text })),
    followUp
      ? { role: 'system', content: followUpInstruction(followUp) }
      : {
          role: 'user',
          content: images.length
            ? [{ type: 'text', text: message }, ...images.map(url => ({ type: 'image_url', image_url: { url } }))]
            : message,
        },
    // a reply that failed earlier (e.g. amoCRM was unreachable) and is sent now
    ...(lateHours ? [{ role: 'system', content: lateInstruction(lateHours) }] : []),
  ]
  const state = { actions: [], handoff: null }
  const usage = { prompt: 0, completion: 0 }
  let reply = ''

  for (let round = 0; round <= MAX_TOOL_ROUNDS; round++) {
    const data = await callOpenAI(cfg, messages)
    usage.prompt += data.usage?.prompt_tokens || 0
    usage.completion += data.usage?.completion_tokens || 0
    const msg = data.choices?.[0]?.message
    if (!msg) break
    if (!msg.tool_calls?.length || round === MAX_TOOL_ROUNDS) {
      reply = (msg.content || '').trim()
      break
    }
    messages.push(msg)
    for (const call of msg.tool_calls) {
      let result
      try {
        const args = JSON.parse(call.function.arguments || '{}')
        result = await executeTool(call.function.name, args, { ...ctx, cfg, state, channel })
      } catch (e) {
        console.warn('AI agent tool failed:', call.function.name, e.message)
        result = { ok: false, error: e.message }
      }
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
    }
  }

  return { reply, actions: state.actions, handoff: state.handoff, booking: state.booking || null, usage }
}

function lateInstruction(hours) {
  const ago = hours < 1 ? 'меньше часа' : `примерно ${Math.round(hours)} ч`
  return `Клиент написал ${ago} назад, но из-за технического сбоя ответ не ушёл. Начни с короткого извинения за задержку (одна фраза, без подробностей о сбое) и ответь по существу.`
}

function followUpInstruction({ hours, number, total }) {
  return [
    `Клиент не отвечает на твоё последнее сообщение уже примерно ${hours} ч. Это напоминание №${number} из ${total}.`,
    'Напиши одно короткое ненавязчивое сообщение (1–2 предложения), которое мягко возвращает к разговору:',
    'напомни, о чём шла речь, и задай простой вопрос, на который легко ответить. Не повторяй прошлые сообщения дословно и не дави.',
    number === total ? 'Это последнее напоминание — можно добавить, что ты на связи, если вопрос станет актуальным.' : '',
  ].filter(Boolean).join('\n')
}

// ─── Conversation storage ───────────────────────────────────────────────
function convRef(tenantId, key) {
  const db = getDb()
  return db ? db.collection('aiAgentConversations').doc(`${tenantId || 'default'}__${key}`) : null
}

async function loadConversation(ref) {
  if (!ref) return null
  const snap = await ref.get()
  return snap.exists ? snap.data() : null
}

// ─── Webhook from amo ───────────────────────────────────────────────────
// amo posts application/x-www-form-urlencoded; depending on the parser keys
// arrive flat ("message[add][0][text]") or nested. Support both.
function formField(body, path) {
  const flat = path[0] + path.slice(1).map(k => `[${k}]`).join('')
  if (body && body[flat] !== undefined) return body[flat]
  return path.reduce((o, k) => (o == null ? undefined : o[k]), body)
}

export function parseIncomingMessages(body) {
  const out = []
  for (let i = 0; i < 20; i++) {
    const f = (...k) => formField(body, ['message', 'add', String(i), ...k])
    if (f('id') === undefined && f('text') === undefined) break
    const entityType = String(f('entity_type') ?? f('element_type') ?? '')
    out.push({
      id: String(f('id') ?? ''),
      text: String(f('text') ?? '').trim(),
      type: String(f('type') ?? 'incoming'),
      origin: String(f('origin') ?? ''),
      leadId: (entityType === 'lead' || entityType === '2') ? String(f('entity_id') ?? f('element_id') ?? '') : '',
      contactId: String(f('contact_id') ?? ''),
      authorName: String(f('author', 'name') ?? ''),
      attachmentType: String(f('attachment', 'type') ?? ''),
      attachmentLink: String(f('attachment', 'link') ?? ''),
      attachmentName: String(f('attachment', 'file_name') ?? ''),
    })
  }
  return out
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms))

// Reply goes into a contact field so the lead itself isn't touched (see header).
// The lead field is only a fallback for setups without the contact field.
async function sendReply(amo, cfg, { leadId, contactId }, reply) {
  if (cfg.contactReplyFieldId) {
    let cid = contactId
    if (!cid) {
      const lead = await amo.get(`/api/v4/leads/${leadId}?with=contacts`)
      const contacts = lead?._embedded?.contacts || []
      cid = (contacts.find(c => c.is_main) || contacts[0])?.id
    }
    if (!cid) throw new Error(`У сделки ${leadId} нет контакта для поля «Ответ ИИ»`)
    await amo.patch(`/api/v4/contacts/${cid}`, {
      custom_fields_values: [{ field_id: Number(cfg.contactReplyFieldId), values: [{ value: reply }] }],
    })
  } else {
    await amo.patch(`/api/v4/leads/${leadId}`, {
      custom_fields_values: [{ field_id: Number(cfg.replyFieldId), values: [{ value: reply }] }],
    })
  }
  await amo.post('/api/v2/salesbot/run', [{ bot_id: Number(cfg.salesbotId), entity_id: Number(leadId), entity_type: 2 }])
}

const replyConfigured = (cfg) => !!((cfg.contactReplyFieldId || cfg.replyFieldId) && cfg.salesbotId)

const leadTags = (lead) => (lead?._embedded?.tags || []).map(t => t.name)

export async function processIncomingMessage({ cfg, amoCfg, msg, debounceMs = DEBOUNCE_MS }) {
  const db = getDb()
  const ref = convRef(cfg.tenantId, `lead_${msg.leadId}`)
  if (!db || !ref) return
  const now = new Date().toISOString()
  const amo = createAmoClient(amoCfg)
  const channel = detectChannel(msg.origin)

  // Test mode: only leads tagged with testTag are handled; others aren't even logged.
  // If amo can't be asked, keep the message anyway so the catch-up sweep answers it later.
  let testCheckError = null
  if (cfg.testMode) {
    try {
      const lead = await amo.get(`/api/v4/leads/${msg.leadId}`)
      if (!leadTags(lead).includes(cfg.testTag)) return
    } catch (e) {
      console.warn('AI agent test-mode lead check failed:', e.message)
      testCheckError = e
    }
  }

  // Voice message → text before it's stored, so history and the log read it too
  let voice = false
  if (!msg.text && isAudio(msg.attachmentType) && msg.attachmentLink && cfg.openaiKey) {
    try {
      const text = await transcribeVoice(cfg, msg.attachmentLink, amoCfg, msg.attachmentName)
      if (text) { msg.text = text; voice = true }
    } catch (e) {
      console.warn('AI agent: voice transcription failed:', e.message)
    }
  }
  const image = isImage(msg.attachmentType) && msg.attachmentLink ? msg.attachmentLink : null

  // 1. Record the message (transaction: several webhooks may land at once)
  const fresh = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const conv = snap.exists ? snap.data() : { messages: [], replies: 0, createdAt: now }
    const processed = conv.processedIds || []
    if (msg.id && processed.includes(msg.id)) return false
    tx.set(ref, {
      ...conv,
      tenantId: cfg.tenantId || 'default',
      leadId: msg.leadId,
      contactId: msg.contactId || conv.contactId || null,
      contactName: msg.authorName || conv.contactName || null,
      origin: msg.origin || conv.origin || null,
      channel,
      messages: [...(conv.messages || []), {
        role: 'user', text: msg.text, at: now, id: msg.id, ...(voice && { voice: true }), ...(image && { image }),
      }].slice(-HISTORY_LIMIT),
      processedIds: [...processed, msg.id].filter(Boolean).slice(-PROCESSED_IDS_LIMIT),
      followUpsSent: 0,
      followUpDueAt: null,
      // this message's own turn answers everything unanswered: no catch-up meanwhile
      lastError: testCheckError ? String(testCheckError.message).slice(0, 500) : null,
      retryCount: 0,
      nextRetryAt: null,
      updatedAt: now,
    })
    return true
  })
  if (!fresh) return
  if (testCheckError) {
    await alertError(cfg, amoCfg, msg.leadId, testCheckError)
    return
  }

  // 2. Debounce: only the newest message of a burst triggers a reply
  if (debounceMs) await sleep(debounceMs)
  const conv = await loadConversation(ref)
  if ((conv?.messages || []).at(-1)?.id !== msg.id) return

  await answerConversation({ cfg, amoCfg, amo, ref, conv, leadId: msg.leadId, contactId: msg.contactId, channel })
}

/**
 * Answers the unanswered tail of client messages in a conversation and
 * stores the reply. Returns 'sent' or why nothing was sent; on an error
 * records lastError (the catch-up sweep retries it), alerts and returns 'error'.
 * lateHours: the reply is a catch-up for a failed one (the model apologizes).
 */
async function answerConversation({ cfg, amoCfg, amo, ref, conv, leadId, contactId, channel, lateHours, checkTestTag }) {
  const db = getDb()
  const messages = conv?.messages || []
  try {
    // 3. Stop conditions: handed off / paused, reply cap, pause tag or handoff stage in amo
    if (conv.paused || (conv.replies || 0) - (conv.resumedAtReplies || 0) >= cfg.maxRepliesPerLead) return 'paused'
    const lead = await amo.get(`/api/v4/leads/${leadId}`)
    const tags = leadTags(lead)
    if (checkTestTag && cfg.testMode && !tags.includes(cfg.testTag)) return 'test mode'
    if (tags.includes(cfg.pauseTag) || tags.includes(cfg.handoffTag)) return 'paused in amo'
    if (cfg.handoffStatusId && String(lead?.status_id) === String(cfg.handoffStatusId)) return 'at manager stage'

    // 4. Unanswered tail of user messages = this turn's input
    let split = messages.length
    while (split > 0 && messages[split - 1].role === 'user') split--
    const history = messages.slice(0, split)
    const tail = messages.slice(split)
    const message = tail.map(m => clientText(m.text, m)).join('\n')
    if (!message) return 'nothing to answer'
    const images = (await Promise.all(tail.filter(m => m.image).slice(-MAX_IMAGES_PER_TURN)
      .map(m => imageDataUrl(m.image, amoCfg).catch((e) => { console.warn('AI agent: photo download failed:', e.message); return null }))))
      .filter(Boolean)

    const result = await runAgentTurn({
      cfg, history, message, images, channel, lateHours,
      ctx: { amo, leadId, contactId, dryRun: false },
    })
    if (result.reply) await sendReply(amo, cfg, { leadId, contactId }, result.reply)

    // 5. Persist the answer (merge: new user messages may have arrived meanwhile)
    const replyAt = new Date().toISOString()
    const awaitingClient = !!result.reply && !result.handoff
    const saved = await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref)
      const cur = snap.data() || {}
      const next = {
        ...cur,
        messages: result.reply
          ? [...(cur.messages || []), { role: 'assistant', text: result.reply, at: replyAt, actions: result.actions, ...(lateHours && { late: true }) }].slice(-HISTORY_LIMIT)
          : (cur.messages || []),
        followUpBaseAt: awaitingClient ? replyAt : null,
        followUpDueAt: awaitingClient && followUpsAllowed(cfg, channel) ? followUpDueAt(cfg, replyAt, 0) : null,
        replies: (cur.replies || 0) + (result.reply ? 1 : 0),
        paused: !!(cur.paused || result.handoff),
        handoffReason: result.handoff || cur.handoffReason || null,
        promptTokens: (cur.promptTokens || 0) + result.usage.prompt,
        completionTokens: (cur.completionTokens || 0) + result.usage.completion,
        lastError: null,
        retryCount: 0,
        nextRetryAt: null,
        updatedAt: new Date().toISOString(),
      }
      tx.set(ref, next)
      return next
    })
    if (result.handoff) await notifyHandoff(cfg, amoCfg, saved, result.handoff)
    if (result.booking) await notifyBooking(cfg, amoCfg, saved, result.booking)
    return result.reply ? 'sent' : 'empty reply'
  } catch (e) {
    console.error('AI agent error:', e)
    try { await ref.set({ lastError: String(e.message).slice(0, 500), updatedAt: new Date().toISOString() }, { merge: true }) } catch {}
    await alertError(cfg, amoCfg, leadId, e)
    return 'error'
  }
}

// ─── Catch-up: answer the clients a failed turn left without a reply ────
// A conversation is due when its last message is the client's and the turn
// failed (lastError), e.g. while amoCRM blocked the server. Each attempt is
// claimed and backs off (5 → 60 min), until the client's message is too old
// to answer: Instagram allows replies only within 24 h of it.
const catchUpMaxAge = (channel) => (channel === 'instagram' || channel === 'comment') ? IG_WINDOW_MS : CATCHUP_MAX_AGE_MS

function catchUpDue(c, nowMs = Date.now()) {
  const last = (c?.messages || []).at(-1)
  if (!c?.lastError || c.paused || last?.role !== 'user' || !last.at) return false
  const age = nowMs - Date.parse(last.at)
  if (age < CATCHUP_SETTLE_MS || age > catchUpMaxAge(c.channel || detectChannel(c.origin))) return false
  return !c.nextRetryAt || Date.parse(c.nextRetryAt) <= nowMs
}

async function catchUpConversation(ref, cfg, amoCfg) {
  const db = getDb()
  const conv = await db.runTransaction(async (tx) => {
    const c = (await tx.get(ref)).data()
    if (!catchUpDue(c)) return null
    const retryCount = (c.retryCount || 0) + 1
    const backoff = CATCHUP_BACKOFF_MS[Math.min(retryCount - 1, CATCHUP_BACKOFF_MS.length - 1)]
    tx.set(ref, { retryCount, nextRetryAt: new Date(Date.now() + backoff).toISOString() }, { merge: true })
    return c
  })
  if (!conv) return 'claimed elsewhere'
  const channel = conv.channel || detectChannel(conv.origin)
  if (!cfg.enabled || !cfg.openaiKey || !replyConfigured(cfg) || !amoCfg.subdomain || !amoCfg.accessToken) return 'agent not configured'
  if (!cfg[CHANNEL_SETTING[channel]] || await servedByCrm(cfg.tenantId, channel)) return 'channel off'

  const firstUnanswered = [...conv.messages].reverse().find((m, i, arr) => arr[i + 1]?.role !== 'user') || conv.messages.at(-1)
  const lateHours = (Date.now() - Date.parse(firstUnanswered.at)) / 3600_000
  const outcome = await answerConversation({
    cfg, amoCfg, amo: createAmoClient(amoCfg), ref, conv, channel,
    leadId: conv.leadId, contactId: conv.contactId, lateHours, checkTestTag: true,
  })
  // skipped for good (paused, test mode…): leave the catch-up queue
  if (!['sent', 'empty reply', 'error'].includes(outcome)) {
    await ref.set({ lastError: null, nextRetryAt: null }, { merge: true })
  }
  return outcome
}

/** Answers failed conversations of all tenants (oldest first). Safe to run concurrently. */
export async function runCatchUp() {
  const db = getDb()
  if (!db) return { due: 0, results: {} }
  const snap = await db.collection('aiAgentConversations').where('lastError', '!=', null).get()
  const due = snap.docs
    .filter(d => catchUpDue(d.data()))
    .sort((a, b) => String(a.data().messages.at(-1).at).localeCompare(String(b.data().messages.at(-1).at)))
    .slice(0, CATCHUP_BATCH)
  const configs = {}
  const results = {}
  // one by one: gentle on amoCRM, and a blocked amo fails each in no time
  for (const doc of due) {
    const tenantId = doc.data().tenantId || 'default'
    configs[tenantId] ||= Promise.all([resolveAiAgent(tenantReq(tenantId)), resolveAmo(tenantReq(tenantId))])
    const [cfg, amoCfg] = await configs[tenantId]
    let outcome
    try { outcome = await catchUpConversation(doc.ref, cfg, amoCfg) } catch (e) {
      console.error('AI agent catch-up failed:', e)
      outcome = 'error'
    }
    results[outcome] = (results[outcome] || 0) + 1
  }
  return { due: due.length, results }
}

// ─── Telegram notifications for managers ────────────────────────────────
export const esc = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
export const tenantReq = (tenantId) => ({ query: { tenantId: tenantId || 'default' } })
// `where`: the amoCRM config, or { crmLink } for a chat of our own CRM
const leadLink = (where, leadId) => where?.crmLink
  ? `<a href="${esc(where.crmLink)}">Открыть чат в CRM</a>`
  : amoLink(where, leadId)
const amoLink = (amoCfg, leadId) => amoCfg?.subdomain && leadId
  ? `<a href="https://${amoCfg.subdomain}.amocrm.ru/leads/detail/${leadId}">Открыть сделку #${leadId}</a>`
  : (leadId ? `Сделка #${leadId}` : '')

// Managers' chat: cfg.notifyChatId, else the main (Tashkent) chat from the Telegram integration.
// `to` sends elsewhere (bot errors go to cfg.errorChatId when it's set).
async function sendManagerMessage(cfg, text, to) {
  const tg = await resolveTelegram(tenantReq(cfg.tenantId))
  const chatId = to || cfg.notifyChatId || tg.chats.tashkent
  if (!tg.botToken || !chatId) throw new Error('Не настроен Telegram-бот или чат для уведомлений')
  const r = await fetch(`https://api.telegram.org/bot${tg.botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true }),
  })
  if (!r.ok) throw new Error(`Telegram ${r.status}: ${(await r.text()).slice(0, 200)}`)
}

export async function notifyHandoff(cfg, amoCfg, conv, reason) {
  if (!cfg.notifyHandoff) return
  const actions = (conv.messages || []).flatMap(m => m.actions || [])
  const phone = actions.filter(a => a.tool === 'save_contact' && a.args?.phone).map(a => normalizePhone(a.args.phone)).at(-1)
  const name = actions.filter(a => a.tool === 'save_contact' && a.args?.name).map(a => a.args.name).at(-1) || conv.contactName
  const info = actions.filter(a => a.tool === 'save_lead_info').at(-1)?.args || {}
  const lastClient = (conv.messages || []).filter(m => m.role === 'user').at(-1)
  const text = [
    '🙋 <b>Клиент ждёт менеджера</b>',
    `Клиент: ${esc([name, phone].filter(Boolean).join(' · ') || 'без имени')}`,
    `Канал: ${esc(CHANNEL_LABELS[conv.channel] || CHANNEL_LABELS.instagram)}`,
    `Причина: ${esc(reason)}`,
    (info.course || info.city_or_format) && `Интерес: ${esc([info.course, info.city_or_format].filter(Boolean).join(', '))}`,
    lastClient?.text && `Последнее сообщение: «${esc(String(lastClient.text).slice(0, 200))}»`,
    leadLink(amoCfg, conv.leadId),
  ].filter(Boolean).join('\n')
  try { await sendManagerMessage(cfg, text) } catch (e) { console.warn('AI agent handoff notify failed:', e.message) }
}

export async function notifyBooking(cfg, amoCfg, conv, b) {
  if (!cfg.notifyHandoff) return
  const text = [
    '📅 <b>Запись на открытый урок</b>',
    `Клиент: ${esc([b.name || conv.contactName, b.phone].filter(Boolean).join(' · ') || 'без имени')}`,
    b.course && `Курс: ${esc(b.course)}`,
    `Когда: ${esc(b.date_time || 'не указано')}`,
    b.branch_or_format && `Где: ${esc(b.branch_or_format)}`,
    `Канал: ${esc(CHANNEL_LABELS[conv.channel] || CHANNEL_LABELS.instagram)}`,
    `Подтвердите запись с клиентом — ${amoCfg?.crmLink ? 'она уже в CRM' : 'задача уже поставлена в amoCRM'}.`,
    leadLink(amoCfg, conv.leadId),
  ].filter(Boolean).join('\n')
  try { await sendManagerMessage(cfg, text) } catch (e) { console.warn('AI agent booking notify failed:', e.message) }
}

function explainError(message) {
  const m = String(message || '')
  if (/OpenAI 401/.test(m)) return 'Неверный OpenAI API key.'
  if (/OpenAI 429/.test(m) && /quota|billing/i.test(m)) return 'Закончились деньги на балансе OpenAI.'
  if (/OpenAI 429/.test(m)) return 'OpenAI временно ограничил число запросов.'
  if (/OpenAI 5\d\d|abort/i.test(m)) return 'OpenAI не ответил — вероятно, временный сбой.'
  if (/amoCRM .*→ 401/.test(m)) return 'Токен amoCRM истёк и не обновился — переподключите amoCRM в «Интеграциях».'
  // nginx's HTML page instead of amo's JSON: amo blocked the integration's token for too many requests
  if (/amoCRM .*→ 403/.test(m) && /заблокировал|<html|nginx/i.test(m)) {
    return 'amoCRM заблокировал доступ к API для интеграции (ключа доступа), через которую работает бот, — за слишком частые запросы. Нужен новый ключ: создайте в amoCRM новую интеграцию с долгосрочным токеном и вставьте его в «Интеграции» → amoCRM, или попросите поддержку amoCRM снять блокировку.'
  }
  if (/amoCRM .*→ 429/.test(m)) return 'amoCRM ограничил число запросов — бот ответит, когда лимит освободится.'
  if (/amoCRM timeout/.test(m)) return 'amoCRM не ответил вовремя — вероятно, временный сбой.'
  if (/amoCRM .*→ 40[034]/.test(m)) return 'amoCRM отклонил запрос — проверьте ID поля «Ответ ИИ» и ID Salesbot.'
  return 'Неизвестная ошибка.'
}

// At most one alert per tenant per ALERT_COOLDOWN_MS, so an outage doesn't flood the chat.
export async function alertError(cfg, amoCfg, leadId, err) {
  if (!cfg.notifyErrors) return
  const db = getDb()
  if (!db) return
  try {
    const ref = db.collection('aiAgentAlerts').doc(cfg.tenantId || 'default')
    const due = await db.runTransaction(async (tx) => {
      const last = (await tx.get(ref)).data()?.lastAlertAt
      if (last && Date.now() - Date.parse(last) < ALERT_COOLDOWN_MS) return false
      tx.set(ref, { lastAlertAt: new Date().toISOString(), lastError: String(err?.message).slice(0, 500) }, { merge: true })
      return true
    })
    if (!due) return
    await sendManagerMessage(cfg, [
      '⚠️ <b>ИИ-агент не смог ответить клиенту</b>',
      esc(explainError(err?.message)),
      leadLink(amoCfg, leadId),
      `<code>${esc(String(err?.message).slice(0, 300))}</code>`,
      'Пока ошибка не исправлена, бот молчит. Следующее уведомление — не раньше чем через 30 минут.',
    ].filter(Boolean).join('\n'), cfg.errorChatId)
  } catch (e) {
    console.warn('AI agent error alert failed:', e.message)
  }
}

// ─── Self-check ─────────────────────────────────────────────────────────
// Once a day (and after a restart) the server checks what the agent needs —
// the amoCRM key, its expiry, OpenAI and the model — and tells the error
// chat before a client runs into it. Nothing is sent while all is well.

const TOKEN_WARN_DAYS = [14, 7, 3, 2, 1]

/** Expiry of an amoCRM long-lived token (a JWT) in ms, or null. */
export function tokenExpiresAt(token) {
  try {
    const part = String(token || '').split('.')[1]
    const { exp } = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return exp ? exp * 1000 : null
  } catch {
    return null
  }
}

const fmtDate = (ms) => new Date(ms).toLocaleDateString('ru-RU', { timeZone: 'Asia/Tashkent', day: 'numeric', month: 'long', year: 'numeric' })

/**
 * { problems: [...], warnings: [...] } for one school, or null when its agent
 * is off. Problems stop the bot now; warnings are about to (key expiry).
 */
export async function checkAgentHealth(tenantId, now = Date.now()) {
  const req = tenantReq(tenantId)
  const [cfg, amoCfg] = await Promise.all([resolveAiAgent(req), resolveAmo(req)])
  if (!cfg.enabled) return null
  const problems = []
  const warnings = []

  if (!(await needsAmo(cfg))) {
    // everything is answered from the CRM
  } else if (!amoCfg.subdomain || !amoCfg.accessToken) {
    problems.push('amoCRM не подключён: нет субдомена или ключа доступа.')
  } else {
    try {
      const r = await amoFetch(`https://${amoCfg.subdomain}.amocrm.ru/api/v4/account`,
        { headers: { Authorization: `Bearer ${amoCfg.accessToken}` } }, { priority: 'high', timeoutMs: 20_000 })
      if (r.status !== 200) {
        const text = await r.text().catch(() => '')
        problems.push(`amoCRM: ${explainError(`amoCRM GET /account → ${r.status}: ${text}`)} (ответ ${r.status})`)
      }
    } catch (e) {
      problems.push(`amoCRM: ${explainError(e.message)}`)
    }
    const exp = tokenExpiresAt(amoCfg.accessToken)
    if (exp) {
      const days = Math.ceil((exp - now) / 86_400_000)
      if (days <= 0) problems.push(`Ключ amoCRM истёк ${fmtDate(exp)}. Выпустите новый долгосрочный токен в интеграции amoCRM и вставьте его в «Интеграции → amoCRM».`)
      else if (days <= TOKEN_WARN_DAYS[0]) warnings.push(`Ключ amoCRM перестанет работать ${fmtDate(exp)} — через ${days} дн. Выпустите новый долгосрочный токен в интеграции amoCRM и вставьте его в «Интеграции → amoCRM».`)
    }
  }

  if (!cfg.openaiKey) {
    problems.push('Не указан ключ OpenAI.')
  } else {
    try {
      const r = await fetch(`https://api.openai.com/v1/models/${encodeURIComponent(cfg.model)}`, {
        headers: { Authorization: `Bearer ${cfg.openaiKey}` }, signal: AbortSignal.timeout(20_000),
      })
      if (r.status === 404) problems.push(`OpenAI: модели «${cfg.model}» нет — выберите другую в настройках ИИ-агента.`)
      else if (r.status !== 200) problems.push(`OpenAI: ${explainError(`OpenAI ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`)}`)
    } catch (e) {
      problems.push(`OpenAI не отвечает: ${e.message}`)
    }
  }
  return { problems, warnings }
}

/**
 * Checks every school whose agent is on and writes to its error chat.
 * warnings: also send key-expiry reminders (the daily run, on reminder days).
 */
export async function runAgentHealthChecks({ warnings: withWarnings = true, now = Date.now() } = {}) {
  const pool = getPool()
  if (!pool) return []
  const { rows } = await pool.query(
    `SELECT id FROM tenant_integrations WHERE (data->'aiAgent'->>'enabled') = 'true'`)
  const out = []
  for (const { id } of rows) {
    try {
      const h = await checkAgentHealth(id, now)
      if (!h) continue
      const amoCfg = await resolveAmo(tenantReq(id))
      const exp = tokenExpiresAt(amoCfg.accessToken)
      const days = exp ? Math.ceil((exp - now) / 86_400_000) : null
      const remind = withWarnings && h.warnings.length && TOKEN_WARN_DAYS.includes(days)
      out.push({ tenantId: id, ...h })
      if (!h.problems.length && !remind) continue
      const cfg = await resolveAiAgent(tenantReq(id))
      await sendManagerMessage(cfg, [
        h.problems.length ? '🩺 <b>Проверка ИИ-агента: бот не сможет отвечать клиентам</b>' : '🩺 <b>Проверка ИИ-агента: скоро нужно действие</b>',
        ...h.problems.map(p => `• ${esc(p)}`),
        ...(remind || h.problems.length ? h.warnings.map(w => `• ${esc(w)}`) : []),
      ].join('\n'), cfg.errorChatId)
    } catch (e) {
      console.error('AI agent health check failed:', id, e.message)
    }
  }
  return out
}

// ─── Follow-ups ─────────────────────────────────────────────────────────
export function parseFollowUpHours(raw) {
  return String(raw ?? '').split(/[,;\s]+/).map(Number).filter(n => n > 0 && n <= 168).slice(0, 3)
}

// Comments are public, so they never get nudges
export const followUpsAllowed = (cfg, channel) => cfg.followUpEnabled && channel !== 'comment' && parseFollowUpHours(cfg.followUpHours).length > 0

export function followUpDueAt(cfg, baseAt, sent) {
  const hours = parseFollowUpHours(cfg.followUpHours)
  return sent < hours.length ? new Date(Date.parse(baseAt) + hours[sent] * 3600_000).toISOString() : null
}

export function isWorkingHours(date = new Date()) {
  const h = (date.getUTCHours() + 5) % 24
  return h >= WORK_HOURS[0] && h < WORK_HOURS[1]
}

export const CHANNEL_SETTING = { instagram: 'replyInstagram', comment: 'replyComments', telegram: 'replyTelegram', other: 'replyOtherChannels' }

// Clients of this channel are answered from our own CRM: two agents must not
// answer one person. The switch is in the CRM settings (rule `chats`).
const CRM_CHANNEL = { instagram: 'instagram', comment: 'instagram', telegram: 'telegram' }
async function servedByCrm(tenantId, channel) {
  return !!(CRM_CHANNEL[channel] && getPool()) && agentServes(getPool(), tenantId || 'default', CRM_CHANNEL[channel])
}

/** Is there a channel left that the agent answers through amoCRM? */
async function needsAmo(cfg) {
  for (const [channel, setting] of Object.entries(CHANNEL_SETTING)) {
    if (cfg[setting] && !(await servedByCrm(cfg.tenantId, channel))) return true
  }
  return false
}

// Returns 'sent' or the reason it was skipped. Claiming clears followUpDueAt,
// so a skipped conversation leaves the queue until the client writes again.
async function sendFollowUp(ref, cfg, amoCfg) {
  const db = getDb()
  // Claim it: a parallel sweep or a fresh client message may have changed it
  const conv = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref)
    const c = snap.data()
    if (!c?.followUpDueAt || c.followUpDueAt > new Date().toISOString()) return null
    tx.set(ref, { followUpDueAt: null }, { merge: true })
    return c
  })
  if (!conv) return 'claimed elsewhere'

  const channel = conv.channel || detectChannel(conv.origin)
  const messages = conv.messages || []
  if (!cfg.enabled || !cfg.openaiKey || !replyConfigured(cfg) || !amoCfg.accessToken) return 'agent not configured'
  if (!followUpsAllowed(cfg, channel) || !cfg[CHANNEL_SETTING[channel]] || await servedByCrm(cfg.tenantId, channel)) return 'channel off'
  if (conv.paused || messages.at(-1)?.role !== 'assistant') return 'not awaiting client'
  if ((conv.replies || 0) - (conv.resumedAtReplies || 0) >= cfg.maxRepliesPerLead) return 'reply cap'
  const lastClientAt = messages.filter(m => m.role === 'user').at(-1)?.at
  if (channel === 'instagram' && lastClientAt && Date.now() - Date.parse(lastClientAt) > IG_WINDOW_MS) return 'instagram 24h window'

  const amo = createAmoClient(amoCfg)
  try {
    const lead = await amo.get(`/api/v4/leads/${conv.leadId}`)
    const tags = leadTags(lead)
    if (tags.includes(cfg.pauseTag) || tags.includes(cfg.handoffTag)) return 'paused in amo'
    if (cfg.testMode && !tags.includes(cfg.testTag)) return 'test mode'
    if (CLOSED_STATUSES.includes(String(lead?.status_id))) return 'lead closed'
    if (cfg.handoffStatusId && String(lead?.status_id) === String(cfg.handoffStatusId)) return 'at manager stage'

    const hours = parseFollowUpHours(cfg.followUpHours)
    const sent = conv.followUpsSent || 0
    const result = await runAgentTurn({
      cfg, history: messages, channel,
      followUp: {
        hours: Math.round((Date.now() - Date.parse(conv.followUpBaseAt || messages.at(-1).at)) / 3600_000) || 1,
        number: sent + 1, total: hours.length,
      },
      ctx: { amo, leadId: conv.leadId, contactId: conv.contactId, dryRun: false },
    })
    if (!result.reply) return 'empty reply'
    await sendReply(amo, cfg, { leadId: conv.leadId, contactId: conv.contactId }, result.reply)

    await db.runTransaction(async (tx) => {
      const cur = (await tx.get(ref)).data() || {}
      const clientWrote = (cur.messages || []).at(-1)?.role === 'user'
      tx.set(ref, {
        ...cur,
        messages: [...(cur.messages || []), {
          role: 'assistant', text: result.reply, at: new Date().toISOString(), actions: result.actions, followUp: true,
        }].slice(-HISTORY_LIMIT),
        replies: (cur.replies || 0) + 1,
        followUpsSent: sent + 1,
        followUpDueAt: clientWrote || result.handoff ? null : followUpDueAt(cfg, conv.followUpBaseAt || messages.at(-1).at, sent + 1),
        paused: !!(cur.paused || result.handoff),
        handoffReason: result.handoff || cur.handoffReason || null,
        promptTokens: (cur.promptTokens || 0) + result.usage.prompt,
        completionTokens: (cur.completionTokens || 0) + result.usage.completion,
        lastError: null,
        updatedAt: new Date().toISOString(),
      })
    })
    if (result.handoff) await notifyHandoff(cfg, amoCfg, { ...conv, channel }, result.handoff)
    return 'sent'
  } catch (e) {
    console.error('AI agent follow-up error:', e)
    await ref.set({ lastError: String(e.message).slice(0, 500), updatedAt: new Date().toISOString() }, { merge: true })
    await alertError(cfg, amoCfg, conv.leadId, e)
    return 'error'
  }
}

/** Sends due follow-ups for all tenants. Safe to run concurrently (each one is claimed). */
export async function runFollowUps() {
  const db = getDb()
  if (!db) return { ok: false, error: 'Firestore unavailable' }
  // clients waiting for an answer get it at any hour; nudges only in the daytime
  const catchUp = await runCatchUp()
  if (!isWorkingHours()) return { ok: true, catchUp, skipped: 'outside working hours' }
  const snap = await db.collection('aiAgentConversations')
    .where('followUpDueAt', '<=', new Date().toISOString())
    .orderBy('followUpDueAt')
    .limit(FOLLOWUP_BATCH)
    .get()
  const configs = {}
  const results = {}
  await Promise.all(snap.docs.map(async (doc) => {
    const tenantId = doc.data().tenantId || 'default'
    configs[tenantId] ||= Promise.all([resolveAiAgent(tenantReq(tenantId)), resolveAmo(tenantReq(tenantId))])
    const [cfg, amoCfg] = await configs[tenantId]
    const outcome = await sendFollowUp(doc.ref, cfg, amoCfg)
    results[outcome] = (results[outcome] || 0) + 1
  }))
  return { ok: true, catchUp, due: snap.size, results }
}

let lastSweepAt = 0
function sweepFollowUpsSoon() {
  if (Date.now() - lastSweepAt < SWEEP_INTERVAL_MS) return
  lastSweepAt = Date.now()
  waitUntil(runFollowUps().catch(e => console.error('AI agent follow-up sweep failed:', e)))
}

function keyMatches(given, expected) {
  const a = Buffer.from(String(given || ''))
  const b = Buffer.from(String(expected || ''))
  return a.length > 0 && a.length === b.length && crypto.timingSafeEqual(a, b)
}

async function handleWebhook(req, res) {
  const [cfg, amoCfg] = await Promise.all([resolveAiAgent(req), resolveAmo(req)])
  if (!keyMatches(req.query?.key, cfg.webhookKey)) return res.status(403).json({ error: 'Forbidden' })
  // Always 200 for amo so it doesn't disable the webhook; just ignore what we can't handle
  if (!cfg.enabled || !cfg.openaiKey || !replyConfigured(cfg)) return res.status(200).json({ ok: true, skipped: 'agent not configured' })
  if (!amoCfg.subdomain || !amoCfg.accessToken) return res.status(200).json({ ok: true, skipped: 'amo not configured' })

  const allowed = {
    instagram: cfg.replyInstagram, comment: cfg.replyComments,
    telegram: cfg.replyTelegram, other: cfg.replyOtherChannels,
  }
  for (const channel of Object.keys(CRM_CHANNEL)) {
    if (allowed[channel] && await servedByCrm(cfg.tenantId, channel)) allowed[channel] = false
  }
  const parsed = parseIncomingMessages(req.body)
  const messages = parsed.filter(m =>
    m.type === 'incoming' && (m.text || m.attachmentType) && m.leadId && allowed[detectChannel(m.origin)])
  // origin values per channel aren't documented by amo — log them to tune detectChannel
  for (const m of parsed) {
    console.log('AI agent webhook:', JSON.stringify({
      origin: m.origin, channel: detectChannel(m.origin), type: m.type, leadId: m.leadId,
      hasText: !!m.text, attachment: m.attachmentType || null, attachmentLink: !!m.attachmentLink, accepted: messages.includes(m),
    }))
  }

  if (messages.length) {
    waitUntil(Promise.all(messages.map(msg => processIncomingMessage({ cfg, amoCfg, msg }))))
  }
  sweepFollowUpsSoon()
  return res.status(200).json({ ok: true, accepted: messages.length })
}

// One-click amo setup from the ERP: creates the «Ответ ИИ» field (contact; legacy: lead).
async function handleSetup(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
  const tenantId = getTenantId(req)
  const [cfg, amoCfg] = await Promise.all([resolveAiAgent(req), resolveAmo(req)])
  if (!amoCfg.subdomain || !amoCfg.accessToken) return res.status(400).json({ ok: false, error: 'Сначала подключите amoCRM в «Интеграциях»' })
  try {
    if (req.body?.action === 'create-field') {
      if (cfg.replyFieldId) return res.status(200).json({ ok: true, replyFieldId: cfg.replyFieldId, existed: true })
      const amo = createAmoClient(amoCfg)
      const created = await amo.post('/api/v4/leads/custom_fields', [{ type: 'textarea', name: 'Ответ ИИ' }])
      const id = String(created?._embedded?.custom_fields?.[0]?.id || '')
      if (!id) throw new Error('amoCRM не вернул id поля')
      await saveTenantIntegration(tenantId || 'default', 'aiAgent', { replyFieldId: id })
      return res.status(200).json({ ok: true, replyFieldId: id })
    }
    if (req.body?.action === 'create-contact-field') {
      if (cfg.contactReplyFieldId) return res.status(200).json({ ok: true, contactReplyFieldId: cfg.contactReplyFieldId, existed: true })
      const amo = createAmoClient(amoCfg)
      const created = await amo.post('/api/v4/contacts/custom_fields', [{ type: 'textarea', name: 'Ответ ИИ' }])
      const id = String(created?._embedded?.custom_fields?.[0]?.id || '')
      if (!id) throw new Error('amoCRM не вернул id поля')
      await saveTenantIntegration(tenantId || 'default', 'aiAgent', { contactReplyFieldId: id })
      return res.status(200).json({ ok: true, contactReplyFieldId: id })
    }
    if (req.body?.action === 'test-notify') {
      await sendManagerMessage(cfg, '✅ Уведомления ИИ-агента подключены. Сюда будут приходить клиенты, переданные менеджеру, и ошибки бота.')
      return res.status(200).json({ ok: true })
    }
    return res.status(400).json({ ok: false, error: 'Unknown action' })
  } catch (e) {
    console.error('AI agent setup error:', e)
    return res.status(500).json({ ok: false, error: e.message })
  }
}

// amo HTML-escapes saved webhook URLs ("&" → "&amp;"), so params arrive as
// "amp;tenantId" / "amp;key". Fold them back before anything reads req.query.
function normalizeQuery(req) {
  const q = req.query || {}
  for (const k of Object.keys(q)) {
    const clean = k.replace(/^(amp;)+/, '')
    if (clean !== k && q[clean] === undefined) q[clean] = q[k]
  }
  req.query = q
}

// GET|POST ?mode=followups&tenantId=…&key=… — for an external cron (every 15 min).
// The key of any tenant authorizes the sweep; it only sends follow-ups that are due.
async function handleFollowUps(req, res) {
  const cfg = await resolveAiAgent(req)
  if (!keyMatches(req.query?.key, cfg.webhookKey)) return res.status(403).json({ error: 'Forbidden' })
  try {
    return res.status(200).json(await runFollowUps())
  } catch (e) {
    console.error('AI agent follow-ups error:', e)
    return res.status(500).json({ ok: false, error: e.message })
  }
}

/**
 * «Присылать ошибки мне»: a test alert to `chatId` (the admin's own linked
 * Telegram), and only if it arrived, bot errors go there from now on.
 * Throws a message for the admin when Telegram refuses (e.g. they never
 * pressed Start in the bot, so it may not write to them).
 */
export async function setErrorChat(tenantId, chatId, who) {
  const cfg = await resolveAiAgent(tenantReq(tenantId))
  try {
    await sendManagerMessage(cfg, [
      '✅ <b>Ошибки ИИ-агента теперь приходят сюда</b>',
      `Если бот не сможет ответить клиенту, ${esc(who || 'вы')} узнаете об этом здесь (не чаще раза в 30 минут). Клиенты, переданные менеджеру, и записи на урок по-прежнему уходят в чат менеджеров.`,
    ].join('\n'), chatId)
  } catch (e) {
    if (/Telegram (400|403)/.test(e.message)) {
      const tg = await resolveTelegram(tenantReq(tenantId))
      throw new Error('Бот не может написать вам в Telegram: откройте бота школы и нажмите «Старт», затем попробуйте снова.' + (tg.botToken ? '' : ' (Telegram-бот не настроен.)'))
    }
    throw e
  }
  await saveTenantIntegration(tenantId || 'default', 'aiAgent', { errorChatId: String(chatId) })
}

/** /api/ai/amo-agent?mode=webhook|followups|test|log|setup */
export async function handleAmoAgent(req, res) {
  normalizeQuery(req)
  const mode = req.query?.mode || req.body?.mode
  if (mode === 'log') return handleAgentLog(req, res)
  if (mode === 'followups') return handleFollowUps(req, res)
  if (mode === 'setup') return handleSetup(req, res)
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' })
  if (mode === 'test') return handleAgentTest(req, res)
  if (mode === 'webhook') return handleWebhook(req, res)
  return res.status(400).json({ error: 'Unknown mode' })
}

// Simple in-memory rate limiter for the test chat (resets on cold start)
const testHits = {}
function testRateLimited(tenantId) {
  const now = Date.now()
  const e = testHits[tenantId] ||= { count: 0, resetAt: now + 3600_000 }
  if (now > e.resetAt) { e.count = 0; e.resetAt = now + 3600_000 }
  return ++e.count > 60
}

async function handleAgentTest(req, res) {
  const tenantId = getTenantId(req)
  const cfg = await resolveAiAgent(req)
  if (!cfg.openaiKey) return res.status(400).json({ ok: false, error: 'Не указан OpenAI API key' })
  if (testRateLimited(tenantId || 'default')) return res.status(429).json({ ok: false, error: 'Лимит тестовых сообщений (60/час)' })

  const { message, history, channel } = req.body || {}
  if (!message?.trim()) return res.status(400).json({ ok: false, error: 'Пустое сообщение' })

  try {
    const result = await runAgentTurn({
      cfg,
      history: Array.isArray(history) ? history.filter(m => m?.role && m?.text) : [],
      message: clientText(message.trim()),
      channel: CHANNEL_LABELS[channel] ? channel : 'instagram',
      ctx: { dryRun: true },
    })
    return res.status(200).json({ ok: true, ...result })
  } catch (e) {
    console.error('AI agent test error:', e)
    return res.status(500).json({ ok: false, error: e.message })
  }
}

// ─── Conversation log for the ERP ───────────────────────────────────────
// GET  ?mode=log&tenantId=…&days=7      → summaries + stats
// GET  ?mode=log&tenantId=…&id=…        → one conversation with messages
// POST ?mode=log { tenantId, id, paused } → pause / resume the bot for a lead

// USD per 1M tokens (input, output) — approximate, for the cost estimate only
const MODEL_PRICES = {
  'gpt-4o-mini': [0.15, 0.6],
  'gpt-4o': [2.5, 10],
  'gpt-4.1-mini': [0.4, 1.6],
  'gpt-4.1-nano': [0.1, 0.4],
  'gpt-4.1': [2, 8],
}

function estimateCost(model, prompt, completion) {
  const price = MODEL_PRICES[model]
  if (!price) return null
  return (prompt * price[0] + completion * price[1]) / 1e6
}

const capturedPhone = (messages) => (messages || []).some(m =>
  (m.actions || []).some(a => a.tool === 'save_contact' && a.args?.phone))

async function handleAgentLog(req, res) {
  const tenantId = getTenantId(req) || 'default'
  const db = getDb()
  if (!db) return res.status(500).json({ ok: false, error: 'Firestore недоступен на сервере' })
  const col = db.collection('aiAgentConversations')
  const id = String(req.query?.id || req.body?.id || '')
  // chats of our own CRM: with the same rights as in «Чаты»
  const scope = getPool() && req.user ? await crmContext(getPool(), req.user).then(c => c.scope, () => null) : null
  const crmScope = scope?.canChat && !scope.hidePhones ? scope : null
  if (id.startsWith('crm:') && isUuid(id.slice(4))) {
    if (!crmScope) return res.status(403).json({ ok: false, error: 'Forbidden' })
    const done = req.method === 'POST' ? await pauseChat(getPool(), tenantId, crmScope, id.slice(4), !!req.body?.paused) : await chatLogItem(getPool(), tenantId, crmScope, id.slice(4))
    if (!done) return res.status(404).json({ ok: false, error: 'Not found' })
    return res.status(200).json(req.method === 'POST' ? { ok: true, paused: !!req.body?.paused } : { ok: true, conversation: done })
  }
  if (id && !id.startsWith(`${tenantId}__`)) return res.status(403).json({ ok: false, error: 'Forbidden' })

  try {
    if (req.method === 'POST') {
      if (!id) return res.status(400).json({ ok: false, error: 'id is required' })
      const paused = !!req.body?.paused
      const ref = col.doc(id)
      const snap = await ref.get()
      if (!snap.exists) return res.status(404).json({ ok: false, error: 'Not found' })
      await ref.set({
        paused,
        ...(paused ? {} : { handoffReason: null, resumedAtReplies: snap.data().replies || 0 }),
        updatedAt: new Date().toISOString(),
      }, { merge: true })
      // On resume also drop the handoff/pause tags, otherwise the bot keeps skipping the lead
      const leadId = snap.data().leadId
      if (!paused && leadId) {
        try {
          const [cfg, amoCfg] = await Promise.all([resolveAiAgent(req), resolveAmo(req)])
          if (amoCfg.subdomain && amoCfg.accessToken) {
            await createAmoClient(amoCfg).patch(`/api/v4/leads/${leadId}`, {
              tags_to_delete: [{ name: cfg.handoffTag }, { name: cfg.pauseTag }],
            })
          }
        } catch (e) {
          console.warn('AI agent resume: failed to remove amo tags:', e.message)
        }
      }
      return res.status(200).json({ ok: true, paused })
    }

    if (id) {
      const snap = await col.doc(id).get()
      if (!snap.exists) return res.status(404).json({ ok: false, error: 'Not found' })
      return res.status(200).json({ ok: true, conversation: { id, ...snap.data() } })
    }

    const cfg = await resolveAiAgent(req)
    const days = Math.min(Math.max(Number(req.query?.days) || 7, 1), 365)
    const since = new Date(Date.now() - days * 86400_000).toISOString()
    // Filter by tenant only (no composite index needed), date-filter in memory
    const snap = await col.where('tenantId', '==', tenantId).get()
    const items = snap.docs
      .map(d => ({ id: d.id, ...d.data() }))
      .filter(c => (c.updatedAt || '') >= since)
      .concat(crmScope ? await chatLog(getPool(), tenantId, crmScope, since) : [])
      .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))

    let promptTokens = 0, completionTokens = 0
    const conversations = items.map(c => {
      promptTokens += c.promptTokens || 0
      completionTokens += c.completionTokens || 0
      const last = (c.messages || []).at(-1)
      return {
        id: c.id,
        leadId: c.leadId,
        contactName: c.contactName,
        channel: c.channel || detectChannel(c.origin),
        replies: c.replies || 0,
        messagesCount: c.messagesCount ?? (c.messages || []).length,
        ...(c.crm && { crm: true }),
        lastText: last ? String(last.text || '').slice(0, 140) : '',
        lastRole: last?.role || null,
        paused: !!c.paused,
        handoffReason: c.handoffReason || null,
        phoneCaptured: c.phoneCaptured ?? capturedPhone(c.messages),
        cost: estimateCost(cfg.model, c.promptTokens || 0, c.completionTokens || 0),
        updatedAt: c.updatedAt,
      }
    }).slice(0, 200)

    return res.status(200).json({
      ok: true,
      model: cfg.model,
      stats: {
        conversations: items.length,
        replies: items.reduce((s, c) => s + (c.replies || 0), 0),
        handoffs: items.filter(c => c.handoffReason).length,
        phones: items.filter(c => c.phoneCaptured ?? capturedPhone(c.messages)).length,
        cost: estimateCost(cfg.model, promptTokens, completionTokens),
        promptTokens,
        completionTokens,
      },
      conversations,
    })
  } catch (e) {
    console.error('AI agent log error:', e)
    return res.status(500).json({ ok: false, error: e.message })
  }
}
