// «Чаты»: the layer between the channels and the CRM (docs/ТЗ_CRM.md, section 10).
//
//   storeEvent      what a channel sent, as is; the channel gets its 200
//   applyEvent      → message, conversation, contact, deal. The same event
//                   again changes nothing
//   queueMessage    an answer, sent in the background (chatWorker.js)
//   markSent, markFailed
//   setMode         who answers: the agent, a person, or the agent is off
//
// One conversation per person per account; private messages and comments of
// one person are in it together. A conversation always has a contact. A deal
// appears with the first private message, or a phone left in a comment.
//
// While a channel only receives (can_send off: amoCRM still answers there) no
// deals are made either — they are made in amoCRM, and would be double here.

import { unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { badRequest, HttpError } from '../lib/errors.js'
import { normalizePhone } from '../lib/phone.js'
import { open } from '../lib/secretBox.js'
import { addActivity, createContact, createLead, mergeContacts } from './service.js'
import { systemNote } from './moves.js'
import { loadRules } from './rules.js'
import * as telegram from './channels/telegram.js'
import * as instagram from './channels/instagram.js'
import { ChannelError } from './channels/common.js'

export const ADAPTERS = { telegram, instagram }
/** The agent waits this long: clients write in short pieces. */
export const DEBOUNCE_MS = 8000
const JUST_CLOSED = '3 days' // «Спасибо!» after the deal is closed doesn't open a new one

const lock = (db, key) => db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])

// ─── Channels ────────────────────────────────────────────────────────────

/** A channel row with its keys; creds is {} when they can't be read. */
export const withCreds = (config, row) => row && { ...row, creds: open(config.jwtSecret, row.credentials) || {} }

export async function getChannel(db, config, id) {
  const { rows: [row] } = await db.query('SELECT * FROM crm_channels WHERE id = $1', [id])
  return withCreds(config, row) || null
}

/** Is a channel of this kind answered from the CRM? Then amoCRM's agent keeps out of it — unless the bot was given to another program. */
export async function agentServes(db, tenantId, type) {
  const { chats } = await loadRules(db, tenantId)
  if (!chats.enabled || !chats.params.ai) return false
  const { rows: [c] } = await db.query(`SELECT 1 FROM crm_channels WHERE tenant_id = $1 AND type = $2 AND can_send AND status <> 'off' AND NOT settings ? 'taken' LIMIT 1`, [tenantId, type])
  return !!c
}

const sourceOf = (channel, kind) => (channel.type === 'instagram' && kind === 'comment' ? 'instagram_comment' : channel.type)

// ─── Receiving ───────────────────────────────────────────────────────────

export async function storeEvent(db, { tenantId, channelId = null, type, payload }) {
  await db.query('INSERT INTO crm_channel_events (tenant_id, channel_id, type, payload) VALUES ($1, $2, $3, $4)', [tenantId, channelId, type, payload])
}

/** Something this event needs isn't here yet: try again a little later. */
export class NotYet extends Error {}

const byExternal = async (db, channel, externalId) => (externalId
  ? (await db.query('SELECT * FROM crm_messages WHERE channel_id = $1 AND external_id = $2 FOR UPDATE', [channel.id, externalId])).rows[0]
  : null)

/** One event of a channel (channels/common.js). `deps`: { config, log, tx, now }. */
export async function applyEvent(pool, channel, ev, deps) {
  const { tx } = deps
  if (ev.type === 'message') return receiveMessage(pool, channel, ev, deps)
  const files = await tx(pool, async (db) => {
    const m = await byExternal(db, channel, ev.externalId)
    if (ev.type === 'deleted') {
      if (!m) throw new NotYet('the unsent message is not here')
      return eraseMessage(db, m)
    }
    if (!m) return []
    if (ev.type === 'edited' && !m.deleted_at) {
      await db.query(`UPDATE crm_messages SET body = $2, meta = (meta - 'transcript') || '{"edited": true}' WHERE id = $1`, [m.id, ev.text])
    }
    if (ev.type === 'reaction' && !m.deleted_at) {
      await db.query(`UPDATE crm_messages SET meta = CASE WHEN $2::text IS NULL THEN meta - 'reaction' ELSE meta || jsonb_build_object('reaction', $2::text) END WHERE id = $1`, [m.id, ev.emoji])
    }
    if (ev.type === 'read') {
      await db.query(
        `UPDATE crm_messages SET status = 'read', read_at = $3 WHERE conversation_id = $1 AND direction = 'out' AND kind = 'direct' AND status = 'sent' AND seq <= $2`,
        [m.conversation_id, m.seq, ev.at])
    }
    return []
  })
  await dropFiles(deps.config, channel.tenant_id, files)
}

