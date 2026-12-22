// Who is writing: finds the student behind a Telegram account and builds the
// card staff see at the top of the topic.

import { escapeHtml as esc } from './botApi.js'
import { CATEGORIES } from './texts.js'

/**
 * Student id for a Telegram account, or null.
 *   1. the account linked after a password login in the mini app;
 *   2. the account that gets payment reminders from the main bot;
 *   3. the phone number shared through Telegram — only if exactly one student
 *      has it (parents often register several children with one number).
 */
export async function findStudentId(pool, tenantId, tgUserId, phone) {
  const { rows: [linked] } = await pool.query(
    `SELECT s.id FROM students s
      WHERE s.tenant_id = $1
        AND (s.data->>'telegramChatId' = $2::text
          OR s.id = (SELECT data->>'studentId' FROM employees
                      WHERE tenant_id = $1 AND telegram_user_id = $2::bigint AND role = 'student'))
      ORDER BY (s.data->>'telegramChatId' = $2::text) NULLS FIRST LIMIT 1`,
    [tenantId, String(tgUserId)]
  )
  if (linked) return linked.id
  const tail = String(phone || '').replace(/\D/g, '').slice(-9)
  if (tail.length < 9) return null
  const { rows } = await pool.query(
    'SELECT id FROM students WHERE tenant_id = $1 AND right(phone_digits, 9) = $2 LIMIT 2', [tenantId, tail]
  )
  return rows.length === 1 ? rows[0].id : null
}

async function loadStudent(pool, tenantId, studentId) {
  if (!studentId) return null
  const { rows: [row] } = await pool.query(
    `SELECT s.data,
            (SELECT b.data->>'name' FROM branches b WHERE b.tenant_id = s.tenant_id AND b.id = s.branch) AS branch_name,
            (SELECT coalesce(sum(p.amount), 0) FROM payments p
              WHERE p.tenant_id = s.tenant_id AND p.student_id = s.id AND p.type = 'income'
                AND coalesce(p.data->>'cancelled', 'false') <> 'true') AS paid
       FROM students s WHERE s.tenant_id = $1 AND s.id = $2`,
    [tenantId, studentId]
  )
  return row ? { ...row.data, branchName: row.branch_name || row.data.branch, paid: row.paid } : null
}

const STATUS = { active: 'активен', debtor: 'должник', frozen: 'заморожен', archived: 'в архиве' }
const money = (n) => `${(Number(n) || 0).toLocaleString('ru-RU')} сум`

/** HTML text of the ticket card, and a short name for the topic. */
export async function describeClient(pool, client, ticket) {
  const s = await loadStudent(pool, client.tenant_id, client.student_id)
  const lines = [`<b>Обращение №${ticket.id}</b>${ticket.category ? ` · ${CATEGORIES[ticket.category].ru}` : ''}`, '']
  if (s) {
    lines.push(`👤 <b>${esc(s.name)}</b>${s.status ? ` (${esc(STATUS[s.status] || s.status)})` : ''}`)
    if (s.branchName) lines.push(`📍 ${esc(s.branchName)}`)
    if (s.course) lines.push(`📚 ${esc(s.course)}`)
    if (s.group) lines.push(`👥 ${esc(s.group)}`)
    const price = Number(s.totalCoursePrice) || 0
    if (price > 0) {
      const debt = Math.max(0, price - s.paid)
      lines.push(debt > 0
        ? `💰 Долг ${money(debt)} из ${money(price)}${s.nextPaymentDate ? `, срок ${esc(s.nextPaymentDate)}` : ''}`
        : '💰 Оплачено полностью')
    }
    if (s.phone || client.phone) lines.push(`📞 ${esc(s.phone || client.phone)}`)
  } else {
    lines.push(`👤 <b>${esc(client.name)}</b>`, '⚠️ Не привязан к ученику')
    if (client.phone) lines.push(`📞 ${esc(client.phone)}`)
  }
  if (client.username) lines.push(`✈️ @${esc(client.username)}`)
  if (client.source_chat_id) {
    const { rows: [g] } = await pool.query(
      'SELECT title FROM support_groups WHERE tenant_id = $1 AND chat_id = $2', [client.tenant_id, client.source_chat_id])
    if (g?.title) lines.push(`↪️ Из группы «${esc(g.title)}»`)
  }
  if (ticket.assignee_name) lines.push('', `🙋 Отвечает: ${esc(ticket.assignee_name)}`)
  if (ticket.status === 'closed') lines.push('', `✅ Закрыто: ${esc(ticket.closed_by)}`)
  const title = [s?.name || client.name || `ID ${client.tg_user_id}`, s?.branchName].filter(Boolean).join(' · ')
  return { text: lines.join('\n'), title }
}
