import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'
import { webhookSecret } from '../src/telegram.js'
import { createSupport } from '../src/support/bot.js'

// ─── A fake Telegram ─────────────────────────────────────────────────────
const TOKEN = '777:support-token'
const BOT = 'interno_support_bot'
const STAFF = -1001
const calls = []
let ids = 1000
let override = null // (method, params) => answer | undefined
const botApi = async (token, method, params) => {
  const special = override?.(method, params)
  calls.push({ token, method, ...params })
  if (special) return special
  switch (method) {
    case 'getMe': return token.startsWith('777:') ? { ok: true, result: { id: 777, username: BOT } } : { ok: false, description: 'Unauthorized' }
    case 'getChatMember': return { ok: true, result: { status: 'administrator', can_manage_topics: true } }
    case 'createForumTopic': return { ok: true, result: { message_thread_id: ++ids } }
    case 'sendMessage': case 'copyMessage': return { ok: true, result: { message_id: ++ids } }
    default: return { ok: true, result: true }
  }
}
const ctx = setup({ botApi, env: { API_DOMAIN: 'api.test' } })

let updateId = 0
const post = async (update, { tenantId = 'school-a', secret } = {}) => {
  const res = await ctx.app.inject({
    method: 'POST', url: `/api/support/webhook?tenantId=${tenantId}`,
    headers: { 'x-telegram-bot-api-secret-token': secret ?? webhookSecret(ctx.config.jwtSecret, `support:${tenantId}`) },
    payload: { update_id: ++updateId, ...update },
  })
  return res
}
/** Deliver updates and return the Bot API calls they caused. */
const run = async (...updates) => {
  calls.length = 0
  await Promise.all(updates.map(u => post(u)))
  await ctx.app.support.idle()
  return calls.slice()
}
const user = (id, name = 'Али', extra = {}) => ({ id, first_name: name, language_code: 'ru', ...extra })
const dm = (from, body) => ({ message: { message_id: ++ids, chat: { id: from.id, type: 'private' }, from, ...(typeof body === 'string' ? { text: body } : body) } })
const tap = (from, data, chat = { id: from.id, type: 'private' }) => ({ callback_query: { id: 'q', from, data, message: { chat } } })
const staff = (from, topic, body) => ({
  message: { message_id: ++ids, chat: { id: STAFF, type: 'supergroup', is_forum: true, title: 'Поддержка' }, from, message_thread_id: topic, is_topic_message: true, ...(typeof body === 'string' ? { text: body } : body) },
})
const of = (list, method) => list.filter(c => c.method === method)
const client = async (id) => (await ctx.pool.query('SELECT * FROM support_clients WHERE tg_user_id = $1', [id])).rows[0]
const tickets = async (id) => (await ctx.pool.query(
  'SELECT t.* FROM support_tickets t JOIN support_clients c ON c.id = t.client_id WHERE c.tg_user_id = $1 ORDER BY t.id', [id])).rows

const ALI = user(501)
const OP = user(9001, 'Дилноза')

test('settings: admins only, the token is checked and never returned', async () => {
  const url = '/api/support/settings'
  assert.equal((await ctx.as('sales').get(url)).statusCode, 403)
  assert.equal((await ctx.as('sales').put(url, { botToken: TOKEN })).statusCode, 403)
  assert.deepEqual((await ctx.as('owner').get(url)).json(), { connected: false })
  assert.equal((await ctx.as('owner').put(url, { botToken: 'nonsense' })).statusCode, 400)
  assert.match((await ctx.as('owner').put(url, { botToken: '1:bad' })).json().error, /Unauthorized/)

  await ctx.pool.query(`INSERT INTO tenant_integrations (id, tenant_id, data) VALUES ('school-a', 'school-a', '{"telegram":{"botToken":"777:main"}}')`)
  assert.match((await ctx.as('owner').put(url, { botToken: '777:main' })).json().error, /основного бота/)

  calls.length = 0
  const res = await ctx.as('owner').put(url, { botToken: TOKEN })
  assert.equal(res.statusCode, 200)
  assert.equal(res.json().botUsername, BOT)
  assert.equal(res.body.includes(TOKEN), false)
  const [hook] = of(calls, 'setWebhook')
  assert.equal(hook.url, 'https://api.test/api/support/webhook?tenantId=school-a')
  assert.deepEqual(hook.allowed_updates, ['message', 'callback_query', 'my_chat_member'])
  assert.match((await ctx.as('otherOwner').put(url, { botToken: TOKEN })).json().error, /другой школе/)
})