/** «Отменить отправку» in Instagram: the text and the files go here too. Returns file ids. */
async function eraseMessage(db, m) {
  const { rows } = await db.query('DELETE FROM crm_files WHERE message_id = $1 RETURNING id', [m.id])
  await db.query(`UPDATE crm_messages SET body = '', attachments = '[]', meta = '{}', files_due_at = NULL, deleted_at = coalesce(deleted_at, now()) WHERE id = $1`, [m.id])
  return rows.map(r => r.id)
}

export const dropFiles = (config, tenantId, ids) => Promise.all(ids.map(id => unlink(join(config.filesDir, tenantId, id)).catch(() => {})))

async function receiveMessage(pool, channel, ev, deps) {
  const { tx, log } = deps
  const adapter = ADAPTERS[channel.type]
  const findConv = async (db) => (await db.query('SELECT * FROM crm_conversations WHERE channel_id = $1 AND external_id = $2', [channel.id, ev.personId])).rows[0]

  // Our own public answer to a comment doesn't say whose comment it was
  if (!ev.personId) {
    const { rows: [parent] } = await pool.query(
      `SELECT v.external_id FROM crm_messages m JOIN crm_conversations v ON v.id = m.conversation_id WHERE m.channel_id = $1 AND m.external_id = $2`, [channel.id, ev.replyTo])
    if (!parent) return
    ev = { ...ev, personId: parent.external_id }
  }
  // Names are asked for outside the transaction, once per person; without them the chat still opens
  const known = await findConv(pool)
  if (!ev.name && !known?.name && !(ev.kind === 'comment' && ev.username)) {
    const who = await adapter.profile(channel, ev.personId).catch((err) => { log?.warn({ err: err.message, channelId: channel.id }, 'chats: no profile'); return {} })
    ev = { ...ev, name: who.name || '', username: who.username || ev.username || null }
  }
  if (ev.kind === 'comment' && ev.meta?.media?.id && adapter.media) {
    const post = await adapter.media(channel, ev.meta.media.id).catch(() => null)
    if (post) ev = { ...ev, meta: { ...ev.meta, media: { ...ev.meta.media, ...post } } }
  }

  await tx(pool, async (db) => {
    await lock(db, `crm-chat:${channel.id}:${ev.personId}`)
    if (await byExternal(db, channel, ev.externalId)) return // delivered twice
    const conv = await findConv(db) || await openConversation(db, channel, ev)
    if (ev.echo) await ownMessage(db, channel, conv, ev)
    else await clientMessage(db, channel, conv, ev)
  })
}

async function insertMessage(db, channel, conv, ev, { authorType, status }) {
  const { rows: [parent] } = ev.replyTo
    ? await db.query('SELECT id FROM crm_messages WHERE channel_id = $1 AND external_id = $2', [channel.id, ev.replyTo]) : { rows: [] }
  const attachments = (ev.attachments || []).map(a => ({ ...a, state: a.url || a.ref ? (a.type === 'post' ? 'link' : 'pending') : 'gone' }))
  const { rows: [m] } = await db.query(
    `INSERT INTO crm_messages (tenant_id, channel_id, conversation_id, kind, direction, author_type, body, attachments, external_id, reply_to, status, meta, files_due_at, sent_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, CASE WHEN $13 THEN now() END, $14, $15) RETURNING *`,
    [channel.tenant_id, channel.id, conv.id, ev.kind, ev.echo ? 'out' : 'in', authorType, ev.text || '', JSON.stringify(attachments), ev.externalId, parent?.id || null,
     status, ev.meta || {}, attachments.some(a => a.state === 'pending'), ev.echo ? ev.at : null, ev.at])
  return m
}

