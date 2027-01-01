// «Чаты» (docs/ТЗ_CRM.md, section 10.1). A chat is seen with the same rights
// as its deal. What a channel allows right now is counted in crm/chats.js.
//
//   GET    /api/crm/chats?tab=mine|waiting|all&q=&channel=&contactId=&leadId=&after=
//   GET    /api/crm/chats/counts
//   GET    /api/crm/chats/:id
//   GET    /api/crm/chats/:id/messages?before=
//   POST   /api/crm/chats/:id/messages   { text, key, replyTo, isPrivate }
//   POST   /api/crm/chats/:id/files?name=&type=&key=&text=   the file itself as the body
//   POST   /api/crm/chats/:id/read       { done } — done: «Ответ не нужен»
//   POST   /api/crm/chats/:id/mode       { mode: ai | human | off }
//   POST   /api/crm/chats/:id/lead       «Создать сделку»
//   POST   /api/crm/messages/:id/retry
//   POST   /api/crm/messages/:id/comment { action: hide | unhide | delete }
//   GET|POST /api/crm/templates, PATCH|DELETE /api/crm/templates/:id

import { tx } from '../../db.js'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { isUuid } from '../../crm/leadQuery.js'
import { maskPhones } from '../../crm/access.js'
import { ADAPTERS, dropFiles, ensureLead, getChannel, queueMessage, retryMessage, sendState, setMode } from '../../crm/chats.js'
import { saveFile } from '../../crm/chatFiles.js'
import { ChannelError } from '../../crm/channels/common.js'
import * as instagram from '../../crm/channels/instagram.js'
import { crmGuards } from './guard.js'

const MAX_FILE = 25 * 1024 * 1024
const PAGE = 40
const MESSAGES = 50

const FROM = `crm_conversations v
  JOIN crm_channels h ON h.id = v.channel_id
  JOIN crm_contacts c ON c.id = v.contact_id
  LEFT JOIN crm_leads l ON l.id = v.lead_id AND l.deleted_at IS NULL
  LEFT JOIN crm_stages s ON s.id = l.stage_id`
const FIELDS = `v.*, h.type AS channel_type, h.name AS channel_name, c.name AS contact_name, c.phones, c.student_id,
  l.title AS lead_title, l.responsible_id AS lead_responsible, c.responsible_id AS contact_responsible, s.name AS stage_name, s.color AS stage_color, s.kind AS stage_kind`

