// Open lessons (docs/ТЗ_CRM.md, section 5.2): the lesson with its seats, who
// is booked, and what follows — reminders, «Посетил урок», a missed lesson.
//
// booked → confirmed → came | missed | moved (to another lesson) | cancelled

import { notFound, badRequest } from '../lib/errors.js'
import { branchKey } from '../../shared/branchMatch.js'
import { addWorkMinutes } from '../../shared/workTime.js'
import { tx } from '../db.js'
import { tashkentClock } from '../automations.js'
import { normalizePhone } from '../lib/phone.js'
import { loadRules, workHours } from './rules.js'
import { createLead, findOrCreateContact } from './service.js'
import { codedPipeline } from './sales.js'
import { headOf, systemTask } from './plans.js'
import { lockLead, moveStage, systemNote } from './moves.js'
import { notify } from './notices.js'

export const BOOKING_STATUSES = ['booked', 'confirmed', 'came', 'missed', 'cancelled']
const HOLDS_SEAT = `status NOT IN ('moved', 'cancelled')`
const BEFORE_LESSON = ['inbox', 'new', 'in_work', 'qualified']
const HOUR = 3_600_000

/** 05.01, 18:00 — school time. */
export const when = (at) => {
  const d = new Date(new Date(at).getTime() + 5 * HOUR).toISOString()
  return `${d.slice(8, 10)}.${d.slice(5, 7)}, ${d.slice(11, 16)}`
}

export const mapLesson = (r) => ({
  id: r.id, branchId: r.branch_id, courseId: r.course_id, language: r.language, teacherId: r.teacher_id, startsAt: r.starts_at,
  seats: r.seats, note: r.note, cancelledAt: r.cancelled_at, ...(r.taken !== undefined && { taken: r.taken }),
})
export const mapBooking = (r) => ({
  id: r.id, lessonId: r.lesson_id, leadId: r.lead_id, status: r.status, markedBy: r.marked_by, markedAt: r.marked_at, createdAt: r.created_at,
  ...(r.starts_at !== undefined && { startsAt: r.starts_at, branchId: r.branch_id, courseId: r.course_id }),
})

/** SQL column: seats taken on lesson `alias`. */
export const TAKEN = (l) => `(SELECT count(*) FROM crm_lesson_bookings xb WHERE xb.lesson_id = ${l}.id AND xb.${HOLDS_SEAT})::int AS taken`

/** Lessons ahead with free places, for booking (people and the AI agent). */
export async function freeLessons(db, tenantId, { now = new Date(), days = 30, limit = 100 } = {}) {
  const { rows } = await db.query(
    `SELECT * FROM (SELECT l.*, ${TAKEN('l')} FROM crm_open_lessons l
        WHERE l.tenant_id = $1 AND l.cancelled_at IS NULL AND l.starts_at > $2 AND l.starts_at < $2::timestamptz + make_interval(days => $3)) x
      WHERE taken < seats ORDER BY starts_at LIMIT $4`, [tenantId, now, days, limit])
  return rows
}

/** Lessons of this deal, the newest first. */
export async function bookingsOf(db, leadId) {
  const { rows } = await db.query(
    `SELECT b.*, l.starts_at, l.branch_id, l.course_id FROM crm_lesson_bookings b JOIN crm_open_lessons l ON l.id = b.lesson_id
      WHERE b.lead_id = $1 ORDER BY l.starts_at DESC, b.created_at DESC`, [leadId])
  return rows
}

