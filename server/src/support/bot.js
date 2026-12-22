// The support bot: carries messages between a student's private chat and
// their topic in the staff group.
//
//   student group   /help, a reply to the bot or @bot → a button to the private chat;
//                   nothing personal is ever written there
//   private chat    language → topic of the question → messages go to staff
//   staff group     one topic per person; what staff write there goes to the
//                   student, except «//…» and /note (internal) and commands
//
// Updates of one person are handled strictly one after another (an album
// arrives as several updates at once and must not open several topics).
// That order is kept in memory: the API runs as a single process.

import { createBotApi } from './botApi.js'
import { findStudentId, describeClient } from './student.js'
import { CATEGORIES, T, CHOOSE_LANG, GROUP_REPLY, GROUP_BUTTON } from './texts.js'
import { newDocId } from '../lib/ids.js'

const KINDS = ['text', 'photo', 'video', 'voice', 'video_note', 'audio', 'animation', 'document', 'sticker', 'location', 'contact']
const STATUS_ICON = { new: '🔴', in_progress: '🟡', closed: '✅' }
const TOPIC_GONE = /thread not found|topic_deleted|topic_id_invalid/i

const fullName = (u) => [u?.first_name, u?.last_name].filter(Boolean).join(' ') || u?.username || ''
const button = (text, data) => ({ text, callback_data: data })
const kindOf = (msg) => KINDS.find(k => msg[k] !== undefined)

/** «/cmd@bot args» → { cmd, args }, null for ordinary text or another bot's command. */
function parseCommand(msg, botUsername) {
  const m = /^\/([a-z_]+)(?:@(\w+))?(?:\s+([\s\S]*))?$/i.exec(msg.text || '')
  if (!m || (m[2] && m[2].toLowerCase() !== String(botUsername).toLowerCase())) return null
  return { cmd: m[1].toLowerCase(), args: (m[3] || '').trim() }
}

const categoryKeyboard = (lang) => ({
  inline_keyboard: Object.entries(CATEGORIES).map(([key, label]) => [button(label[lang], `cat:${key}`)]),
})
const LANG_KEYBOARD = { inline_keyboard: [[button('Русский', 'lang:ru'), button("O'zbekcha", 'lang:uz')]] }