test('webhook needs the secret of this school\'s support bot', async () => {
  assert.equal((await post(dm(ALI, 'x'), { secret: '' })).statusCode, 401)
  assert.equal((await post(dm(ALI, 'x'), { secret: webhookSecret(ctx.config.jwtSecret, 'school-a') })).statusCode, 401)
})

test('no staff group yet: the student is told, nothing is half-created', async () => {
  const out = await run(dm(ALI, 'Помогите'))
  assert.match(out.at(-1).text, /Не удалось/)
  assert.equal((await tickets(ALI.id)).length, 0)
})

test('staff group: right code, topics and bot rights are required', async () => {
  const { connectCode } = (await ctx.as('owner').get('/api/support/settings')).json()
  const chat = { id: STAFF, type: 'supergroup', title: 'Поддержка', is_forum: true }
  const connect = (code, c = chat) => run({ message: { message_id: ++ids, chat: c, from: OP, text: `/start@${BOT} staff_${code}` } })
  const connected = async () => (await ctx.as('owner').get('/api/support/settings')).json().staffChat

  assert.match((await connect('wrong')).at(-1).text, /Код не подошёл/)
  assert.match((await connect(connectCode, { ...chat, is_forum: undefined })).at(-1).text, /Темы/)
  override = (m) => m === 'getChatMember' ? { ok: true, result: { status: 'member' } } : undefined
  assert.match((await connect(connectCode)).at(-1).text, /администратором/)
  override = null
  assert.equal(await connected(), null)
  assert.match((await connect(connectCode)).at(-1).text, /подключена/)
  assert.deepEqual(await connected(), { title: 'Поддержка' })
  assert.match((await connect(connectCode)).at(-1).text, /Код не подошёл/) // used up
})

test('student group: answers only when asked, with a button to the private chat', async () => {
  const chat = { id: -2002, type: 'supergroup', title: 'UX-12' }
  await run({ my_chat_member: { chat, from: OP, new_chat_member: { status: 'member' } } })
  assert.deepEqual((await ctx.as('owner').get('/api/support/settings')).json().groups, ['UX-12'])
  const say = (text, extra) => run({ message: { message_id: ++ids, chat, from: ALI, text, ...extra } })
  assert.equal((await say('Всем привет')).length, 0)
  assert.equal((await say('/help@other_bot')).length, 0)
  for (const text of ['/help', `/help@${BOT}`, `@${BOT} не работает`]) {
    const out = await say(text)
    assert.equal(out.length, 1)
    assert.equal(out[0].chat_id, chat.id)
    assert.equal(out[0].reply_markup.inline_keyboard[0][0].url, `https://t.me/${BOT}?start=g2002`)
  }
})