/** Book a deal; a booking on another lesson ahead is moved here. */
export async function book(db, tenantId, { lessonId, leadId }, authorId = null, now = new Date()) {
  const lead = await lockLead(db, tenantId, leadId)
  if (!lead) throw notFound('Сделка не найдена')
  if (lead.funnel !== 'sales' || lead.kind !== 'open') throw badRequest('Записать можно только открытую сделку «Первичной продажи»')
  const { rows: [lesson] } = await db.query('SELECT * FROM crm_open_lessons WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [lessonId, tenantId])
  if (!lesson) throw notFound('Урок не найден')
  if (lesson.cancelled_at) throw badRequest('Урок отменён')
  if (new Date(lesson.starts_at) <= now) throw badRequest('Урок уже начался')
  const { rows: held } = await db.query(`SELECT * FROM crm_lesson_bookings WHERE lesson_id = $1 AND ${HOLDS_SEAT}`, [lessonId])
  const mine = held.find(b => b.lead_id === leadId)
  if (mine) return mine
  if (held.length >= lesson.seats) throw badRequest('На этом уроке нет свободных мест')

  const { rows: moved } = await db.query(
    `UPDATE crm_lesson_bookings b SET status = 'moved', marked_by = $2, marked_at = now() FROM crm_open_lessons l
      WHERE l.id = b.lesson_id AND b.lead_id = $1 AND b.status IN ('booked', 'confirmed') RETURNING b.id`, [leadId, authorId])
  const { rows: [booking] } = await db.query(
    'INSERT INTO crm_lesson_bookings (tenant_id, lesson_id, lead_id, created_by) VALUES ($1, $2, $3, $4) RETURNING *', [tenantId, lessonId, leadId, authorId])
  await db.query('UPDATE crm_leads SET branch_id = coalesce(branch_id, $2), course_id = coalesce(course_id, $3), language = coalesce(language, $4) WHERE id = $1',
    [leadId, lesson.branch_id, lesson.course_id, lesson.language])
  await db.query(`UPDATE crm_tasks SET done_at = now(), result = 'Записан на другой урок' WHERE lead_id = $1 AND done_at IS NULL AND starts_with(system_key, 'lesson')`, [leadId])
  await place(db, tenantId, lead, 'lesson_booked', authorId, `${moved.length ? 'Урок перенесён' : 'Запись на открытый урок'}: ${when(lesson.starts_at)}`)
  return booking
}

/** The stage a lesson leads to; a deal that has gone further, or is held by its payments, stays. */
async function place(db, tenantId, lead, code, authorId, body) {
  const sales = await codedPipeline(db, tenantId, 'sales')
  const from = { lesson_booked: BEFORE_LESSON.concat('lesson_visited'), lesson_visited: BEFORE_LESSON.concat('lesson_booked'), qualified: ['lesson_booked', 'lesson_visited'] }[code]
  if (sales?.stages[code] && lead.funnel === 'sales' && lead.kind === 'open' && !lead.stage_by_system && from.includes(lead.stage_code)) {
    return moveStage(db, tenantId, lead, sales.stages[code], { authorId, body, meta: { rule: 'lessons' } })
  }
  if (body) await systemNote(db, tenantId, lead, body, { rule: 'lessons' })
  return null
}

/**
 * Mark a booking. «Пришёл» and «Не пришёл» move the deal, and may be corrected.
 * Returns { booking, misses } — after the second miss the site offers to close.
 */
export async function mark(db, tenantId, bookingId, status, authorId, rules, now = new Date()) {
  const { rows: [b] } = await db.query(
    `SELECT b.*, l.starts_at, l.cancelled_at FROM crm_lesson_bookings b JOIN crm_open_lessons l ON l.id = b.lesson_id
      WHERE b.id = $1 AND b.tenant_id = $2 FOR UPDATE OF b`, [bookingId, tenantId])
  if (!b) throw notFound('Запись не найдена')
  if (!BOOKING_STATUSES.includes(status)) throw badRequest('Неизвестный статус')
  if (['moved', 'cancelled'].includes(b.status)) throw badRequest('Эта запись уже закрыта')
  if (status === 'missed' && new Date(b.starts_at) > now) throw badRequest('Урок ещё не начался')
  const missesOf = async () => (await db.query(`SELECT count(*)::int AS n FROM crm_lesson_bookings WHERE lead_id = $1 AND status = 'missed'`, [b.lead_id])).rows[0].n
  if (b.status === status) return { booking: b, misses: await missesOf() }
  const { rows: [booking] } = await db.query('UPDATE crm_lesson_bookings SET status = $2, marked_by = $3, marked_at = now() WHERE id = $1 RETURNING *', [bookingId, status, authorId])
  const lead = await lockLead(db, tenantId, b.lead_id)
  const misses = await missesOf()
  if (!lead) return { booking, misses }

  // An earlier mark, now corrected, no longer needs its task
  await db.query(
    `UPDATE crm_tasks SET done_at = now(), result = 'Закрыто системой' WHERE tenant_id = $1 AND done_at IS NULL AND system_key = ANY($2::text[])`,
    [tenantId, [`lesson-missed:${bookingId}`, `lesson-day:${bookingId}`, `lesson-hours:${bookingId}`]])
  const at = when(b.starts_at)
  if (status === 'came') await place(db, tenantId, lead, 'lesson_visited', authorId, `Пришёл на открытый урок ${at}`)
  else if (status === 'missed') {
    await place(db, tenantId, lead, 'qualified', authorId, misses > 1 ? `Не пришёл на открытый урок ${at}, уже ${misses}-й раз` : `Не пришёл на открытый урок ${at}`)
    if (lead.kind === 'open') {
      await systemTask(db, tenantId, {
        key: `lesson-missed:${bookingId}`, leadId: lead.id, contactId: lead.contact_id,
        assigneeId: lead.responsible_id || await headOf(db, tenantId, lead.branch_id), dueAt: addWorkMinutes(now, 120, workHours(rules)),
        text: misses > 1 ? 'Клиент не пришёл на урок второй раз: договориться о новом или закрыть сделку' : 'Перенести урок: клиент не пришёл',
      })
      // marked again after a correction: the task comes back
      await db.query('UPDATE crm_tasks SET done_at = NULL, result = NULL WHERE tenant_id = $1 AND system_key = $2', [tenantId, `lesson-missed:${bookingId}`])
    }
  } else if (status === 'cancelled') {
    await place(db, tenantId, lead, 'qualified', authorId, `Запись на урок ${at} отменена`)
  } else if (['came', 'missed'].includes(b.status)) {
    await place(db, tenantId, lead, 'lesson_booked', authorId, `Отметка об уроке ${at} снята`)
  } else await systemNote(db, tenantId, lead, `Клиент подтвердил урок ${at}`, { rule: 'lessons' })
  return { booking, misses }
}

/** The lesson won't take place: its clients go back and their managers rebook them. */
export async function cancelLesson(db, tenantId, lessonId, authorId, rules, now = new Date()) {
  const { rows: [lesson] } = await db.query('SELECT * FROM crm_open_lessons WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [lessonId, tenantId])
  if (!lesson) throw notFound('Урок не найден')
  if (lesson.cancelled_at) return lesson
  const { rows: held } = await db.query(`SELECT * FROM crm_lesson_bookings WHERE lesson_id = $1 AND status IN ('booked', 'confirmed')`, [lessonId])
  for (const b of held) {
    await mark(db, tenantId, b.id, 'cancelled', authorId, rules, now)
    const lead = await lockLead(db, tenantId, b.lead_id)
    if (lead) {
      await systemTask(db, tenantId, {
        key: `lesson-off:${b.id}`, leadId: lead.id, contactId: lead.contact_id, assigneeId: lead.responsible_id || await headOf(db, tenantId, lead.branch_id),
        text: `Урок ${when(lesson.starts_at)} отменён: предупредить клиента и записать на другой`, dueAt: addWorkMinutes(now, 30, workHours(rules)),
      })
    }
  }
  return (await db.query('UPDATE crm_open_lessons SET cancelled_at = now() WHERE id = $1 RETURNING *', [lessonId])).rows[0]
}

// ─── What time does ──────────────────────────────────────────────────────

const esc = (s) => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])