async function clientMessage(db, channel, conv, ev) {
  const rules = await loadRules(db, channel.tenant_id)
  const m = await insertMessage(db, channel, conv, ev, { authorType: 'client', status: 'received' })
  const { rows: [now] } = await db.query(
    `UPDATE crm_conversations SET name = coalesce(nullif($2, ''), name), username = coalesce($3, username), unread = unread + 1,
       waiting_since = coalesce(waiting_since, $4), last_message_at = greatest(last_message_at, $4),
       last_inbound_at = CASE WHEN $5 THEN greatest(coalesce(last_inbound_at, $4), $4) ELSE last_inbound_at END,
       follow_up_at = NULL, follow_up_base = NULL, follow_ups_sent = 0,
       mode = CASE WHEN mode = 'human' AND ai_resume_at <= now() THEN 'ai' ELSE mode END,
       ai_resume_at = CASE WHEN mode = 'human' AND ai_resume_at <= now() THEN NULL ELSE ai_resume_at END
     WHERE id = $1 RETURNING *`,
    [conv.id, ev.name || '', ev.username || null, ev.at, ev.kind === 'direct'])
  conv = now
  await db.query(`UPDATE crm_channels SET last_inbound_at = $2 WHERE id = $1 AND (last_inbound_at IS NULL OR last_inbound_at < $2::timestamptz - interval '1 minute')`, [channel.id, ev.at])

  const phone = normalizePhone(ev.phone) || phoneIn(ev.text)
  if (phone) conv = await phoneLeft(db, channel, conv, phone)
  if (ev.kind === 'direct' || phone) conv = await ensureLead(db, channel, conv, { kind: ev.kind, rules })
  await addActivity(db, channel.tenant_id, {
    leadId: conv.lead_id, contactId: conv.contact_id, type: 'message', direction: 'in', channel: sourceOf(channel, ev.kind), createdAt: ev.at, messageId: m.id,
  })
  if (rules.chats.enabled && rules.chats.params.ai && channel.can_send && conv.mode === 'ai') {
    await db.query(`UPDATE crm_conversations SET ai_due_at = now() + make_interval(secs => $2), ai_attempts = 0, ai_error = NULL WHERE id = $1`, [conv.id, DEBOUNCE_MS / 1000])
  }
}

// An answer closes what was asked before it; a question written later still waits
const askedAfter = (later) => `CASE WHEN v.waiting_since IS NOT NULL THEN
  (SELECT min(m.created_at) FROM crm_messages m WHERE m.conversation_id = v.id AND m.direction = 'in' AND m.deleted_at IS NULL AND ${later}) END`

/** A message of ours the channel tells about: one the CRM has just sent, or written in the channel's own app. */
async function ownMessage(db, channel, conv, ev) {
  const { rows: [mine] } = await db.query(
    `SELECT * FROM crm_messages WHERE conversation_id = $1 AND direction = 'out' AND kind = $2 AND external_id IS NULL AND created_at > now() - interval '1 day'
        AND (status = 'sending' OR (status = 'error' AND unclear)) AND ((body = $3 AND $3 <> '') OR ($4 AND jsonb_array_length(attachments) > 0))
      ORDER BY seq LIMIT 1 FOR UPDATE`, [conv.id, ev.kind, ev.text, ev.attachments.length > 0])
  if (mine) return markSent(db, mine, { externalId: ev.externalId })

  const rules = await loadRules(db, channel.tenant_id)
  const m = await insertMessage(db, channel, conv, ev, { authorType: 'app', status: 'sent' })
  await personAnswered(db, conv, rules)
  await db.query(`UPDATE crm_conversations v SET waiting_since = ${askedAfter('m.created_at > $2')}, last_message_at = greatest(last_message_at, $2) WHERE id = $1`, [conv.id, ev.at])
  await addActivity(db, channel.tenant_id, {
    leadId: conv.lead_id, contactId: conv.contact_id, type: 'message', direction: 'out', channel: sourceOf(channel, ev.kind), createdAt: ev.at, messageId: m.id, meta: { app: true },
  })
}

// ─── Who it is ───────────────────────────────────────────────────────────

