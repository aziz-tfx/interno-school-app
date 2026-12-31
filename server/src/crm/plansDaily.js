// What time itself changes in «Контроль постоплат»:
//
//   recalcPlans      after midnight: due soon → overdue, broken promises, ended
//                    freezes, today's tasks
//   remindStudents   9:00–21:00 Tashkent: 3 and 1 days before, on the day, on
//                    the 1st, 3rd and 7th day overdue — about the nearest part
//
// Both are safe to repeat: a reminder of a given day is written down before it
// is sent, so it goes out once whatever the restarts.

import { tx } from '../db.js'
import { claimDailyRun, tashkentClock } from '../automations.js'
import { REMINDER_DAYS, addDays, diffDays, paymeUrl } from '../../shared/paymentPlan.js'
import { headOf, planEvent, syncStudentPlan, systemTask, tashkentDay } from './plans.js'

const FROM_HOUR = 9
const TO_HOUR = 21

async function schools(pool, tenantIds) {
  const { rows } = await pool.query(`SELECT tenant_id FROM crm_rules WHERE key = 'payment_plans' AND enabled AND ($1::text[] IS NULL OR tenant_id = ANY($1))`, [tenantIds || null])
  return rows.map(r => r.tenant_id)
}

/** Recalculate everybody who still pays. */
export async function recalcPlans(pool, { now = new Date(), log = null, tenantIds = null } = {}) {
  let done = 0
  for (const tenantId of await schools(pool, tenantIds)) {
    const { rows } = await pool.query(`SELECT student_id FROM payment_plans WHERE tenant_id = $1 AND status = 'active' AND state IS DISTINCT FROM 'paid'`, [tenantId])
    for (const { student_id: studentId } of rows) {
      try {
        await tx(pool, db => syncStudentPlan(db, tenantId, studentId, { now }))
        done++
      } catch (err) { log?.error({ err, tenantId, studentId }, 'payment plans: recalculation failed') }
    }
  }
  return done
}

const esc = (s) => String(s ?? '').replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c])
const money = (n) => Math.round(n).toLocaleString('ru-RU').replace(/[\u00a0\u202f]/g, ' ')
const dmy = (d) => d.split('-').reverse().join('.')
const ruDays = (n) => (n % 10 === 1 && n % 100 !== 11 ? 'день' : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 12 || n % 100 > 14) ? 'дня' : 'дней')

/** The message of a given day: the nearest part first, the whole rest on its own line. */
export function reminderText({ lang, days, name, course, amount, date, rest, link }) {
  const n = Math.abs(days)
  const uz = lang === 'uz'
  const head = uz
    ? (days < 0 ? `🔴 <b>To'lov muddati ${n} kun o'tdi</b>` : days === 0 ? "🟡 <b>Bugun to'lov kuni</b>" : `🔔 <b>To'lovgacha ${n} kun qoldi</b>`)
    : (days < 0 ? `🔴 <b>Оплата просрочена на ${n} ${ruDays(n)}</b>` : days === 0 ? '🟡 <b>Сегодня день оплаты</b>' : `🔔 <b>Оплата через ${n} ${ruDays(n)}</b>`)
  const lines = uz ? [
    head, '', `Assalomu alaykum, ${esc(name)}!`, course && `📚 Kurs: ${esc(course)}`,
    `💰 To'lash kerak: <b>${money(amount)} so'm</b>`, `📅 Muddat: ${dmy(date)}`, rest > amount && `Kurs bo'yicha jami qoldiq: ${money(rest)} so'm`,
    link && `\n💳 Onlayn to'lash: ${link}`,
  ] : [
    head, '', `Здравствуйте, ${esc(name)}!`, course && `📚 Курс: ${esc(course)}`,
    `💰 К оплате: <b>${money(amount)} сум</b>`, `📅 Срок: ${dmy(date)}`, rest > amount && `Весь остаток за курс: ${money(rest)} сум`,
    link && `\n💳 Оплатить онлайн: ${link}`,
  ]
  return lines.filter(l => l !== false && l !== undefined && l !== null && l !== '' || l === '').join('\n')
}

/**
 * Today's reminders. @returns {{ sent, tasks, errors }}; dryRun counts only.
 * deps: { send(botToken, chatId, text), loadTelegram(tenantId), loadPayme(tenantId) }
 */