export function lessonReminder({ lang, soon, name, course, branch, address, at }) {
  const place = [branch, address].filter(Boolean).map(esc).join(', ')
  const lines = lang === 'uz' ? [
    soon ? '⏰ <b>Ochiq dars bugun</b>' : '🔔 <b>Ochiq dars yaqinlashdi</b>', '', `Assalomu alaykum${name ? `, ${esc(name)}` : ''}!`,
    course && `📚 Kurs: ${esc(course)}`, `🕒 Vaqti: <b>${at}</b>`, place && `📍 Manzil: ${place}`, '', 'Sizni kutamiz!',
  ] : [
    soon ? '⏰ <b>Открытый урок сегодня</b>' : '🔔 <b>Скоро открытый урок</b>', '', `Здравствуйте${name ? `, ${esc(name)}` : ''}!`,
    course && `📚 Курс: ${esc(course)}`, `🕒 Время: <b>${at}</b>`, place && `📍 Адрес: ${place}`, '', 'Ждём вас!',
  ]
  return lines.filter(l => typeof l === 'string').join('\n')
}

/**
 * Reminders the day before and some hours before, 9:00–21:00: by Telegram when
 * the client can be written to, else a task to call. Written down before
 * sending: a message may be lost, but never comes twice.
 */
export async function remindLessons(pool, tenantId, rules, { now = new Date(), send, loadTelegram, log = null } = {}) {
  const result = { sent: 0, tasks: 0 }
  const { hour } = tashkentClock(now)
  if (hour < 9 || hour >= 21) return result
  const { dayBefore, hoursBefore } = rules.lessons.params
  const { rows } = await pool.query(
    `SELECT b.*, l.starts_at, l.branch_id AS lesson_branch, l.language AS lesson_language, d.responsible_id, d.contact_id, d.branch_id, d.language,
            c.name, c.telegram_id, st.data->>'telegramChatId' AS chat, k.data->>'name' AS course
       FROM crm_lesson_bookings b JOIN crm_open_lessons l ON l.id = b.lesson_id JOIN crm_leads d ON d.id = b.lead_id AND d.deleted_at IS NULL
       LEFT JOIN crm_contacts c ON c.id = d.contact_id LEFT JOIN students st ON st.id = c.student_id LEFT JOIN courses k ON k.id = l.course_id
      WHERE b.tenant_id = $1 AND b.status IN ('booked', 'confirmed') AND l.cancelled_at IS NULL AND l.starts_at > $2 AND l.starts_at <= $2::timestamptz + interval '24 hours'`, [tenantId, now])
  // the hours-before one of an early lesson goes out in the evening before it
  const due = rows.map((r) => {
    const left = new Date(r.starts_at) - now
    const opens = new Date(r.starts_at).getTime() - hoursBefore * HOUR
    const early = tashkentClock(new Date(opens)).hour < 9
    if (!r.reminded_hours && left <= hoursBefore * HOUR && !(early && r.reminded_day)) return { ...r, soon: true }
    // booked less than a day ahead: they have just heard the time
    if (dayBefore && !r.reminded_day && left > hoursBefore * HOUR && new Date(r.starts_at) - new Date(r.created_at) > 24 * HOUR) return { ...r, soon: false }
    return null
  }).filter(Boolean)
  if (!due.length) return result
  const tg = loadTelegram ? await loadTelegram(tenantId) : {}
  const { rows: branches } = await pool.query(`SELECT id, data->>'name' AS name, data->>'slug' AS slug, data->>'address' AS address FROM branches WHERE tenant_id = $1`, [tenantId])
  for (const r of due) {
    try {
      const flag = r.soon ? 'reminded_hours' : 'reminded_day'
      const { rowCount } = await pool.query(`UPDATE crm_lesson_bookings SET reminded_day = true${r.soon ? ', reminded_hours = true' : ''} WHERE id = $1 AND NOT ${flag}`, [r.id])
      if (!rowCount) continue
      const branch = branches.find(b => branchKey(b.id, branches) === branchKey(r.lesson_branch, branches))
      const chat = r.telegram_id || r.chat
      const lang = r.language || r.lesson_language || 'ru'
      const text = lessonReminder({ lang, soon: r.soon, name: r.name, course: r.course, branch: branch?.name, address: branch?.address, at: when(r.starts_at) })
      if (send && tg?.botToken && chat && await send(tg.botToken, chat, text)) {
        result.sent++
        await systemNote(pool, tenantId, { id: r.lead_id, contact_id: r.contact_id }, `Напоминание об уроке ${when(r.starts_at)} отправлено в Telegram`, { rule: 'lessons' })
        continue
      }
      const latest = new Date(new Date(r.starts_at).getTime() - HOUR / 2)
      const made = await systemTask(pool, tenantId, {
        key: `lesson-${r.soon ? 'hours' : 'day'}:${r.id}`, leadId: r.lead_id, contactId: r.contact_id,
        assigneeId: r.responsible_id || await headOf(pool, tenantId, r.branch_id),
        text: `Позвонить и подтвердить открытый урок: ${when(r.starts_at)}`, dueAt: new Date(Math.min(latest, now.getTime() + (r.soon ? 0.5 : 3) * HOUR)),
      })
      if (made) result.tasks++
    } catch (err) { log?.error({ err, tenantId, bookingId: r.id }, 'lessons: reminder failed') }
  }
  return result
}

