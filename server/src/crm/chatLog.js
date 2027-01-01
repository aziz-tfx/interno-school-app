// The agent's log (the «ИИ-агент» page) for chats that live in the CRM: the
// same shape as the conversations it keeps for amoCRM, ids are `crm:<chat id>`.

import { setMode } from './chats.js'
import { loadRules } from './rules.js'
import { tx } from '../db.js'

const channelOf = (r) => (r.type === 'instagram' && r.last_kind === 'comment' ? 'comment' : r.type)
const item = (r) => ({
  id: `crm:${r.id}`, crm: true, leadId: r.lead_id, contactId: r.contact_id, contactName: r.contact_name || r.name || (r.username ? `@${r.username}` : null), channel: channelOf(r),
  replies: r.ai_replies_total, messagesCount: r.total, paused: r.mode !== 'ai', handoffReason: r.handoff_reason, lastError: r.ai_error,
  phoneCaptured: (r.phones || []).length > 0, promptTokens: r.ai_usage?.prompt || 0, completionTokens: r.ai_usage?.completion || 0,
  updatedAt: r.last_message_at.toISOString(),
})

/** Chats the agent has spoken in since `since`, of those this person may see (crm/access.js). */
export async function chatLog(db, tenantId, scope, since, id = null) {
  const params = [tenantId, since, id]
  const { rows } = await db.query(
    `SELECT v.*, h.type, c.name AS contact_name, c.phones, x.total, x.ai_replies_total, y.body AS last_body, y.direction AS last_direction, y.kind AS last_kind
       FROM crm_conversations v JOIN crm_channels h ON h.id = v.channel_id JOIN crm_contacts c ON c.id = v.contact_id
       LEFT JOIN crm_leads l ON l.id = v.lead_id AND l.deleted_at IS NULL
       CROSS JOIN LATERAL (SELECT count(*)::int AS total, (count(*) FILTER (WHERE m.author_type = 'ai'))::int AS ai_replies_total FROM crm_messages m WHERE m.conversation_id = v.id) x
       LEFT JOIN LATERAL (SELECT body, direction, kind FROM crm_messages m WHERE m.conversation_id = v.id ORDER BY seq DESC LIMIT 1) y ON true
      WHERE v.tenant_id = $1 AND ${scope.chat(params)} AND v.last_message_at >= $2 AND ($3::uuid IS NULL OR v.id = $3) AND (x.ai_replies_total > 0 OR v.handoff_reason IS NOT NULL OR v.ai_error IS NOT NULL)
      ORDER BY v.last_message_at DESC LIMIT 1000`, params)
  return rows.map(r => ({ ...item(r), messages: r.last_direction ? [{ role: r.last_direction === 'in' ? 'user' : 'assistant', text: r.last_body }] : [] }))
}

export async function chatLogItem(db, tenantId, scope, id) {
  const [head] = await chatLog(db, tenantId, scope, '2000-01-01', id)
  if (!head) return null
  const { rows } = await db.query('SELECT * FROM crm_messages WHERE conversation_id = $1 ORDER BY seq DESC LIMIT 200', [id])
  return { ...head, messages: rows.reverse().map(m => ({
    role: m.direction === 'in' ? 'user' : 'assistant', text: m.meta.transcript || m.body, at: m.created_at.toISOString(), actions: m.meta.actions || [],
    ...(m.meta.transcript && { voice: true }), ...(m.meta.followUp && { followUp: true }),
  })) }
}

export const pauseChat = (pool, tenantId, scope, id, paused) => tx(pool, async (db) => {
  const params = [id, tenantId]
  const { rows: [conv] } = await db.query(
    `SELECT v.* FROM crm_conversations v JOIN crm_contacts c ON c.id = v.contact_id LEFT JOIN crm_leads l ON l.id = v.lead_id AND l.deleted_at IS NULL
      WHERE v.id = $1 AND v.tenant_id = $2 AND ${scope.chat(params)} FOR UPDATE OF v`, params)
  if (!conv) return false
  const { rows: [channel] } = await db.query('SELECT * FROM crm_channels WHERE id = $1', [conv.channel_id])
  await setMode(db, channel, conv, paused ? 'off' : 'ai', { rules: await loadRules(db, tenantId) })
  return true
})