export function createSupport({ pool, call, log }) {
  const queues = new Map() // key → promise of the last job

  function enqueue(key, job) {
    const next = (queues.get(key) || Promise.resolve()).then(job)
      .catch(err => log.error({ err }, 'support bot: update failed'))
      .finally(() => { if (queues.get(key) === next) queues.delete(key) })
    queues.set(key, next)
    return next
  }

  // ─── Inbox ───────────────────────────────────────────────────────────

  /** Store an update; resolves once it is safe to answer 200. */
  async function receive(tenantId, update) {
    if (!Number.isSafeInteger(update?.update_id)) return
    const { rowCount } = await pool.query(
      'INSERT INTO support_updates (tenant_id, update_id, data) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      [tenantId, update.update_id, update]
    )
    if (rowCount) await schedule(tenantId, update)
  }

  async function schedule(tenantId, update) {
    const key = await queueKey(tenantId, update)
    enqueue(key, async () => {
      let error
      try { await handle(tenantId, update) } catch (err) { error = err }
      // Failed ones are marked too, or one bad update would come back on every
      // start. If the database itself is gone this fails and it stays pending.
      await pool.query('UPDATE support_updates SET done_at = now() WHERE tenant_id = $1 AND update_id = $2', [tenantId, update.update_id])
      if (error) throw error
    })
  }

  /** Both sides of one conversation share a queue. */
  async function queueKey(tenantId, update) {
    const msg = update.message || update.callback_query?.message
    if (msg?.chat?.type === 'private') return `${tenantId}:${msg.chat.id}`
    if (msg?.message_thread_id) {
      const { rows: [c] } = await pool.query(
        `SELECT c.tg_user_id FROM support_clients c JOIN support_bots b USING (tenant_id)
          WHERE c.tenant_id = $1 AND c.topic_id = $2 AND b.staff_chat_id = $3`,
        [tenantId, msg.message_thread_id, msg.chat.id])
      if (c) return `${tenantId}:${c.tg_user_id}`
    }
    return `${tenantId}:${msg?.chat?.id ?? 'other'}`
  }

  /** On start: what a restart interrupted; and forget the old ones. */
  async function resume() {
    await pool.query(`DELETE FROM support_updates WHERE received_at < now() - interval '2 days'`)
    await pool.query('DELETE FROM telegram_link_codes WHERE expires_at < now()')
    const { rows } = await pool.query('SELECT tenant_id, data FROM support_updates WHERE done_at IS NULL ORDER BY received_at, update_id')
    for (const r of rows) await schedule(r.tenant_id, r.data)
  }

  /** Resolves when nothing is being handled (tests). */
  async function idle() {
    while (queues.size) await Promise.all(queues.values())
  }

  // ─── Routing ─────────────────────────────────────────────────────────

  async function handle(tenantId, update) {
    const { rows: [bot] } = await pool.query('SELECT * FROM support_bots WHERE tenant_id = $1', [tenantId])
    if (!bot?.bot_token) return
    const ctx = { tenantId, bot, api: createBotApi(call, bot.bot_token) }

    if (update.my_chat_member) return onMembership(ctx, update.my_chat_member)
    if (update.callback_query) return onButton(ctx, update.callback_query)
    const msg = update.message
    if (!msg?.chat || !msg.from) return
    // an admin who posts anonymously comes from a service bot on behalf of the group itself
    if (msg.from.is_bot && msg.sender_chat?.id !== msg.chat.id) return
    if (msg.chat.type === 'private') return onPrivate(ctx, msg)
    if (msg.chat.type !== 'group' && msg.chat.type !== 'supergroup') return

    const command = parseCommand(msg, bot.bot_username)
    const code = command?.cmd === 'connect' ? command.args
      : command?.cmd === 'start' && command.args.startsWith('staff_') ? command.args.slice(6) : null
    if (code !== null) return connectStaffChat(ctx, msg, code)
    if (msg.chat.id === bot.staff_chat_id) return onStaff(ctx, msg, command)
    return onStudentGroup(ctx, msg, command)
  }

  // ─── Student groups ──────────────────────────────────────────────────

  async function onMembership({ tenantId, bot }, { chat, new_chat_member: member }) {
    if (chat.type === 'private' || chat.id === bot.staff_chat_id) return
    if (['left', 'kicked'].includes(member?.status)) {
      await pool.query('DELETE FROM support_groups WHERE tenant_id = $1 AND chat_id = $2', [tenantId, chat.id])
    } else {
      await saveGroup(tenantId, chat)
    }
  }

  const saveGroup = (tenantId, chat) => pool.query(
    `INSERT INTO support_groups (tenant_id, chat_id, title) VALUES ($1, $2, $3)
     ON CONFLICT (tenant_id, chat_id) DO UPDATE SET title = excluded.title`,
    [tenantId, chat.id, chat.title || ''])

  async function onStudentGroup({ tenantId, bot, api }, msg, command) {
    if (msg.migrate_to_chat_id) { // Telegram turned the group into a supergroup with a new id
      await pool.query('DELETE FROM support_groups WHERE tenant_id = $1 AND chat_id = $2', [tenantId, msg.chat.id])
      await saveGroup(tenantId, { id: msg.migrate_to_chat_id, title: msg.chat.title })
      return
    }
    const asked = ['help', 'support', 'yordam', 'start'].includes(command?.cmd)
      || msg.reply_to_message?.from?.username === bot.bot_username
      || new RegExp(`@${bot.bot_username}\\b`, 'i').test(msg.text || msg.caption || '')
    if (!asked) return
    await saveGroup(tenantId, msg.chat)
    await api('sendMessage', {
      chat_id: msg.chat.id,
      text: GROUP_REPLY,
      ...(msg.is_topic_message && { message_thread_id: msg.message_thread_id }),
      reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
      reply_markup: { inline_keyboard: [[{ text: GROUP_BUTTON, url: `https://t.me/${bot.bot_username}?start=g${Math.abs(msg.chat.id)}` }]] },
    })
  }

  // ─── Private chat ────────────────────────────────────────────────────

  async function loadClient(tenantId, from) {
    const { rows: [client] } = await pool.query(
      `INSERT INTO support_clients (tenant_id, tg_user_id, name, username) VALUES ($1, $2, $3, $4)
       ON CONFLICT (tenant_id, tg_user_id) DO UPDATE SET name = excluded.name, username = excluded.username
       RETURNING *`,
      [tenantId, from.id, fullName(from), from.username || null])
    client.t = client.lang || (from.language_code === 'uz' ? 'uz' : 'ru')
    return client
  }

  const openTicketOf = async (client) => (await pool.query(
    `SELECT * FROM support_tickets WHERE client_id = $1 AND status <> 'closed'`, [client.id])).rows[0] || null

  async function onPrivate(ctx, msg) {
    const { tenantId, bot, api } = ctx
    const client = await loadClient(tenantId, msg.from)
    const say = (text, reply_markup) => api('sendMessage', { chat_id: msg.chat.id, text, ...(reply_markup && { reply_markup }) })

    const command = parseCommand(msg, bot.bot_username)
    if (command) {
      const group = command.cmd === 'start' && /^g(\d{1,16})$/.exec(command.args)
      if (group) {
        await pool.query(
          `UPDATE support_clients SET source_chat_id = g.chat_id FROM support_groups g
            WHERE support_clients.id = $1 AND g.tenant_id = $2 AND g.chat_id = $3`,
          [client.id, tenantId, -Number(group[1])])
      }
      if (command.cmd === 'lang' || !client.lang) return say(CHOOSE_LANG, LANG_KEYBOARD)
      return say(T[client.t].menu, categoryKeyboard(client.t))
    }

    // Only the sender's own number counts: a contact can be anybody's
    if (msg.contact && msg.contact.user_id === msg.from.id) {
      client.phone = String(msg.contact.phone_number || '').slice(0, 32)
      client.student_id = await findStudentId(pool, tenantId, client.tg_user_id, client.phone) || client.student_id
      await pool.query('UPDATE support_clients SET phone = $2, student_id = $3 WHERE id = $1', [client.id, client.phone, client.student_id])
      await say(T[client.t].phoneSaved, { remove_keyboard: true })
      const ticket = await openTicketOf(client)
      if (ticket) await refreshCard(ctx, client, ticket)
      return
    }

    const kind = kindOf(msg)
    if (!kind) return // «pinned a message» and the like
    if (!bot.staff_chat_id) return say(T[client.t].failed)

    let ticket = await openTicketOf(client)
    const isNew = !ticket
    if (isNew) ticket = await openTicket(client)

    const { rows: [saved] } = await pool.query(
      `INSERT INTO support_messages (tenant_id, client_id, ticket_id, direction, author, kind, body, client_message_id)
       VALUES ($1, $2, $3, 'in', $4, $5, $6, $7)
       ON CONFLICT (client_id, client_message_id) WHERE client_message_id IS NOT NULL
         DO UPDATE SET kind = excluded.kind RETURNING id, staff_message_id`,
      [tenantId, client.id, ticket.id, client.name, kind, msg.text || msg.caption || null, msg.message_id])
    if (saved.staff_message_id) return // handled before a restart

    let sent = { ok: true }
    if (!ticket.header_message_id) sent = await postCard(ctx, client, ticket)
    if (sent.ok) {
      const copy = () => api('copyMessage', {
        chat_id: bot.staff_chat_id, message_thread_id: client.topic_id, from_chat_id: msg.chat.id, message_id: msg.message_id,
      })
      sent = await copy()
      if (!sent.ok && TOPIC_GONE.test(sent.description)) { // staff deleted the topic: start another
        client.topic_id = null
        sent = await postCard(ctx, client, ticket)
        if (sent.ok) sent = await copy()
      }
    }
    if (!sent.ok) {
      log.error({ tenantId, telegram: sent.description }, 'support bot: message not delivered to staff')
      await pool.query('DELETE FROM support_messages WHERE id = $1', [saved.id])
      // don't leave an empty ticket staff have never seen
      if (isNew) await pool.query('DELETE FROM support_tickets WHERE id = $1', [ticket.id])
      return say(T[client.t].failed)
    }
    await pool.query('UPDATE support_messages SET staff_message_id = $2 WHERE id = $1', [saved.id, sent.result.message_id])

    if (isNew) {
      const t = T[client.t]
      await say(t.accepted(ticket.id) + (ticket.category ? '' : t.pickCategory), ticket.category ? undefined : categoryKeyboard(client.t))
      if (!client.student_id && !client.phone) {
        await say(t.askPhone, { keyboard: [[{ text: t.phoneButton, request_contact: true }]], resize_keyboard: true, one_time_keyboard: true })
      }
    }
  }

  async function openTicket(client) {
    const studentId = await findStudentId(pool, client.tenant_id, client.tg_user_id, client.phone) || client.student_id
    client.student_id = studentId
    const { rows: [ticket] } = await pool.query(
      'INSERT INTO support_tickets (tenant_id, client_id, category) VALUES ($1, $2, $3) RETURNING *',
      [client.tenant_id, client.id, client.next_category])
    await pool.query('UPDATE support_clients SET student_id = $2, next_category = NULL WHERE id = $1', [client.id, studentId])
    return ticket
  }

  // ─── The card in the staff topic ─────────────────────────────────────

  const ticketButtons = (ticket) => ({
    inline_keyboard: ticket.status === 'closed' ? [] : [[
      ...(ticket.status === 'new' ? [button('🙋 Взять', `take:${ticket.id}`)] : []),
      button('✅ Закрыть', `close:${ticket.id}`),
    ]],
  })
  const topicName = (ticket, title) => `${STATUS_ICON[ticket.status]} ${title}`.slice(0, 128)

  /** Post the ticket's card, creating the person's topic when there is none. */
  async function postCard({ bot, api }, client, ticket) {
    const { text, title } = await describeClient(pool, client, ticket)
    for (let fresh = false; ;) {
      if (!client.topic_id) {
        const topic = await api('createForumTopic', { chat_id: bot.staff_chat_id, name: topicName(ticket, title) })
        if (!topic.ok) return topic
        client.topic_id = topic.result.message_thread_id
        await pool.query('UPDATE support_clients SET topic_id = $2 WHERE id = $1', [client.id, client.topic_id])
        fresh = true
      }
      const sent = await api('sendMessage', {
        chat_id: bot.staff_chat_id, message_thread_id: client.topic_id, text, parse_mode: 'HTML', reply_markup: ticketButtons(ticket),
      })
      if (sent.ok) {
        ticket.header_message_id = sent.result.message_id
        await pool.query('UPDATE support_tickets SET header_message_id = $2 WHERE id = $1', [ticket.id, ticket.header_message_id])
        if (!fresh) await renameTopic({ bot, api }, client, ticket, title)
        return sent
      }
      if (fresh || !TOPIC_GONE.test(sent.description)) return sent
      client.topic_id = null
    }
  }

  const renameTopic = ({ bot, api }, client, ticket, title) =>
    api('editForumTopic', { chat_id: bot.staff_chat_id, message_thread_id: client.topic_id, name: topicName(ticket, title) })

  /** After a change of status, topic or student. */
  async function refreshCard(ctx, client, ticket) {
    const { text, title } = await describeClient(pool, client, ticket)
    if (ticket.header_message_id) {
      await ctx.api('editMessageText', {
        chat_id: ctx.bot.staff_chat_id, message_id: ticket.header_message_id, text, parse_mode: 'HTML', reply_markup: ticketButtons(ticket),
      })
    }
    if (client.topic_id) await renameTopic(ctx, client, ticket, title)
  }

  // ─── Buttons ─────────────────────────────────────────────────────────

  async function onButton(ctx, query) {
    const { tenantId, bot, api } = ctx
    const [action, value] = String(query.data || '').split(':')
    const chat = query.message?.chat
    const answer = (text) => api('answerCallbackQuery', { callback_query_id: query.id, ...(text && { text }) })

    if (chat?.type === 'private') {
      const client = await loadClient(tenantId, query.from)
      if (action === 'lang' && T[value]) {
        await pool.query('UPDATE support_clients SET lang = $2 WHERE id = $1', [client.id, value])
        await answer()
        return api('sendMessage', { chat_id: chat.id, text: T[value].menu, reply_markup: categoryKeyboard(value) })
      }
      if (action === 'cat' && Object.hasOwn(CATEGORIES, value)) {
        const ticket = await openTicketOf(client)
        if (ticket) {
          await answer(T[client.t].categorySaved)
          if (ticket.category === value) return
          ticket.category = value
          await pool.query('UPDATE support_tickets SET category = $2 WHERE id = $1', [ticket.id, value])
          return refreshCard(ctx, client, ticket)
        }
        await pool.query('UPDATE support_clients SET next_category = $2 WHERE id = $1', [client.id, value])
        await answer()
        return api('sendMessage', { chat_id: chat.id, text: `${CATEGORIES[value][client.t]}\n\n${T[client.t].ask}` })
      }
      return answer()
    }

    if (chat?.id !== bot.staff_chat_id || !/^\d{1,15}$/.test(value || '')) return answer()
    const { rows: [ticket] } = await pool.query('SELECT * FROM support_tickets WHERE id = $1 AND tenant_id = $2', [value, tenantId])
    if (!ticket || ticket.status === 'closed') return answer('Обращение уже закрыто')
    const client = await clientById(ticket.client_id)
    if (action === 'take') {
      if (ticket.status !== 'new') return answer(`Уже отвечает: ${ticket.assignee_name}`)
      await answer('Обращение ваше')
      return takeTicket(ctx, client, ticket, query.from)
    }
    if (action === 'close') {
      await answer('Закрыто')
      return closeTicket(ctx, client, ticket, query.from)
    }
    return answer()
  }

  async function clientById(id) {
    const { rows: [client] } = await pool.query('SELECT * FROM support_clients WHERE id = $1', [id])
    client.t = client.lang || 'ru'
    return client
  }

  async function takeTicket(ctx, client, ticket, from) {
    Object.assign(ticket, { status: 'in_progress', assignee_name: fullName(from) })
    await pool.query(`UPDATE support_tickets SET status = 'in_progress', assignee_tg_id = $2, assignee_name = $3 WHERE id = $1`,
      [ticket.id, from.id, ticket.assignee_name])
    await refreshCard(ctx, client, ticket)
  }

  async function closeTicket(ctx, client, ticket, from) {
    Object.assign(ticket, { status: 'closed', closed_by: fullName(from) })
    await pool.query(`UPDATE support_tickets SET status = 'closed', closed_at = now(), closed_by = $2 WHERE id = $1`, [ticket.id, ticket.closed_by])
    await ctx.api('sendMessage', { chat_id: client.tg_user_id, text: T[client.t].closed(ticket.id) })
    await refreshCard(ctx, client, ticket)
  }

  // ─── Staff group ─────────────────────────────────────────────────────

  async function onStaff(ctx, msg, command) {
    const { tenantId, bot, api } = ctx
    if (!msg.is_topic_message) return // «General»: staff talk among themselves
    const { rows: [found] } = await pool.query(
      'SELECT id FROM support_clients WHERE tenant_id = $1 AND topic_id = $2', [tenantId, msg.message_thread_id])
    if (!found) return
    const client = await clientById(found.id)
    const ticket = await openTicketOf(client)
    const inTopic = (text) => api('sendMessage', {
      chat_id: bot.staff_chat_id, message_thread_id: msg.message_thread_id, text,
      reply_parameters: { message_id: msg.message_id, allow_sending_without_reply: true },
    })
    const save = (direction, body, clientMessageId = null) => pool.query(
      `INSERT INTO support_messages (tenant_id, client_id, ticket_id, direction, author, kind, body, client_message_id, staff_message_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT DO NOTHING`,
      [tenantId, client.id, ticket?.id ?? null, direction, fullName(msg.from), kindOf(msg), body, clientMessageId, msg.message_id])

    const body = msg.text ?? msg.caption ?? ''
    if (/^\s*\/\//.test(body)) return save('note', body.replace(/^\s*\/\/\s*/, ''))
    if (command?.cmd === 'note') return save('note', command.args)
    if (command?.cmd === 'close') return ticket ? closeTicket(ctx, client, ticket, msg.from) : inTopic('Открытого обращения нет')
    if (command?.cmd === 'take') return ticket ? takeTicket(ctx, client, ticket, msg.from) : inTopic('Открытого обращения нет')
    // a mistyped command must not reach the student
    if (/^\s*\//.test(body)) return inTopic('Не отправлено студенту. Команды: /take, /close, /note текст')
    if (!kindOf(msg)) return // «topic renamed», «message pinned»…

    const { rowCount: done } = await pool.query( // delivered before a restart
      'SELECT 1 FROM support_messages WHERE tenant_id = $1 AND staff_message_id = $2', [tenantId, msg.message_id])
    if (done) return

    // Keep «in reply to»: a plain message in a topic also has
    // reply_to_message (the topic's first one), which matches nothing here
    const { rows: [quoted] } = msg.reply_to_message ? await pool.query(
      'SELECT client_message_id FROM support_messages WHERE client_id = $1 AND staff_message_id = $2',
      [client.id, msg.reply_to_message.message_id]) : { rows: [] }
    const sent = await api('copyMessage', {
      chat_id: client.tg_user_id, from_chat_id: msg.chat.id, message_id: msg.message_id,
      ...(quoted?.client_message_id && { reply_parameters: { message_id: quoted.client_message_id, allow_sending_without_reply: true } }),
    })
    if (!sent.ok) {
      return inTopic(/blocked|deactivated/i.test(sent.description)
        ? '⚠️ Не доставлено: студент остановил бота. Свяжитесь другим способом.'
        : `⚠️ Не доставлено: ${sent.description || 'Telegram не ответил'}`)
    }
    await save('out', body || null, sent.result.message_id)
    if (!ticket) return
    await pool.query('UPDATE support_tickets SET first_reply_at = coalesce(first_reply_at, now()) WHERE id = $1', [ticket.id])
    if (ticket.status === 'new') await takeTicket(ctx, client, ticket, msg.from)
  }

  async function connectStaffChat({ tenantId, bot, api }, msg, code) {
    const say = (text) => api('sendMessage', {
      chat_id: msg.chat.id, text, ...(msg.is_topic_message && { message_thread_id: msg.message_thread_id }),
    })
    if (code !== bot.connect_code) return say('Код не подошёл. Откройте «Интеграции → Бот поддержки» и подключите группу ещё раз.')
    if (!msg.chat.is_forum) {
      return say(`Включите в настройках группы «Темы», затем отправьте сюда:\n/connect ${code}`)
    }
    const me = await api('getChatMember', { chat_id: msg.chat.id, user_id: Number(bot.bot_token.split(':')[0]) })
    if (me.result?.status !== 'administrator' || !me.result.can_manage_topics) {
      return say(`Сделайте бота администратором с правом «Управление темами», затем отправьте сюда:\n/connect ${code}`)
    }
    if (msg.chat.id !== bot.staff_chat_id) {
      // topics and message ids of the previous group mean nothing in this one
      await pool.query('UPDATE support_clients SET topic_id = NULL WHERE tenant_id = $1', [tenantId])
      await pool.query('UPDATE support_messages SET staff_message_id = NULL WHERE tenant_id = $1', [tenantId])
      await pool.query('UPDATE support_tickets SET header_message_id = NULL WHERE tenant_id = $1', [tenantId])
    }
    await pool.query('UPDATE support_bots SET staff_chat_id = $2, staff_chat_title = $3, connect_code = $4 WHERE tenant_id = $1',
      [tenantId, msg.chat.id, msg.chat.title || '', newDocId()])
    await pool.query('DELETE FROM support_groups WHERE tenant_id = $1 AND chat_id = $2', [tenantId, msg.chat.id])
    await say('✅ Группа подключена. Для каждого студента здесь появится своя тема.\n\n'
      + 'Всё, что вы пишете в теме, получает студент.\n'
      + '// текст — внутренняя заметка, студент её не видит\n'
      + '/take — взять обращение\n/close — закрыть обращение')
  }

  return { receive, resume, idle }
}