/** Nobody has marked who came: remind the branch administrators, else the head of sales. */
export async function remindUnmarked(pool, tenantId, rules, now = new Date()) {
  const { rows } = await pool.query(
    `SELECT l.id, l.branch_id, l.starts_at, count(*)::int AS n FROM crm_open_lessons l JOIN crm_lesson_bookings b ON b.lesson_id = l.id AND b.status IN ('booked', 'confirmed')
      WHERE l.tenant_id = $1 AND l.cancelled_at IS NULL AND l.starts_at <= $2 AND l.starts_at > $2::timestamptz - interval '3 days' GROUP BY l.id`,
    [tenantId, new Date(now.getTime() - rules.lessons.params.unmarkedHours * HOUR)])
  if (!rows.length) return 0
  const { rows: branches } = await pool.query(`SELECT id, data->>'name' AS name, data->>'slug' AS slug FROM branches WHERE tenant_id = $1`, [tenantId])
  const { rows: admins } = await pool.query(
    `SELECT id, data->>'branch' AS branch FROM employees WHERE tenant_id = $1 AND data->>'role' = 'branch_admin' AND coalesce(status, 'active') = 'active' AND coalesce(data->>'deleted', 'false') <> 'true'`, [tenantId])
  let told = 0
  for (const l of rows) {
    const key = branchKey(l.branch_id, branches)
    const local = admins.filter(a => branchKey(a.branch, branches) === key).map(a => a.id)
    for (const id of local.length ? local : [await headOf(pool, tenantId, l.branch_id)]) {
      if (await notify(pool, tenantId, id, { type: 'lesson_unmarked', key: `lesson:${l.id}`, data: { lessonId: l.id, startsAt: l.starts_at, count: l.n } })) told++
    }
  }
  return told
}