export default async function crmChatRoutes(app, { pool, config }) {
  const { chat, templates } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId
  const me = (req) => req.user.employeeId
  const uuid = (req) => {
    if (!isUuid(req.params.id)) throw badRequest('Некорректный id')
    return req.params.id
  }
  // the switch is off → there is no such section
  const on = (req) => { if (!req.crm.rules.chats.enabled) throw notFound('Раздел «Чаты» выключен') }
  const seen = { preHandler: [...chat.preHandler, async (req) => on(req)] }

  const mapLast = (scope, m) => (m ? {
    text: m.deleted_at ? '' : scope.hidePhones ? maskPhones(m.body) : m.body, kind: m.kind, direction: m.direction, authorType: m.author_type,
    attachment: m.attachments[0]?.type || null, status: m.status, unsent: !!m.deleted_at, at: m.created_at,
  } : null)

  const mapChat = (req, r) => {
    const { scope } = req.crm
    return {
      id: r.id, channel: { id: r.channel_id, type: r.channel_type, name: r.channel_name }, username: r.username,
      contact: { id: r.contact_id, name: scope.hidePhones ? maskPhones(r.contact_name || r.name) : r.contact_name || r.name, phone: scope.hidePhones ? null : r.phones[0] || null, studentId: r.student_id },
      lead: r.lead_title == null ? null : { id: r.lead_id, title: scope.hidePhones ? maskPhones(r.lead_title) : r.lead_title, stage: { name: r.stage_name, color: r.stage_color, kind: r.stage_kind } },
      responsibleId: r.lead_title == null ? r.contact_responsible : r.lead_responsible,
      unread: r.unread, waitingSince: r.waiting_since, lastMessageAt: r.last_message_at, lastInboundAt: r.last_inbound_at,
      // a pause that is over ends with the client's next message
      mode: r.mode === 'human' && r.ai_resume_at && new Date(r.ai_resume_at) <= new Date() ? 'ai' : r.mode, aiResumeAt: r.ai_resume_at, aiBusy: !!r.ai_due_at && r.mode === 'ai', handoffReason: scope.hidePhones ? maskPhones(r.handoff_reason) : r.handoff_reason,
      last: mapLast(scope, r.last),
    }
  }

  const mapMessage = (scope, m) => ({
    id: m.id, seq: Number(m.seq), kind: m.kind, direction: m.direction, authorType: m.author_type, authorId: m.author_id,
    text: scope.hidePhones ? maskPhones(m.body) : m.body, attachments: m.attachments.map(({ url, ref, ...a }) => ({ ...a, ...(a.state === 'link' && { url }) })),
    replyTo: m.reply_to, privateReply: !!m.private_reply_to, status: m.status, error: m.error, errorDetail: m.error_detail, unclear: m.unclear,
    unsent: !!m.deleted_at, at: m.created_at, readAt: m.read_at,
    transcript: m.meta.transcript ? (scope.hidePhones ? maskPhones(m.meta.transcript) : m.meta.transcript) : null,
    edited: !!m.meta.edited, reaction: m.meta.reaction || null, media: m.meta.media || null, ad: m.meta.ad || null, story: !!m.meta.story, mention: !!m.meta.mention,
    unsupported: !!m.meta.unsupported, hidden: !!m.meta.hidden, removed: !!m.meta.removed, start: m.meta.start || null, followUp: !!m.meta.followUp,
    actions: (m.meta.actions || []).map(a => (scope.hidePhones ? maskPhones(a.text) : a.text)),
    // the one private answer to a comment: until when it may be written
    privateUntil: m.kind === 'comment' && m.direction === 'in' && !m.answered_privately ? new Date(new Date(m.created_at).getTime() + instagram.COMMENT_MS) : null,
    answeredPrivately: !!m.answered_privately,
  })

  /** The chat, if this person may see it. */
  async function chatRow(db, req, id, { lock = false } = {}) {
    const params = [id, T(req)]
    const { rows: [r] } = await db.query(
      `SELECT ${FIELDS} FROM ${FROM} WHERE v.id = $1 AND v.tenant_id = $2 AND ${req.crm.scope.chat(params)} ${lock ? 'FOR UPDATE OF v' : ''}`, params)
    if (!r) throw notFound('Чат не найден')
    return r
  }

  /** Change a chat: fn(db, conv, channel). */
  const change = (req, fn, id = uuid(req)) => tx(pool, async (db) => {
    const conv = await chatRow(db, req, id, { lock: true })
    return fn(db, conv, await getChannel(db, config, conv.channel_id))
  })

  // ─── The list ──────────────────────────────────────────────────────────

  const MINE = (p) => `(CASE WHEN l.id IS NULL THEN c.responsible_id ELSE l.responsible_id END) = ${p}`

  app.get('/api/crm/chats', seen, async (req) => {
    const { scope } = req.crm
    const q = req.query
    const params = [T(req)]
    const add = (v) => `$${params.push(v)}`
    const where = ['v.tenant_id = $1', scope.chat(params)]
    if (q.tab === 'mine') where.push(MINE(add(me(req))))
    if (q.tab === 'waiting') where.push('v.waiting_since IS NOT NULL')
    if (q.channel) where.push(`h.type = ${add(String(q.channel))}`)
    if (q.contactId) { if (!isUuid(q.contactId)) throw badRequest('contactId'); where.push(`v.contact_id = ${add(q.contactId)}`) }
    if (q.leadId) { if (!isUuid(q.leadId)) throw badRequest('leadId'); where.push(`v.lead_id = ${add(q.leadId)}`) }
    const text = String(q.q || '').trim().slice(0, 100)
    if (text) {
      const like = add(`%${text.replace(/[\\%_]/g, '\\$&')}%`)
      const phone = /^[\d\s()+-]+$/.test(text) ? text.replace(/\D/g, '').slice(-9) : ''
      const digits = text.replace(/\D/g, '')
      const any = [`c.name ILIKE ${like}`, `v.name ILIKE ${like}`, `v.username ILIKE ${like}`]
      // who doesn't see phones must not find them out by searching
      if (!(scope.hidePhones && digits.length > 3)) {
        if (text.length >= 3) any.push(`v.id IN (SELECT m.conversation_id FROM crm_messages m WHERE m.tenant_id = $1 AND m.body ILIKE ${like})`)
        if (phone.length >= 4) any.push(`EXISTS (SELECT 1 FROM unnest(c.phones) ph WHERE ph LIKE ${add(`%${phone}%`)})`)
      }
      where.push(`(${any.join(' OR ')})`)
    }
    // who waits longest is first
    const waiting = q.tab === 'waiting'
    const key = waiting ? 'v.waiting_since' : 'v.last_message_at'
    if (q.after) {
      const [at, id] = String(q.after).split('|')
      if (Number.isNaN(Date.parse(at)) || !isUuid(id)) throw badRequest('after')
      where.push(`(${key}, v.id) ${waiting ? '>' : '<'} (${add(at)}::timestamptz, ${add(id)}::uuid)`)
    }
    const order = waiting ? 'ASC' : 'DESC'
    const { rows } = await pool.query(
      `SELECT x.*, to_jsonb(y) AS last FROM (
         SELECT ${FIELDS}, ${key}::text AS cursor_at FROM ${FROM} WHERE ${where.join(' AND ')} ORDER BY ${key} ${order}, v.id ${order} LIMIT ${PAGE + 1}) x
       LEFT JOIN LATERAL (SELECT body, kind, direction, author_type, attachments, status, deleted_at, created_at FROM crm_messages m WHERE m.conversation_id = x.id ORDER BY seq DESC LIMIT 1) y ON true
       ORDER BY x.cursor_at::timestamptz ${order}, x.id ${order}`, params)
    const page = rows.slice(0, PAGE)
    return { items: page.map(r => mapChat(req, r)), next: rows.length > PAGE ? `${page.at(-1).cursor_at}|${page.at(-1).id}` : null }
  })

  app.get('/api/crm/chats/counts', seen, async (req) => {
    const params = [T(req), me(req)]
    const { rows: [r] } = await pool.query(
      `SELECT count(*)::int AS waiting, (count(*) FILTER (WHERE ${MINE('$2')}))::int AS mine FROM ${FROM}
        WHERE v.tenant_id = $1 AND v.waiting_since IS NOT NULL AND $2::text IS NOT NULL AND ${req.crm.scope.chat(params)}`, params)
    return r
  })

  // ─── One chat ──────────────────────────────────────────────────────────

  async function view(db, req, r) {
    const { rows: [h] } = await db.query('SELECT * FROM crm_channels WHERE id = $1', [r.channel_id])
    const { rows: [last] } = await db.query('SELECT body, kind, direction, author_type, attachments, status, deleted_at, created_at FROM crm_messages WHERE conversation_id = $1 ORDER BY seq DESC LIMIT 1', [r.id])
    return {
      ...mapChat(req, { ...r, last }), send: sendState(h, r, req.crm.rules),
      aiWorks: !!req.crm.rules.chats.params.ai && h.can_send && h.status !== 'off', // is there an agent to take the chat from
    }
  }

  app.get('/api/crm/chats/:id', seen, async (req) => view(pool, req, await chatRow(pool, req, uuid(req))))

  app.get('/api/crm/chats/:id/messages', seen, async (req) => {
    const conv = await chatRow(pool, req, uuid(req))
    const before = Number(req.query.before) || null
    const { rows } = await pool.query(
      `SELECT m.*, EXISTS (SELECT 1 FROM crm_messages p WHERE p.private_reply_to = m.id AND (p.status <> 'error' OR p.unclear)) AS answered_privately
         FROM crm_messages m WHERE m.conversation_id = $1 AND ($2::bigint IS NULL OR m.seq < $2) ORDER BY m.seq DESC LIMIT ${MESSAGES + 1}`, [conv.id, before])
    return { items: rows.slice(0, MESSAGES).reverse().map(m => mapMessage(req.crm.scope, m)), more: rows.length > MESSAGES }
  })

  app.post('/api/crm/chats/:id/messages', {
    ...seen,
    schema: { body: { type: 'object', required: ['text', 'key'], properties: {
      text: { type: 'string', minLength: 1, maxLength: 8000 }, key: { type: 'string', minLength: 8, maxLength: 64, pattern: '^[\\w-]+$' }, replyTo: { type: 'string' }, isPrivate: { type: 'boolean' },
    } } },
  }, async (req, reply) => {
    const { text, key, replyTo, isPrivate } = req.body
    const rows = await change(req, async (db, conv, channel) => {
      let parent = null
      if (replyTo) {
        if (!isUuid(replyTo)) throw badRequest('replyTo')
        parent = (await db.query('SELECT * FROM crm_messages WHERE id = $1 AND conversation_id = $2', [replyTo, conv.id])).rows[0]
        if (!parent) throw notFound('Сообщение не найдено')
      }
      return queueMessage(db, channel, conv, { text, key, replyTo: parent, isPrivate, author: { type: 'employee', id: me(req) }, rules: req.crm.rules })
    })
    app.chats.kick('send')
    return reply.code(201).send({ items: rows.map(m => mapMessage(req.crm.scope, m)) })
  })

  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: MAX_FILE }, (req, body, done) => done(null, body))
  app.post('/api/crm/chats/:id/files', { ...seen, bodyLimit: MAX_FILE }, async (req, reply) => {
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw badRequest('Пустой файл')
    const key = String(req.query.key || '')
    if (!/^[\w-]{8,64}$/.test(key)) throw badRequest('key')
    let saved = null
    try {
      const rows = await change(req, async (db, conv, channel) => {
        const { rows: sent } = await db.query('SELECT * FROM crm_messages WHERE conversation_id = $1 AND starts_with(client_key, $2) ORDER BY seq', [conv.id, `${key}:`])
        if (sent.length) return sent
        saved = await saveFile(db, config, { tenantId: T(req), contactId: conv.contact_id, name: req.query.name, mime: String(req.query.type || '').slice(0, 100), buf: req.body, uploadedBy: me(req) })
        return queueMessage(db, channel, conv, { text: String(req.query.text || '').slice(0, 8000), file: saved, key, author: { type: 'employee', id: me(req) }, rules: req.crm.rules })
      })
      app.chats.kick('send')
      return reply.code(201).send({ items: rows.map(m => mapMessage(req.crm.scope, m)) })
    } catch (err) {
      if (saved) await dropFiles(config, T(req), [saved.id])
      throw err
    }
  })

  app.post('/api/crm/chats/:id/read', { ...seen, schema: { body: { type: 'object', properties: { done: { type: 'boolean' } } } } }, async (req) => change(req, async (db, conv) => {
    await db.query('UPDATE crm_conversations SET unread = 0, waiting_since = CASE WHEN $2 THEN NULL ELSE waiting_since END, ai_due_at = CASE WHEN $2 THEN NULL ELSE ai_due_at END WHERE id = $1 AND (unread > 0 OR $2)', [conv.id, req.body?.done === true])
    return { ok: true }
  }))

  app.post('/api/crm/chats/:id/mode', { ...seen, schema: { body: { type: 'object', required: ['mode'], properties: { mode: { enum: ['ai', 'human', 'off'] } } } } }, async (req) => {
    const out = await change(req, async (db, conv, channel) => {
      await setMode(db, channel, conv, req.body.mode, { rules: req.crm.rules, authorId: me(req) })
      return view(db, req, await chatRow(db, req, conv.id))
    })
    app.chats.kick('ai')
    return out
  })

  app.post('/api/crm/chats/:id/lead', { ...seen }, async (req) => {
    if (req.crm.scope.readOnly) throw forbidden('Доступен только просмотр')
    return change(req, async (db, conv, channel) => {
      await ensureLead(db, channel, conv, { rules: req.crm.rules, authorId: me(req), scope: req.crm.scope, force: true })
      return view(db, req, await chatRow(db, req, conv.id))
    })
  })

  // ─── One message ───────────────────────────────────────────────────────

  async function messageRow(req) {
    const { rows: [m] } = await pool.query('SELECT * FROM crm_messages WHERE id = $1 AND tenant_id = $2', [uuid(req), T(req)])
    if (!m) throw notFound('Сообщение не найдено')
    return m
  }

  app.post('/api/crm/messages/:id/retry', seen, async (req) => {
    const { conversation_id: id } = await messageRow(req)
    const row = await change(req, async (db, conv, channel) => {
      const { rows: [m] } = await db.query('SELECT * FROM crm_messages WHERE id = $1 FOR UPDATE', [req.params.id])
      return retryMessage(db, channel, conv, m, req.crm.rules)
    }, id)
    app.chats.kick('send')
    return mapMessage(req.crm.scope, row)
  })

  app.post('/api/crm/messages/:id/comment', { ...seen, schema: { body: { type: 'object', required: ['action'], properties: { action: { enum: ['hide', 'unhide', 'delete'] } } } } }, async (req) => {
    const { action } = req.body
    const m = await messageRow(req)
    const conv = await chatRow(pool, req, m.conversation_id)
    if (action === 'delete' && !req.crm.scope.canEditTemplates) throw forbidden('Удалять комментарии может руководитель или SMM')
    const channel = await getChannel(pool, config, conv.channel_id)
    const { moderate } = ADAPTERS[channel.type]
    if (m.kind !== 'comment' || m.direction !== 'in' || !moderate) throw badRequest('Это не комментарий клиента')
    if (!channel.can_send || channel.status !== 'ok') throw badRequest('Канал пока только принимает сообщения')
    try { await moderate(channel, m.external_id, action) } catch (err) {
      if (err instanceof ChannelError) throw badRequest(`Instagram отказал: ${err.detail}`)
      throw err
    }
    const patch = action === 'delete' ? { removed: true, removedBy: me(req) } : { hidden: action === 'hide' }
    const { rows: [row] } = await pool.query('UPDATE crm_messages SET meta = meta || $2::jsonb WHERE id = $1 RETURNING *', [m.id, JSON.stringify(patch)])
    return mapMessage(req.crm.scope, row)
  })

  // ─── Quick answers ─────────────────────────────────────────────────────

  const mapTemplate = (r) => ({ id: r.id, name: r.name, ru: r.body_ru, uz: r.body_uz })
  const body = { type: 'object', properties: { name: { type: 'string', minLength: 1, maxLength: 100 }, ru: { type: 'string', maxLength: 2000 }, uz: { type: 'string', maxLength: 2000 } } }

  app.get('/api/crm/templates', chat, async (req) =>
    (await pool.query('SELECT * FROM crm_templates WHERE tenant_id = $1 ORDER BY sort, created_at', [T(req)])).rows.map(mapTemplate))

  app.post('/api/crm/templates', { ...templates, schema: { body: { ...body, required: ['name'] } } }, async (req, reply) => {
    const { name, ru = '', uz = '' } = req.body
    if (!ru.trim() && !uz.trim()) throw badRequest('Напишите текст шаблона')
    const { rows: [r] } = await pool.query(
      `INSERT INTO crm_templates (tenant_id, name, body_ru, body_uz, sort, created_by) VALUES ($1, $2, $3, $4, (SELECT coalesce(max(sort), 0) + 1 FROM crm_templates WHERE tenant_id = $1), $5) RETURNING *`,
      [T(req), name.trim(), ru.trim(), uz.trim(), me(req)])
    return reply.code(201).send(mapTemplate(r))
  })

  app.patch('/api/crm/templates/:id', { ...templates, schema: { body } }, async (req) => {
    const { name, ru, uz } = req.body
    const { rows: [r] } = await pool.query(
      `UPDATE crm_templates SET name = coalesce($3, name), body_ru = coalesce($4, body_ru), body_uz = coalesce($5, body_uz) WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      [uuid(req), T(req), name?.trim() ?? null, ru?.trim() ?? null, uz?.trim() ?? null])
    if (!r) throw notFound('Шаблон не найден')
    return mapTemplate(r)
  })

  app.delete('/api/crm/templates/:id', templates, async (req) => {
    const { rowCount } = await pool.query('DELETE FROM crm_templates WHERE id = $1 AND tenant_id = $2', [uuid(req), T(req)])
    if (!rowCount) throw notFound('Шаблон не найден')
    return { ok: true }
  })
}