async function openConversation(db, channel, ev) {
  const contact = await contactFor(db, channel, ev)
  const { rows: [conv] } = await db.query(
    `INSERT INTO crm_conversations (tenant_id, channel_id, external_id, name, username, contact_id, last_message_at) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
    [channel.tenant_id, channel.id, ev.personId, ev.name || '', ev.username || null, contact.id, ev.at])
  return conv
}

/** A contact known by the same account, or a new one. */
async function contactFor(db, channel, ev) {
  const tenantId = channel.tenant_id
  const column = channel.type === 'telegram' ? 'telegram_username' : 'instagram'
  const params = [tenantId, channel.type === 'telegram' ? ev.personId : null, ev.username || null, channel.id]
  const { rows: [known] } = await db.query(
    `SELECT c.* FROM crm_contacts c WHERE c.tenant_id = $1 AND c.deleted_at IS NULL
        AND (c.telegram_id = $2 OR (lower(ltrim(c.${column}, '@')) = lower($3) ${channel.type === 'telegram' ? 'AND c.telegram_id IS NULL' : ''}
          -- the same name on another account of this channel: the name has passed to somebody else
          AND NOT EXISTS (SELECT 1 FROM crm_conversations v WHERE v.contact_id = c.id AND v.channel_id = $4)))
      ORDER BY (c.telegram_id = $2) DESC NULLS LAST, c.created_at LIMIT 1 FOR UPDATE`, params)
  if (known) {
    const { rows: [c] } = await db.query(
      `UPDATE crm_contacts SET telegram_id = coalesce(telegram_id, $2), ${column} = coalesce(${column}, $3), name = CASE WHEN name = '' THEN $4 ELSE name END WHERE id = $1 RETURNING *`,
      [known.id, params[1], params[2], ev.name || ''])
    return c
  }
  const { rows: [busy] } = ev.username && channel.type === 'instagram'
    ? await db.query('SELECT 1 FROM crm_contacts WHERE tenant_id = $1 AND instagram = $2 AND deleted_at IS NULL', [tenantId, ev.username]) : { rows: [] }
  return createContact(db, tenantId, {
    name: ev.name || (ev.username ? `@${ev.username}` : ''), source: sourceOf(channel, ev.kind),
    ...(channel.type === 'telegram' ? { telegramId: ev.personId, telegramUsername: ev.username } : { instagram: busy ? null : ev.username }),
  })
}

// Codes of the mobile operators; without them any nine digits — a price — would be a phone
const PHONE = /(?<![\d.,])(?:\+?998[\s()-]*)?\(?(20|33|50|55|77|88|9[01345789])\)?[\s-]*(\d{3})[\s-]*(\d{2})[\s-]*(\d{2})(?!\d)/
/** An Uzbek mobile number written in a message, or ''. */
export function phoneIn(text) {
  const m = PHONE.exec(String(text || ''))
  return m ? `998${m[1]}${m[2]}${m[3]}${m[4]}` : ''
}

/**
 * The client left a phone. It is somebody's already → the chat joins that
 * contact, and a deal the chat has just opened joins that contact's open one.
 * Returns the conversation as it is now.
 */
export async function phoneLeft(db, channel, conv, phone) {
  const tenantId = channel.tenant_id
  await lock(db, `crm-phone:${tenantId}:${phone}`)
  const { rows: [mine] } = await db.query('SELECT * FROM crm_contacts WHERE id = $1 FOR UPDATE', [conv.contact_id])
  if (mine.phones.includes(phone)) return conv
  const { rows: [other] } = await db.query(
    `SELECT * FROM crm_contacts WHERE tenant_id = $1 AND deleted_at IS NULL AND id <> $2 AND phones @> ARRAY[$3]::text[] ORDER BY created_at LIMIT 1`, [tenantId, mine.id, phone])
  const about = { id: conv.lead_id, contact_id: conv.contact_id }
  if (!other) {
    await db.query('UPDATE crm_contacts SET phones = array_append(phones, $2) WHERE id = $1', [mine.id, phone])
    await systemNote(db, tenantId, about, `Клиент оставил телефон: +${phone}`, { chat: true })
    return conv
  }
  // Somebody already known by another number, or a student, may be writing a friend's phone
  if (mine.phones.length || mine.student_id) {
    await systemNote(db, tenantId, about, `Телефон +${phone} уже у контакта «${other.name || 'без имени'}». Если это один человек, объедините контакты`, { chat: true })
    return conv
  }
  const { rows: fresh } = await db.query(
    `SELECT l.id, l.pipeline_id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
      WHERE l.contact_id = $1 AND l.deleted_at IS NULL AND s.kind = 'open' AND l.created_by IS NULL AND l.student_id IS NULL AND l.sale_state IS NULL`, [mine.id])
  const { rows: theirs } = await db.query(
    `SELECT DISTINCT ON (l.pipeline_id) l.id, l.contact_id, l.pipeline_id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
      WHERE l.contact_id = $1 AND l.deleted_at IS NULL AND s.kind = 'open' ORDER BY l.pipeline_id, l.last_activity_at DESC NULLS LAST`, [other.id])
  await mergeContacts(db, tenantId, other.id, [mine.id])
  for (const from of fresh) {
    const to = theirs.find(l => l.pipeline_id === from.pipeline_id)
    if (to) await foldLead(db, tenantId, from.id, to)
  }
  return (await db.query('SELECT * FROM crm_conversations WHERE id = $1', [conv.id])).rows[0]
}

/** The deal a chat opened a minute ago turned out to be a second one of the same client. */
async function foldLead(db, tenantId, fromId, to) {
  // entering a stage counts in the funnel report: this request wasn't a new one
  await db.query(`DELETE FROM crm_activities WHERE lead_id = $1 AND type = 'stage_change'`, [fromId])
  for (const table of ['crm_activities', 'crm_tasks', 'crm_files', 'crm_conversations', 'crm_notices']) {
    await db.query(`UPDATE ${table} SET lead_id = $2 WHERE lead_id = $1`, [fromId, to.id])
  }
  await db.query(
    `UPDATE crm_lesson_bookings b SET lead_id = $2 WHERE lead_id = $1 AND NOT EXISTS (SELECT 1 FROM crm_lesson_bookings x WHERE x.lead_id = $2 AND x.lesson_id = b.lesson_id)`, [fromId, to.id])
  await db.query('UPDATE crm_leads SET deleted_at = now() WHERE id = $1', [fromId])
  await db.query('UPDATE crm_leads SET last_activity_at = now() WHERE id = $1', [to.id])
  await systemNote(db, tenantId, to, 'Клиент написал в чат и оставил телефон: переписка добавлена в эту сделку', { chat: true })
}

/** The deal this conversation is about; makes one when there is none to join. */
export async function ensureLead(db, channel, conv, { kind = 'direct', rules, authorId = null, scope, force = false } = {}) {
  const { rows } = await db.query(
    `SELECT l.id, l.contact_id, s.kind, p.code, (s.kind <> 'open' AND l.closed_at > now() - interval '${JUST_CLOSED}') AS just_closed,
            EXISTS (SELECT 1 FROM crm_activities a WHERE a.lead_id = l.id AND a.direction = 'out' AND a.type IN ('call', 'message')) AS reached
       FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
      WHERE l.contact_id = $1 AND l.deleted_at IS NULL ORDER BY (l.id = $2) DESC NULLS LAST, l.last_activity_at DESC NULLS LAST`, [conv.contact_id, conv.lead_id])
  const open = rows.filter(l => l.kind === 'open')
  const lead = open.find(l => l.id === conv.lead_id && l.code !== 'return')
    || open.find(l => l.code !== 'postpay' && l.code !== 'return')
    // an answer to what we wrote; who comes back by themselves gets a new deal (crm/returns.js)
    || (!force && (open.find(l => l.code === 'return' && l.reached) || open.find(l => l.code === 'postpay') || rows.find(l => l.just_closed)))
  if (lead) return joinLead(db, conv, lead.id)
  if (!force) {
    if (!channel.can_send) return conv
    const { rows: [studies] } = await db.query(
      `SELECT 1 FROM crm_contacts c JOIN students s ON s.id = c.student_id WHERE c.id = $1 AND coalesce(s.status, 'active') = 'active'`, [conv.contact_id])
    if (studies) return conv // a student asking about a lesson is not a new sale
  }
  const made = await createLead(db, channel.tenant_id, {
    contactId: conv.contact_id, source: sourceOf(channel, kind), title: conv.name || (conv.username ? `@${conv.username}` : 'Новая сделка'),
  }, authorId, { rules, ...(scope && { scope }) })
  return joinLead(db, conv, made.id)
}

async function joinLead(db, conv, leadId) {
  if (conv.lead_id === leadId) return conv
  const { rows: [row] } = await db.query('UPDATE crm_conversations SET lead_id = $2 WHERE id = $1 RETURNING *', [conv.id, leadId])
  // what was said before the deal appeared belongs to its history
  await db.query('UPDATE crm_activities SET lead_id = $2 WHERE lead_id IS NULL AND message_id IN (SELECT id FROM crm_messages WHERE conversation_id = $1)', [conv.id, leadId])
  return row
}

// ─── Who answers ─────────────────────────────────────────────────────────

/** A person answered: the agent is silent for some hours, and what it hasn't sent yet is dropped. */
async function personAnswered(db, conv, rules) {
  await db.query(`DELETE FROM crm_messages WHERE conversation_id = $1 AND author_type = 'ai' AND status = 'queued'`, [conv.id])
  await db.query(
    `UPDATE crm_conversations SET mode = CASE WHEN mode = 'off' THEN 'off' ELSE 'human' END,
       ai_resume_at = CASE WHEN mode = 'ai' OR (mode = 'human' AND ai_resume_at IS NOT NULL) THEN now() + make_interval(hours => $2) END,
       ai_due_at = NULL, follow_up_at = NULL WHERE id = $1`, [conv.id, rules.chats.params.aiPauseHours])
}

/** ai — answers again; human — «Забрать себе»; off — until somebody turns it on. */
export async function setMode(db, channel, conv, mode, { rules, authorId = null, reason = null }) {
  if (!['ai', 'human', 'off'].includes(mode)) throw badRequest('mode: ai | human | off')
  if (mode !== 'ai') {
    await db.query(`DELETE FROM crm_messages WHERE conversation_id = $1 AND author_type = 'ai' AND status = 'queued'`, [conv.id])
  }
  const { rows: [row] } = await db.query(
    `UPDATE crm_conversations SET mode = $2, handoff_reason = $3, follow_up_at = NULL,
       ai_resume_at = CASE WHEN $2 = 'human' AND $3::text IS NULL THEN now() + make_interval(hours => $4) END,
       ai_replies = CASE WHEN $2 = 'ai' THEN 0 ELSE ai_replies END, ai_error = NULL, ai_attempts = 0,
       -- turned on while the client waits: answer now
       ai_due_at = CASE WHEN $2 = 'ai' AND waiting_since IS NOT NULL AND $5 THEN now() END,
       waiting_since = CASE WHEN $3::text IS NOT NULL THEN coalesce(waiting_since, now()) ELSE waiting_since END
     WHERE id = $1 RETURNING *`,
    [conv.id, mode, mode === 'human' ? reason : null, rules.chats.params.aiPauseHours, rules.chats.enabled && rules.chats.params.ai && channel.can_send])
  const words = { ai: 'ИИ-агент включён в чате', human: reason ? `ИИ-агент передал чат менеджеру: ${reason}` : 'Чат забрал сотрудник, ИИ-агент молчит', off: 'ИИ-агент выключен в чате' }
  await addActivity(db, channel.tenant_id, { leadId: conv.lead_id, contactId: conv.contact_id, type: 'system', authorId, body: words[mode], meta: { chat: true, ...(reason && { handoff: true }) } })
  return row
}

// ─── Sending ─────────────────────────────────────────────────────────────

const WHY = {
  off: 'Канал отключён', broken: 'Канал не работает: подключите его заново в настройках', read_only: 'Отправка из CRM выключена: канал пока только принимает сообщения',
  window: 'Прошло больше 24 часов с последнего сообщения клиента. Instagram не разрешает писать, пока клиент не напишет сам', no_direct: 'Клиент ещё не писал в личные сообщения',
  comment_used: 'На этот комментарий уже отправлен личный ответ: Instagram разрешает один', comment_old: 'Прошло больше 7 дней: ответить лично на комментарий уже нельзя',
  too_long: 'Личный ответ на комментарий — одно сообщение до 1000 байт (около 500 русских букв)', file_type: 'Instagram принимает фото JPG и PNG, видео, аудио и PDF', file_big: 'Файл слишком большой для этого канала',
}
export const sendError = (code) => Object.assign(new HttpError(409, WHY[code] || code), { code })

/** May something be written here now? { ok, code, until, late } — `late`: by a person, with Human Agent. */
export function sendState(channel, conv, rules, { now = Date.now(), person = true } = {}) {
  if (channel.status === 'off' || !rules.chats.enabled) return { ok: false, code: 'off' }
  if (!channel.can_send) return { ok: false, code: 'read_only' }
  if (channel.status === 'error') return { ok: false, code: 'broken' }
  if (!conv.last_inbound_at) return { ok: false, code: 'no_direct' }
  if (channel.type !== 'instagram') return { ok: true }
  const last = new Date(conv.last_inbound_at).getTime()
  const until = last + instagram.WINDOW_MS
  if (now < until) return { ok: true, until: new Date(until).toISOString() }
  const late = last + instagram.HUMAN_MS
  if (person && channel.settings.humanAgent && now < late) return { ok: true, late: true, until: new Date(late).toISOString() }
  return { ok: false, code: 'window', until: new Date(until).toISOString() }
}

/** Comments are answered whatever the 24 hours say. */
const commentState = (channel, conv, rules) => {
  const s = sendState(channel, { ...conv, last_inbound_at: new Date() }, rules)
  return s.ok ? null : s.code
}

/**
 * Put an answer into the queue; a long text becomes several messages.
 *   author   { type: 'employee' | 'ai', id }
 *   replyTo  a message row: a comment is answered publicly, or — `isPrivate` — in a private message, once
 *   file     a crm_files row made by saveFile()
 * The caller has locked the conversation. Returns the message rows.
 */
export async function queueMessage(db, channel, conv, { text = '', file = null, replyTo = null, isPrivate = false, author, key = null, rules, meta = {} }) {
  const adapter = ADAPTERS[channel.type]
  const body = String(text).trim()
  if (!body && !file) throw badRequest('Пустое сообщение')
  const comment = replyTo?.kind === 'comment'
  const closed = comment ? commentState(channel, conv, rules) : (({ ok, code }) => (ok ? null : code))(sendState(channel, conv, rules, { person: author.type === 'employee' }))
  if (closed) throw sendError(closed)
  if (key) {
    const { rows } = await db.query('SELECT * FROM crm_messages WHERE conversation_id = $1 AND starts_with(client_key, $2) ORDER BY seq', [conv.id, `${key}:`])
    if (rows.length) return rows
  }
  if (comment && (file || replyTo.direction !== 'in')) throw badRequest('На комментарий можно ответить только текстом')
  if (comment && isPrivate) {
    if (Date.now() - new Date(replyTo.created_at).getTime() > instagram.COMMENT_MS) throw sendError('comment_old')
    if (!instagram.fitsText(body)) throw sendError('too_long')
    const { rows: [sent] } = await db.query(`SELECT 1 FROM crm_messages WHERE private_reply_to = $1 AND (status <> 'error' OR unclear)`, [replyTo.id])
    if (sent) throw sendError('comment_used')
  }
  if (file && adapter.fileProblem) {
    const problem = adapter.fileProblem(file)
    if (problem) throw sendError(problem)
  }
  // Instagram takes a file and a text as two messages
  const caption = file && channel.type === 'telegram' && body.length <= 1024
  const parts = [
    ...(file ? [{ body: caption ? body : '', file }] : []),
    ...(!body || caption ? [] : comment ? [body] : adapter.splitText(body)).map(t => ({ body: t })),
  ]
  const rows = []
  for (const [i, part] of parts.entries()) {
    const attachments = part.file ? [{ type: part.file.kind, name: part.file.name, mime: part.file.mime, size: Number(part.file.size), fileId: part.file.id, state: 'saved' }] : []
    const { rows: [m] } = await db.query(
      `INSERT INTO crm_messages (tenant_id, channel_id, conversation_id, kind, direction, author_type, author_id, body, attachments, reply_to, private_reply_to, status, client_key, meta, created_at)
       VALUES ($1, $2, $3, $4, 'out', $5, $6, $7, $8, $9, $10, 'queued', $11, $12, clock_timestamp()) RETURNING *`,
      [channel.tenant_id, channel.id, conv.id, comment && !isPrivate ? 'comment' : 'direct', author.type, author.id || null, part.body, JSON.stringify(attachments),
       replyTo?.id || null, comment && isPrivate ? replyTo.id : null, key ? `${key}:${i}` : null, meta])
    if (part.file) await db.query('UPDATE crm_files SET message_id = $2 WHERE id = $1', [part.file.id, m.id])
    rows.push(m)
  }
  await db.query('UPDATE crm_conversations SET last_message_at = now(), ai_due_at = NULL WHERE id = $1', [conv.id])
  if (author.type === 'employee') await personAnswered(db, conv, rules)
  return rows
}

/** The channel took it. May come twice — from the answer and from the echo. */
export async function markSent(db, m, { externalId }) {
  const { rows: [cur] } = await db.query('SELECT status, external_id FROM crm_messages WHERE id = $1 FOR UPDATE', [m.id])
  if (!cur || (cur.external_id && cur.external_id === externalId)) return
  // the echo came first and was taken for a message from the app
  if (externalId) await db.query(`DELETE FROM crm_messages WHERE channel_id = $1 AND external_id = $2 AND id <> $3 AND author_type = 'app'`, [m.channel_id, externalId, m.id])
  await db.query(
    `UPDATE crm_messages SET status = CASE WHEN status = 'read' THEN 'read' ELSE 'sent' END, external_id = coalesce($2, external_id), sent_at = coalesce(sent_at, now()), error = NULL, error_detail = NULL, unclear = false WHERE id = $1`,
    [m.id, externalId])
  const { rows: [conv] } = await db.query(
    // what the agent says while handing over is not an answer yet
    `UPDATE crm_conversations v SET waiting_since = CASE WHEN $2 = 'ai' AND mode <> 'ai' THEN waiting_since ELSE ${askedAfter('m.seq > $3')} END WHERE id = $1 RETURNING *`, [m.conversation_id, m.author_type, m.seq])
  const { rows: [channel] } = await db.query('SELECT type FROM crm_channels WHERE id = $1', [m.channel_id])
  const { rows: [told] } = await db.query('SELECT 1 FROM crm_activities WHERE message_id = $1', [m.id])
  if (told) return
  await addActivity(db, m.tenant_id, {
    leadId: conv.lead_id, contactId: conv.contact_id, type: 'message', direction: 'out', channel: sourceOf(channel, m.kind),
    authorId: m.author_type === 'employee' ? m.author_id : null, messageId: m.id, meta: m.author_type === 'ai' ? { ai: true } : {},
  })
}

/** Not delivered — or, `unclear`, nobody knows. */
export async function markFailed(db, m, err) {
  const { rowCount } = await db.query(
    `UPDATE crm_messages SET status = 'error', error = $2, error_detail = $3, unclear = $4 WHERE id = $1 AND status IN ('sending', 'queued')`,
    [m.id, err.code || 'unknown', String(err.detail || err.message || '').slice(0, 500), err.kind === 'unclear'])
  if (!rowCount) return // the echo has already said it is delivered
  await db.query(
    `UPDATE crm_conversations SET waiting_since = CASE WHEN last_inbound_at IS NOT NULL THEN coalesce(waiting_since, now()) ELSE waiting_since END, follow_up_at = NULL WHERE id = $1`, [m.conversation_id])
}

/** «Повторить»: only what failed, and what a person decided to send again. */
export async function retryMessage(db, channel, conv, m, rules) {
  if (m.status !== 'error') throw badRequest('Это сообщение не требует повтора')
  const closed = m.kind === 'comment' || m.private_reply_to ? commentState(channel, conv, rules) : (({ ok, code }) => (ok ? null : code))(sendState(channel, conv, rules))
  if (closed) throw sendError(closed)
  if (m.private_reply_to) {
    const { rows: [sent] } = await db.query(`SELECT 1 FROM crm_messages WHERE private_reply_to = $1 AND id <> $2 AND (status <> 'error' OR unclear)`, [m.private_reply_to, m.id])
    if (sent) throw sendError('comment_used')
  }
  const { rows: [row] } = await db.query(
    `UPDATE crm_messages SET status = 'queued', error = NULL, error_detail = NULL, unclear = false, attempts = 0, next_at = now() WHERE id = $1 RETURNING *`, [m.id])
  return row
}

export { ChannelError }
