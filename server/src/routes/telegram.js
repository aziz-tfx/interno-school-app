// Telegram bot webhook — replaces the bot half of api/telegram/notify.js.
//
//   POST /api/telegram/webhook?tenantId=…        updates from Telegram
//
// Students link the bot from their cabinet: t.me/<bot>?start=ln_<code>, where
// the code is single-use and issued to the signed-in student
// (POST /api/auth/telegram-link-code). Telegram then sends "/start ln_<code>"
// here and we store the chat id that the daily automations send personal
// payment reminders to — and that signs them in to the mini app.
// Telegram retries non-2xx answers forever, so every update gets a 200.

import { loadTelegramConfig, webhookSecret, miniAppKeyboard, takeLinkCode } from '../telegram.js'

export default async function telegramRoutes(app, { pool, config, telegram }) {
  app.post('/api/telegram/webhook', async (req, reply) => {
    const tenantId = String(req.query.tenantId || 'default')
    // Only Telegram knows the secret (we hand it over in setWebhook)
    if (req.headers['x-telegram-bot-api-secret-token'] !== webhookSecret(config.jwtSecret, tenantId)) {
      return reply.code(401).send({ error: 'unauthorized' })
    }
    const msg = req.body?.message
    const chatId = msg?.chat?.id
    const text = typeof msg?.text === 'string' ? msg.text.trim() : ''
    if (!chatId || !text) return { ok: true }

    const tg = await loadTelegramConfig(pool, tenantId)
    if (!tg.botToken) return { ok: true }
    // «Открыть INTERNO» under the replies, once the admin connected the mini app
    const appButton = miniAppKeyboard(tg.miniAppUrl)

    // st_<studentId> are the former links: anyone could make one, so they link nothing
    const link = text.match(/^\/start\s+(ln|st)_([A-Za-z0-9_-]+)$/)
    if (link) {
      if (msg.chat.type !== 'private') return { ok: true } // never tie a student to a group
      const studentId = link[1] === 'ln' ? await takeLinkCode(pool, tenantId, link[2]) : null
      const { rows: [student] } = await pool.query(
        `UPDATE students SET data = data || jsonb_build_object('telegramChatId', $3::bigint, 'telegramLinkedAt', $4::text)
         WHERE id = $1 AND tenant_id = $2 RETURNING data->>'name' AS name`,
        [studentId, tenantId, chatId, new Date().toISOString()]
      )
      await telegram.send(tg.botToken, chatId, student
        ? `✅ <b>${student.name || ''}</b>, уведомления подключены!\n\n`
          + 'Я напомню вам о предстоящих платежах за курс, чтобы доступ к урокам не прерывался.\n\n'
          + "Eslatmalar ulandi! Kurs to'lovlari haqida oldindan xabar beraman."
        : '❌ Ссылка устарела. Откройте личный кабинет и нажмите «Подключить Telegram-напоминания» ещё раз.', student ? appButton : {})
      return { ok: true }
    }

    if (text === '/start') {
      await telegram.send(tg.botToken, chatId, tg.miniAppUrl
        ? 'Привет! Нажмите «Открыть INTERNO», чтобы войти в личный кабинет прямо в Telegram. '
          + 'После первого входа по логину и паролю дальше вход будет автоматическим.'
        : 'Привет! Чтобы получать напоминания об оплате, откройте личный кабинет ученика и нажмите «Подключить Telegram-уведомления».',
      appButton)
    }
    return { ok: true }
  })
}