// ─── The AI agent ────────────────────────────────────────────────────────

/** Lessons it may offer, as lines for its instructions; null while the rule is off. */
export async function agentLessons(db, tenantId, now = new Date()) {
  if (!(await loadRules(db, tenantId)).lessons.enabled) return null
  const rows = await freeLessons(db, tenantId, { now: new Date(now.getTime() + 2 * HOUR), days: 14, limit: 30 })
  if (!rows.length) return []
  const names = async (table) => (await db.query(`SELECT id, data->>'name' AS name, data->>'slug' AS slug FROM ${table} WHERE tenant_id = $1`, [tenantId])).rows
  const [branches, courses] = [await names('branches'), await names('courses')]
  return rows.map(l => [
    `lesson_id=${l.id}`, when(l.starts_at), courses.find(c => c.id === l.course_id)?.name,
    branches.find(b => branchKey(b.id, branches) === branchKey(l.branch_id, branches))?.name,
    l.language && { ru: 'на русском', uz: 'на узбекском' }[l.language], `свободно мест: ${l.seats - l.taken}`,
  ].filter(Boolean).join(' · '))
}

/** Book the client the agent talks to; without an open deal a new one is made. */
export async function agentBook(pool, tenantId, { lessonId, phone, name, channel }) {
  return tx(pool, async (db) => {
    const rules = await loadRules(db, tenantId)
    if (!rules.lessons.enabled) return null
    const { contact } = await findOrCreateContact(db, tenantId, { name: name || '', phone, source: channel })
    const { rows: [open] } = await db.query(
      `SELECT l.id FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
        WHERE l.contact_id = $1 AND l.deleted_at IS NULL AND p.code = 'sales' AND s.kind = 'open' ORDER BY l.created_at DESC LIMIT 1`, [contact.id])
    const lead = open || await createLead(db, tenantId, { source: channel, title: name || contact.name || `+${normalizePhone(phone)}`, contactId: contact.id, note: 'Записал ИИ-агент' }, null, { rules })
    return book(db, tenantId, { lessonId, leadId: lead.id })
  })
}