export async function remindStudents(pool, { now = new Date(), send, loadTelegram, loadPayme = async () => ({}), dryRun = false, tenantIds = null, log = null }) {
  const result = { sent: 0, tasks: 0, errors: 0 }
  const { hour } = tashkentClock(now)
  if (hour < FROM_HOUR || hour >= TO_HOUR) return result
  const today = tashkentDay(now)
  for (const tenantId of await schools(pool, tenantIds)) {
    const { rows: [settings] } = await pool.query('SELECT data FROM automation_settings WHERE id = $1', [tenantId])
    if (settings?.data?.studentReminders === false) continue
    const { rows } = await pool.query(
      `SELECT p.*, n.due_date, n.rest AS part_rest, r.rest AS all_rest, s.data AS student, l.contact_id, l.language,
              (SELECT x.data->>'contractLang' FROM payments x WHERE x.student_id = p.student_id AND x.type = 'income' AND x.data->>'contractLang' IS NOT NULL ORDER BY x.pay_date DESC LIMIT 1) AS contract_lang
         FROM payment_plans p JOIN students s ON s.id = p.student_id LEFT JOIN crm_leads l ON l.id = p.lead_id
         JOIN LATERAL (SELECT i.due_date, i.amount - i.paid_amount AS rest FROM payment_installments i
                        WHERE i.plan_id = p.id AND i.paid_amount < i.amount ORDER BY i.due_date, i.seq LIMIT 1) n ON true
         JOIN LATERAL (SELECT sum(i.amount - i.paid_amount) AS rest FROM payment_installments i WHERE i.plan_id = p.id) r ON true
        WHERE p.tenant_id = $1 AND p.status = 'active' AND p.promise IS NULL AND n.due_date = ANY($2::date[])
          AND coalesce(s.status, '') NOT IN ('frozen', 'archived')
          AND NOT EXISTS (SELECT 1 FROM payment_plan_events e WHERE e.plan_id = p.id AND e.key = 'reminder:' || $3)`,
      [tenantId, REMINDER_DAYS.map(d => addDays(today, d)), today])
    if (!rows.length) continue
    const [tg, payme] = await Promise.all([loadTelegram(tenantId), loadPayme(tenantId)])
    for (const row of rows) {
      const student = { ...row.student, id: row.student_id }
      const days = diffDays(today, row.due_date)
      const company = row.payer?.name || row.payer?.phone ? row.payer : null
      const chat = !company && tg.botToken && student.telegramChatId
      if (dryRun) { result[chat ? 'sent' : 'tasks']++; continue }
      try {
        // written down first: better a missed message than the same one twice
        if (!await planEvent(pool, row, 'reminder', { after: { days, date: row.due_date, amount: row.part_rest, telegram: !!chat }, key: `reminder:${today}` })) continue
        const link = payme.enabled && payme.merchantId
          ? paymeUrl({ merchantId: payme.merchantId, studentId: student.id, tenantId, amount: row.part_rest }, s => Buffer.from(s).toString('base64')) : null
        const lang = student.language || row.language || row.contract_lang || 'ru'
        const text = chat && reminderText({ lang, days, name: student.name, course: student.course, amount: row.part_rest, date: row.due_date, rest: row.all_rest, link })
        if (chat && await send(tg.botToken, student.telegramChatId, text)) {
          result.sent++
          await pool.query(`UPDATE students SET data = data || $2::jsonb WHERE id = $1`, [student.id, JSON.stringify({ lastStudentReminderDate: today })])
          continue
        }
        // from the first overdue day there is a call task anyway
        if (days < 0 && row.lead_id) continue
        const who = company ? `Плательщик — компания ${company.name || ''}${company.phone ? `, ${company.phone}` : ''}` : 'Сообщение ученику не дошло (нет Telegram)'
        const made = await systemTask(pool, tenantId, {
          key: `remind:${row.id}:${row.due_date}`, leadId: row.lead_id, contactId: row.contact_id, assigneeId: row.owner_id || await headOf(pool, tenantId, student.branch),
          dueAt: new Date(`${today}T18:00:00+05:00`) > now ? new Date(`${today}T18:00:00+05:00`) : new Date(`${addDays(today, 1)}T11:00:00+05:00`),
          text: `${who}. Напомнить об оплате: ${student.name || 'ученик'}, ${money(row.part_rest)} сум до ${dmy(row.due_date)}`,
        })
        if (made) result.tasks++
      } catch (err) {
        result.errors++
        log?.error({ err, tenantId, planId: row.id }, 'payment plans: reminder failed')
      }
    }
  }
  return result
}

/** Every 10 minutes: the day's recalculation once, the reminders until all are out. */
export function startPlansScheduler(pool, deps, log, { everyMs = 10 * 60_000 } = {}) {
  let busy = false
  const tick = async () => {
    if (busy) return
    busy = true
    try {
      if (await claimDailyRun(pool, 'payment-plans', tashkentClock().date)) log.info({ students: await recalcPlans(pool, { log }) }, 'payment plans: day started')
      if (deps) {
        const sent = await remindStudents(pool, { ...deps, log })
        if (sent.sent || sent.tasks || sent.errors) log.info({ sent }, 'payment plans: reminders')
      }
    } catch (err) {
      log.error({ err }, 'payment plans: daily run failed')
    } finally { busy = false }
  }
  setTimeout(tick, 60_000).unref()
  setInterval(tick, everyMs).unref()
}
