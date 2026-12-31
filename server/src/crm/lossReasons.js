// Why deals are lost: the school's own list. The standard one (ТЗ, 7.2) is
// created the first time it is needed.

import { badRequest } from '../lib/errors.js'

const STANDARD = [
  // code (what the logic and the tips know it by), name_ru, name_uz, returnable, days, comment required
  ['price', 'Дорого', 'Qimmat', true, 14],
  ['money', 'Нет денег сейчас', 'Hozir puli yo‘q', true, 30],
  ['schedule', 'Не подходит расписание', 'Dars jadvali to‘g‘ri kelmaydi', true, 14],
  ['silent', 'Не отвечает', 'Javob bermayapti', true, 7],
  ['no_show', 'Не пришёл на урок', 'Darsga kelmadi', true, 2],
  ['thinking', 'Думает / советуется', 'O‘ylayapti / maslahatlashyapti', true, 7],
  ['other_school', 'Выбрал другую школу', 'Boshqa maktabni tanladi', true, 60],
  ['no_interest', 'Передумал / нет интереса', 'Fikridan qaytdi / qiziqishi yo‘q', true, 45],
  ['no_branch', 'Нет филиала рядом', 'Yaqinda filial yo‘q', true, 0],
  ['spam', 'Дубль, спам, ошибка номером', 'Takror, spam, noto‘g‘ri raqam', false, null],
  ['never', 'Просил не беспокоить', 'Bezovta qilmaslikni so‘radi', false, null],
  ['other', 'Другое', 'Boshqa sabab', true, 30, true],
]

export const mapReason = (r) => ({
  id: r.id, code: r.code, nameRu: r.name_ru, nameUz: r.name_uz, returnable: r.returnable, returnAfterDays: r.return_after_days,
  needsComment: r.needs_comment, sort: r.sort, archived: r.archived,
})

export async function listReasons(db, tenantId) {
  const read = () => db.query('SELECT * FROM crm_loss_reasons WHERE tenant_id = $1 AND NOT archived ORDER BY sort, created_at', [tenantId])
  const { rows: [any] } = await db.query('SELECT 1 FROM crm_loss_reasons WHERE tenant_id = $1 LIMIT 1', [tenantId])
  if (!any) {
    for (const [i, [code, ru, uz, returnable, days, comment = false]] of STANDARD.entries()) {
      await db.query(
        `INSERT INTO crm_loss_reasons (tenant_id, name_ru, name_uz, returnable, return_after_days, needs_comment, sort, code)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (tenant_id, name_ru) DO NOTHING`, [tenantId, ru, uz, returnable, days, comment, i, code])
    }
  }
  return (await read()).rows.map(mapReason)
}

/** { loss_reason_id, loss_reason } for a closing deal; the text keeps old reports working. */
export async function resolveReason(db, tenantId, reasonId, comment) {
  const { rows: [r] } = await db.query('SELECT * FROM crm_loss_reasons WHERE id::text = $1 AND tenant_id = $2', [String(reasonId), tenantId])
  if (!r) throw badRequest('Причина отказа не найдена')
  const text = String(comment || '').trim()
  if (r.needs_comment && !text) throw badRequest(`«${r.name_ru}»: напишите комментарий`)
  return { id: r.id, name: r.name_ru, comment: text }
}