test('private chat: language, topic, ticket with the student card', async () => {
  await ctx.pool.query(`INSERT INTO branches (id, tenant_id, data) VALUES ('tashkent', 'school-a', '{"name":"Ташкент"}')`)
  await ctx.pool.query('INSERT INTO students (id, tenant_id, data) VALUES ($1, $2, $3)', ['st-1', 'school-a',
    { name: 'Али <Каримов>', branch: 'tashkent', course: 'UX', group: 'UX-12', phone: '+998 90 111-22-33', totalCoursePrice: 1000, telegramChatId: ALI.id }])
  await ctx.pool.query(`INSERT INTO payments (id, tenant_id, data) VALUES ('p1', 'school-a', '{"type":"income","studentId":"st-1","amount":400}'),
    ('p2', 'school-a', '{"type":"income","studentId":"st-1","amount":100,"cancelled":true}')`)

  assert.match((await run(dm(ALI, '/start g2002')))[0].text, /Выберите язык/)
  assert.match(of(await run(tap(ALI, 'lang:uz')), 'sendMessage')[0].text, /qo'llab-quvvatlash/)
  await run(tap(ALI, 'cat:payment'))

  const question = dm(ALI, { photo: [{}], caption: 'Чек' })
  const out = await run(question)
  const [topic] = of(out, 'createForumTopic')
  assert.equal(topic.chat_id, STAFF)
  assert.equal(topic.name, '🔴 Али <Каримов> · Ташкент')
  const c = await client(ALI.id)
  const [card, accepted] = of(out, 'sendMessage')
  assert.equal(card.message_thread_id, c.topic_id)
  assert.match(card.text, /Оплата[\s\S]*Али &lt;Каримов&gt;[\s\S]*Ташкент[\s\S]*Долг 600 сум[\s\S]*UX-12»/)
  const [copy] = of(out, 'copyMessage')
  assert.deepEqual([copy.chat_id, copy.message_thread_id, copy.from_chat_id, copy.message_id], [STAFF, c.topic_id, ALI.id, question.message.message_id])
  assert.equal(accepted.chat_id, ALI.id)
  assert.match(accepted.text, /qabul qilindi/)

  // the next message joins the same ticket without another greeting
  const more = await run(dm(ALI, 'И ещё'))
  assert.deepEqual(more.map(x => x.method), ['copyMessage'])
  assert.equal((await tickets(ALI.id)).length, 1)
})

test('staff answers reach the student; notes and commands do not', async () => {
  const { topic_id: topic } = await client(ALI.id)
  assert.equal(of(await run(staff(OP, topic, '// должник, осторожно')), 'copyMessage').length, 0)
  assert.equal(of(await run(staff(OP, topic, '/note перезвонить')), 'copyMessage').length, 0)
  const typo = await run(staff(OP, topic, '/clsoe'))
  assert.equal(of(typo, 'copyMessage').length, 0)
  assert.match(typo[0].text, /Не отправлено/)
  assert.equal((await run(staff(OP, topic, { forum_topic_edited: {} }))).length, 0)
  assert.equal((await run(staff({ ...OP, is_bot: true }, topic, 'я бот'))).length, 0)
  assert.equal((await tickets(ALI.id))[0].status, 'new')

  // a reply to the student's message stays a reply on their side
  const { rows: [asked] } = await ctx.pool.query(`SELECT * FROM support_messages WHERE direction = 'in' ORDER BY id LIMIT 1`)
  const out = await run(staff(OP, topic, { text: 'Платёж вижу', reply_to_message: { message_id: asked.staff_message_id } }))
  const [copy] = of(out, 'copyMessage')
  assert.equal(copy.chat_id, ALI.id)
  assert.equal(copy.reply_parameters.message_id, asked.client_message_id)
  const [t] = await tickets(ALI.id)
  assert.deepEqual([t.status, t.assignee_name, Boolean(t.first_reply_at)], ['in_progress', 'Дилноза', true])
  assert.match(of(out, 'editForumTopic')[0].name, /^🟡/)

  const { rows } = await ctx.pool.query(`SELECT body FROM support_messages WHERE direction = 'note' ORDER BY id`)
  assert.deepEqual(rows.map(r => r.body), ['должник, осторожно', 'перезвонить'])

  override = (m) => m === 'copyMessage' ? { ok: false, description: 'Forbidden: bot was blocked by the user' } : undefined
  assert.match((await run(staff(OP, topic, 'Ау'))).at(-1).text, /остановил бота/)
  override = null
})

test('closing: only from the staff group; the next message opens a new ticket in the same topic', async () => {
  const [t] = await tickets(ALI.id)
  await run(tap(ALI, `close:${t.id}`))
  assert.equal((await tickets(ALI.id))[0].status, 'in_progress')

  const out = await run(tap(OP, `close:${t.id}`, { id: STAFF, type: 'supergroup' }))
  assert.match(of(out, 'sendMessage').find(m => m.chat_id === ALI.id).text, /yopildi/)
  assert.equal((await tickets(ALI.id))[0].closed_by, 'Дилноза')

  const again = await run(dm(ALI, 'Ещё вопрос'))
  assert.equal(of(again, 'createForumTopic').length, 0)
  const all = await tickets(ALI.id)
  assert.deepEqual(all.map(x => x.status), ['closed', 'new'])
  // no category chosen: asked for, then saved on the open ticket
  assert.ok(of(again, 'sendMessage').at(-1).reply_markup.inline_keyboard.length)
  await run(tap(ALI, 'cat:schedule'))
  assert.equal((await tickets(ALI.id))[1].category, 'schedule')
})

test('an album from someone unknown makes one topic; own phone number identifies them', async () => {
  const VALI = user(502, 'Вали')
  await ctx.pool.query('INSERT INTO students (id, tenant_id, data) VALUES ($1, $2, $3)', ['st-2', 'school-a', { name: 'Вали Рахимов', phone: '90 555 66 77' }])
  const out = await run(dm(VALI, { photo: [{}] }), dm(VALI, { photo: [{}] }), dm(VALI, { photo: [{}] }))
  assert.equal(of(out, 'createForumTopic').length, 1)
  assert.equal(of(out, 'copyMessage').length, 3)
  assert.match(of(out, 'sendMessage')[0].text, /Не привязан/)
  assert.ok(out.some(c => c.reply_markup?.keyboard?.[0][0].request_contact))

  // somebody else's contact is just a message
  await run(dm(VALI, { contact: { phone_number: '+998905556677', user_id: 1 } }))
  assert.equal((await client(502)).student_id, null)
  const known = await run(dm(VALI, { contact: { phone_number: '+998905556677', user_id: 502 } }))
  assert.equal((await client(502)).student_id, 'st-2')
  assert.match(of(known, 'editMessageText')[0].text, /Вали Рахимов/)
  // it only labels the conversation: signing in to the cabinet still needs a real link
  const { rows: [s] } = await ctx.pool.query(`SELECT data FROM students WHERE id = 'st-2'`)
  assert.equal(s.data.telegramChatId, undefined)
})

test('a topic deleted by staff is created again', async () => {
  const { topic_id: old } = await client(ALI.id)
  override = (m, p) => p.message_thread_id === old ? { ok: false, description: 'Bad Request: message thread not found' } : undefined
  const out = await run(dm(ALI, 'Тут кто-нибудь есть?'))
  override = null
  assert.equal(of(out, 'createForumTopic').length, 1)
  assert.notEqual((await client(ALI.id)).topic_id, old)
  assert.equal(of(out, 'copyMessage').at(-1).message_thread_id, (await client(ALI.id)).topic_id)
})

test('flood limit is waited out; redelivered and interrupted updates are handled once', async () => {
  let limited = 0
  override = (m) => m === 'copyMessage' && !limited++ ? { ok: false, parameters: { retry_after: 0.05 }, description: 'Too Many Requests' } : undefined
  const out = await run(dm(ALI, 'Раз'))
  override = null
  assert.equal(of(out, 'copyMessage').length, 2)
  assert.equal(of(out, 'sendMessage').length, 0) // the student saw no error

  updateId-- // Telegram sends the same update again
  assert.equal((await run(dm(ALI, 'Раз'))).length, 0)

  // stored, but the server stopped before handling it
  const lost = { update_id: ++updateId, ...dm(ALI, 'Два') }
  await ctx.pool.query('INSERT INTO support_updates (tenant_id, update_id, data) VALUES ($1, $2, $3)', ['school-a', updateId, lost])
  calls.length = 0
  const restarted = createSupport({ pool: ctx.pool, call: botApi, log: ctx.app.log })
  await restarted.resume()
  await restarted.idle()
  assert.equal(of(calls, 'copyMessage').length, 1)
})

test('disconnect keeps the conversations', async () => {
  calls.length = 0
  assert.deepEqual((await ctx.as('owner').delete('/api/support/settings')).json(), { connected: false })
  assert.equal(calls[0].method, 'deleteWebhook')
  assert.equal((await run(dm(ALI, 'x'))).length, 0)
  assert.equal((await tickets(ALI.id)).length, 2)
})
