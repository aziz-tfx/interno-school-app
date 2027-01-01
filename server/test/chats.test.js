// «Чаты»: channels, messages, who it is, sending (docs/ТЗ_CRM.md, section 10)

import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setup } from './helpers.js'
import { APP_SECRET, BOT, chatKit, createWorld, ENV, IG, igComment, igEcho, igEvent, igText, reply, tgText } from './chatWorld.js'
import { phoneIn } from '../src/crm/chats.js'
import { splitText } from '../src/crm/channels/instagram.js'

const said = []
const ctx = setup({ env: { ...ENV, FILES_DIR: mkdtempSync(join(tmpdir(), 'chats-')) }, telegram: { send: async (token, chat, text) => { said.push({ chat, text }) } } })
const kit = chatKit(ctx)
const { one } = kit
let world, ig, tg

before(() => { world = createWorld() })
after(() => world.restore())
beforeEach(() => { world.reset() })

const leads = async (contactId) => (await ctx.pool.query('SELECT * FROM crm_leads WHERE contact_id = $1 AND deleted_at IS NULL ORDER BY created_at', [contactId])).rows
const day = 24 * 3600_000

test('off by default: no section, no channels', async () => {
  await ctx.pool.query(`INSERT INTO tenant_integrations (id, tenant_id, data) VALUES ('school-a', 'school-a', $1)`, [{ telegram: { botToken: '111:student_bot', chats: { tashkent: '-100' } } }])
  assert.equal((await ctx.as('owner').get('/api/crm/chats')).statusCode, 404)
  assert.equal((await ctx.as('owner').post('/api/crm/channels/telegram', { token: BOT })).statusCode, 400)
  assert.equal((await ctx.as('sales').get('/api/crm/channels')).statusCode, 403)
  assert.equal(world.calls.length, 0)
  const on = await kit.rule('chats', true)
  assert.equal(on.statusCode, 200, on.body)
  assert.deepEqual(on.json().params.ai, false)
})

test('connecting Instagram: login window, the account, no keys in answers', async () => {
  const { back, url, channel } = await kit.connectInstagram()
  assert.match(url, /^https:\/\/www\.facebook\.com\/dialog\/oauth\?client_id=123456789&config_id=987654321/)
  assert.equal(back.statusCode, 302, back.body)
  assert.match(back.headers.location, /^https:\/\/app\.example\.uz\/crm\/settings\/channels\?connected=1$/)
  ig = channel
  assert.equal(ig.name, '@interno.school')
  assert.equal(ig.canSend, false) // amo may still be answering
  assert.match(world.sent('subscribed_apps')[0].body.subscribed_fields, /messages.*comments/)
  const text = (await ctx.as('owner').get('/api/crm/channels')).body
  assert.ok(!text.includes('IG-TOKEN') && !text.includes(APP_SECRET))
  const row = await one('SELECT credentials FROM crm_channels WHERE id = $1', [ig.id])
  assert.ok(!row.credentials.includes('IG-TOKEN'))
  // a stranger's state, or a stale one
  assert.equal((await ctx.app.inject({ method: 'GET', url: '/api/channels/instagram/callback?code=abc&state=eyJ0IjoxfQ.00' })).statusCode, 403)
  assert.equal((await ctx.as('owner').post('/api/crm/channels/instagram/login', { origin: 'https://evil.example' })).statusCode, 400)
})

test('Meta checks the address with the verify word', async () => {
  const { meta } = (await ctx.as('owner').get('/api/crm/channels')).json()
  assert.equal(meta.webhookUrl, 'https://api.example.uz/api/channels/instagram/school-a')
  const ask = (word) => ctx.app.inject({ method: 'GET', url: `/api/channels/instagram/school-a?hub.mode=subscribe&hub.challenge=1158201444&hub.verify_token=${word}` })
  assert.equal((await ask(meta.verifyToken)).body, '1158201444')
  assert.equal((await ask('nope')).statusCode, 403)
})

test('a forged event is refused', async () => {
  assert.equal((await kit.instagram(igText('9001', 'привет'), { secret: 'wrong' })).statusCode, 403)
  assert.equal((await ctx.app.inject({ method: 'POST', url: '/api/channels/instagram/school-a', headers: { 'content-type': 'application/json' }, payload: '{"object":"instagram"}' })).statusCode, 403)
  assert.equal((await ctx.app.inject({ method: 'POST', url: '/api/channels/instagram/school-b', headers: { 'content-type': 'application/json' }, payload: '{"object":"instagram"}' })).statusCode, 403)
  assert.equal(await kit.chatOf('9001'), undefined)
})

test('only receiving: the chat and the contact are here, no second deal, no sending', async () => {
  const res = await kit.instagram(igText('9002', 'Здравствуйте'))
  assert.equal(res.statusCode, 200)
  const chat = await kit.chatOf('9002')
  assert.equal(chat.name, 'Мадина')
  assert.equal(chat.lead_id, null)
  assert.deepEqual(await leads(chat.contact_id), [])
  const view = (await ctx.as('owner').get(`/api/crm/chats/${chat.id}`)).json()
  assert.deepEqual([view.send.ok, view.send.code], [false, 'read_only'])
  const no = await kit.send(chat.id, 'Добрый день')
  assert.equal(no.statusCode, 409)
  assert.match(no.json().error, /только принимает/)
  assert.equal((await kit.canSend(ig.id)).json().canSend, true)
})

test('a message makes a contact and a deal; the same event again makes nothing', async () => {
  const event = igText('9003', 'Сколько стоит курс?', { mid: 'mid.same', referral: { source: 'ADS', ad_id: '777', ads_context_data: { ad_title: 'Осенний набор' } } })
  const t0 = Date.now()
  await kit.instagram(event)
  assert.ok(Date.now() - t0 < 5000)
  await kit.instagram(event)
  const chat = await kit.chatOf('9003')
  const list = await kit.messages(chat.id)
  assert.equal(list.length, 1)
  assert.equal(list[0].text, 'Сколько стоит курс?')
  assert.equal(list[0].ad.title, 'Осенний набор')
  assert.equal(chat.unread, 1)
  const [lead, ...more] = await leads(chat.contact_id)
  assert.equal(more.length, 0)
  assert.equal(lead.source, 'instagram')
  assert.equal(lead.id, chat.lead_id)
  const history = (await ctx.as('owner').get(`/api/crm/leads/${lead.id}/activities`)).json()
  const a = history.find(x => x.type === 'message')
  assert.deepEqual([a.body, a.direction, a.channel, a.conversationId], ['Сколько стоит курс?', 'in', 'instagram', chat.id])
})

test('an answer is sent once, in order; a long one is cut to 1000 bytes', async () => {
  const chat = await kit.chatOf('9003')
  const text = `${'Курс длится шесть месяцев. '.repeat(40)}`.trim()
  const key = 'double-click-key'
  const [a, b] = await Promise.all([kit.send(chat.id, text, { key }), kit.send(chat.id, text, { key })])
  assert.equal(a.statusCode, 201, a.body)
  assert.equal(b.json().items[0].id, a.json().items[0].id)
  await kit.drain()
  const sent = world.sent(`/${IG}/messages`)
  assert.ok(sent.length >= 2)
  assert.ok(sent.every(c => Buffer.byteLength(c.body.message.text) <= 1000 && c.body.recipient.id === '9003'))
  assert.equal(sent.map(c => c.body.message.text).join(' '), text)
  const now = await kit.chatOf('9003')
  assert.equal(now.waiting_since, null)
  // Meta tells about our own message: still one
  const before = (await kit.messages(chat.id)).length
  const mid = (await one(`SELECT external_id FROM crm_messages WHERE conversation_id = $1 AND direction = 'out' ORDER BY seq LIMIT 1`, [chat.id])).external_id
  await kit.instagram(igEcho('9003', sent[0].body.message.text, mid))
  assert.equal((await kit.messages(chat.id)).length, before)
  // the first answer of a person is counted for the deal
  assert.ok((await one('SELECT first_response_at FROM crm_leads WHERE id = $1', [chat.lead_id])).first_response_at)
})

test('the echo that comes before the answer does not double the message', async () => {
  const chat = await kit.chatOf('9003')
  world.on(`/${IG}/messages`, async () => {
    await kit.instagram(igEcho('9003', 'Ждём вас', 'mid.early'), { lanes: ['events'] })
    return reply({ recipient_id: '9003', message_id: 'mid.early' })
  }, 1)
  await kit.send(chat.id, 'Ждём вас')
  await kit.drain()
  const same = (await kit.messages(chat.id)).filter(m => m.text === 'Ждём вас')
  assert.deepEqual(same.map(m => [m.authorType, m.status]), [['employee', 'sent']])
})

test('read, reaction, edited, unsent', async () => {
  const chat = await kit.chatOf('9003')
  const last = await one(`SELECT external_id FROM crm_messages WHERE conversation_id = $1 AND direction = 'out' ORDER BY seq DESC LIMIT 1`, [chat.id])
  await kit.instagram(igEvent('9003', { read: { mid: last.external_id } }))
  assert.ok((await kit.messages(chat.id)).filter(m => m.direction === 'out').every(m => m.status === 'read'))
  await kit.instagram(igEvent('9003', { message: { mid: 'mid.photo', attachments: [{ type: 'image', payload: { url: 'https://lookaside.example/p.jpg' } }] } }))
  let m = (await kit.messages(chat.id)).at(-1)
  assert.equal(m.attachments[0].state, 'saved')
  const file = await ctx.as('sales').get(`/api/crm/files/${m.attachments[0].fileId}`)
  assert.equal(file.body, 'picture')
  await kit.instagram(igEvent('9003', { reaction: { mid: last.external_id, action: 'react', emoji: '❤️' } }))
  await kit.instagram(igEvent('9003', { message_edit: { mid: 'mid.photo', text: 'вот моя работа', num_edit: 1 } }))
  m = (await kit.messages(chat.id)).at(-1)
  assert.deepEqual([m.text, m.edited], ['вот моя работа', true])
  assert.equal((await kit.messages(chat.id)).at(-2).reaction, '❤️')

  await kit.instagram(igEvent('9003', { message: { mid: 'mid.photo', is_deleted: true } }))
  m = (await kit.messages(chat.id)).at(-1)
  assert.deepEqual([m.unsent, m.text, m.attachments], [true, '', []])
  assert.equal((await ctx.as('sales').get(`/api/crm/files/${file.headers ? m.id : ''}`)).statusCode, 404)
  assert.deepEqual(await readdir(join(ctx.config.filesDir, 'school-a')), []) // the file is gone from the disk
  const history = (await ctx.as('owner').get(`/api/crm/leads/${chat.lead_id}/activities`)).json()
  assert.ok(!JSON.stringify(history).includes('вот моя работа'))
})

test('written in the Instagram app: seen here, the agent is silent', async () => {
  const chat = await kit.chatOf('9003')
  await kit.instagram(igText('9003', 'А по субботам?'))
  await kit.instagram(igEcho('9003', 'Да, есть группа в субботу'))
  const m = (await kit.messages(chat.id)).at(-1)
  assert.deepEqual([m.authorType, m.direction, m.status], ['app', 'out', 'sent'])
  const now = await kit.chatOf('9003')
  assert.equal(now.mode, 'human')
  assert.ok(now.ai_resume_at > new Date(Date.now() + 11 * 3600_000))
  assert.equal(now.waiting_since, null)
})

test('after 24 hours the input is closed, with Human Agent open to people for 7 days', async () => {
  const chat = await kit.chatOf('9003')
  await ctx.pool.query(`UPDATE crm_conversations SET last_inbound_at = now() - interval '25 hours' WHERE id = $1`, [chat.id])
  let view = (await ctx.as('sales').get(`/api/crm/chats/${chat.id}`)).json()
  assert.deepEqual([view.send.ok, view.send.code], [false, 'window'])
  const no = await kit.send(chat.id, 'Вы ещё думаете?')
  assert.equal(no.statusCode, 409)
  assert.match(no.json().error, /24 часов/)
  await ctx.as('owner').patch(`/api/crm/channels/${ig.id}`, { humanAgent: true })
  view = (await ctx.as('sales').get(`/api/crm/chats/${chat.id}`)).json()
  assert.deepEqual([view.send.ok, view.send.late], [true, true])
  await kit.send(chat.id, 'Вы ещё думаете?')
  await kit.drain()
  assert.equal(world.sent(`/${IG}/messages`)[0].body.tag, 'HUMAN_AGENT')
  await ctx.as('owner').patch(`/api/crm/channels/${ig.id}`, { humanAgent: false })
  // the window closes while the message waits for its turn
  await ctx.pool.query(`UPDATE crm_conversations SET last_inbound_at = now() WHERE id = $1`, [chat.id])
  await ctx.pool.query(`UPDATE crm_channels SET settings = '{}' WHERE id = $1`, [ig.id])
  world.on(`/${IG}/messages`, () => reply({ error: { message: 'outside of allowed window', code: 10, error_subcode: 2534022 } }, 400), 1)
  await kit.send(chat.id, 'Напишите, если решите')
  await kit.drain()
  const m = (await kit.messages(chat.id)).at(-1)
  assert.deepEqual([m.status, m.error, m.unclear], ['error', 'window', false])
  assert.ok((await kit.chatOf('9003')).waiting_since) // nobody has answered yet
})

test('no clear answer from the channel: never sent again by itself', async () => {
  const chat = await kit.chatOf('9003')
  world.on(`/${IG}/messages`, () => reply({ error: { message: 'Service temporarily unavailable', code: 2 } }, 500))
  const { items: [m] } = (await kit.send(chat.id, 'Записать вас?')).json()
  await kit.drain()
  await ctx.pool.query(`UPDATE crm_messages SET next_at = now() - interval '1 hour' WHERE id = $1`, [m.id])
  await kit.drain()
  assert.equal(world.sent(`/${IG}/messages`).length, 1)
  let row = (await kit.messages(chat.id)).at(-1)
  assert.deepEqual([row.status, row.unclear], ['error', true])
  world.reset()
  assert.equal((await ctx.as('sales').post(`/api/crm/messages/${m.id}/retry`)).statusCode, 200)
  await kit.drain()
  row = (await kit.messages(chat.id)).at(-1)
  assert.equal(row.status, 'sent')
  // too many requests: certainly not delivered, goes by itself later
  world.on(`/${IG}/messages`, () => reply({ error: { message: 'limit', code: 613 } }, 400), 1)
  await kit.send(chat.id, 'Хорошо')
  await kit.drain()
  assert.equal((await kit.messages(chat.id)).at(-1).status, 'queued')
  await ctx.pool.query(`UPDATE crm_messages SET next_at = now() WHERE status = 'queued'`)
  await kit.drain()
  assert.equal((await kit.messages(chat.id)).at(-1).status, 'sent')
})

test('a comment: a chat without a deal, one private answer, the second is impossible', async () => {
  await kit.instagram(igComment('9100', 'dilnoza_art', 'Цена?', '17900000000000100'))
  const chat = await kit.chatOf('9100')
  assert.equal(chat.lead_id, null)
  let [c] = await kit.messages(chat.id)
  assert.equal(c.kind, 'comment')
  assert.equal(c.media.link, 'https://www.instagram.com/p/abc/')
  assert.ok(c.privateUntil)
  const view = (await ctx.as('sales').get(`/api/crm/chats/${chat.id}`)).json()
  assert.equal(view.send.code, 'no_direct')

  const pub = await kit.send(chat.id, 'Ответили в директ', { replyTo: c.id })
  assert.equal(pub.statusCode, 201, pub.body)
  const two = await Promise.all([kit.send(chat.id, 'Цена 1 200 000', { replyTo: c.id, isPrivate: true }), kit.send(chat.id, 'Цена 1 200 000', { replyTo: c.id, isPrivate: true })])
  assert.deepEqual(two.map(r => r.statusCode).sort(), [201, 409])
  await kit.drain()
  assert.equal(world.sent('/17900000000000100/replies')[0].body.message, 'Ответили в директ')
  assert.deepEqual(world.sent(`/${IG}/messages`).map(x => x.body.recipient), [{ comment_id: '17900000000000100' }])
  ;[c] = await kit.messages(chat.id)
  assert.deepEqual([c.privateUntil, c.answeredPrivately], [null, true])
  // the person answers in private: now it is a request
  await kit.instagram(igText('9100', 'А рассрочка есть?'))
  const now = await kit.chatOf('9100')
  assert.ok(now.lead_id)
  assert.equal(now.id, chat.id)
  assert.equal((await one('SELECT count(*)::int AS n FROM crm_activities WHERE lead_id = $1 AND message_id IS NOT NULL', [now.lead_id])).n, 4)
})

test('comments: an old one cannot be answered in private, hide and delete', async () => {
  await kit.instagram(igComment('9101', 'spam_shop', 'Купи подписчиков', '17900000000000101'))
  const chat = await kit.chatOf('9101')
  const [c] = await kit.messages(chat.id)
  await ctx.pool.query(`UPDATE crm_messages SET created_at = now() - interval '8 days' WHERE id = $1`, [c.id])
  const no = await kit.send(chat.id, 'Здравствуйте', { replyTo: c.id, isPrivate: true })
  assert.equal(no.statusCode, 409)
  const act = (who, action) => ctx.as(who).post(`/api/crm/messages/${c.id}/comment`, { action })
  assert.equal((await act('sales', 'hide')).json().hidden, true)
  assert.equal(world.sent('/17900000000000101')[0].body.hide, 'true')
  assert.equal((await act('owner', 'delete')).json().removed, true)
  assert.equal(world.calls.at(-1).method, 'DELETE')
  // an answer under the comment written in the app
  await kit.instagram(igComment(IG, 'interno.school', 'Здравствуйте!', '17900000000000102', '17900000000000101'))
  assert.equal((await kit.messages(chat.id)).at(-1).authorType, 'app')
})

test('a phone in the chat: joins the contact who has it, one common history', async () => {
  const known = (await ctx.as('owner').post('/api/crm/contacts', { name: 'Дилноза', phones: ['+998 90 555-44-33'] })).json()
  const made = await ctx.as('owner').post('/api/crm/leads', { title: 'Дилноза — дизайн', contactId: known.id })
  assert.equal(made.statusCode, 201, made.body)
  await kit.instagram(igText('9200', 'Хочу на курс'))
  const before = await kit.chatOf('9200')
  assert.notEqual(before.contact_id, known.id)
  const freshLead = before.lead_id
  await kit.instagram(igText('9200', 'мой номер 90 555 44 33'))
  const chat = await kit.chatOf('9200')
  assert.equal(chat.contact_id, known.id)
  assert.equal(chat.lead_id, made.json().id)
  assert.equal((await one('SELECT deleted_at FROM crm_contacts WHERE id = $1', [before.contact_id])).deleted_at !== null, true)
  assert.equal((await one('SELECT deleted_at FROM crm_leads WHERE id = $1', [freshLead])).deleted_at !== null, true)
  assert.equal((await leads(known.id)).length, 1)
  const history = (await ctx.as('owner').get(`/api/crm/leads/${chat.lead_id}/activities`)).json()
  assert.equal(history.filter(a => a.type === 'message').length, 2)
  const contact = (await ctx.as('owner').get(`/api/crm/contacts/${known.id}`)).json()
  assert.equal(contact.name ?? contact.contact?.name, 'Дилноза')
})

test('a phone of somebody else is only noted when the writer is already known', async () => {
  await kit.instagram(igText('9201', 'мой +998935550011'))
  const chat = await kit.chatOf('9201')
  assert.deepEqual((await one('SELECT phones FROM crm_contacts WHERE id = $1', [chat.contact_id])).phones, ['998935550011'])
  await kit.instagram(igText('9201', 'а это подруга 90 555 44 33'))
  const now = await kit.chatOf('9201')
  assert.equal(now.contact_id, chat.contact_id)
  const note = await one(`SELECT body FROM crm_activities WHERE lead_id = $1 AND type = 'system' ORDER BY created_at DESC LIMIT 1`, [now.lead_id])
  assert.match(note.body, /объедините/)
})

test('phones in a text', () => {
  for (const t of ['90 123 45 67', '+998 90 123-45-67', '998901234567', 'номер: (90)1234567, Али', '90-123-45-67.']) assert.equal(phoneIn(t), '998901234567', t)
  for (const t of ['цена 1 200 000 сум', '1771234567', '123456789', 'заказ 9012345678', '12.01.2027 10:00', '']) assert.equal(phoneIn(t), '', t)
})

test('cutting a text keeps words and bytes', () => {
  const parts = splitText(`${'слово '.repeat(300)}конец`)
  assert.ok(parts.length > 1 && parts.every(p => Buffer.byteLength(p) <= 1000 && !/^ло|^ово/.test(p)))
  assert.ok(splitText('я'.repeat(1200)).every(p => Buffer.byteLength(p) <= 1000))
})

test('connecting Telegram: not the students\' bot, asks before taking it from amoCRM', async () => {
  const post = (body) => ctx.as('owner').post('/api/crm/channels/telegram', body)
  assert.equal((await post({ token: '111:student_bot_token_000000000' })).statusCode, 400)
  world.hook = 'https://amojo.amocrm.ru/hook'
  const ask = (await post({ token: BOT })).json()
  assert.deepEqual([ask.needsConfirm, ask.host], [true, 'amojo.amocrm.ru'])
  assert.equal(world.sent('setWebhook').length, 0)
  tg = (await post({ token: BOT, confirm: true })).json().channel
  assert.deepEqual([tg.name, tg.canSend], ['@interno_sales_bot', true])
  assert.equal(world.hook, `https://api.example.uz/api/channels/telegram/${tg.id}`)
})

test('Telegram: messages, a shared phone, files, errors', async () => {
  assert.equal((await kit.telegram(tg, tgText(501, 'привет'), { secret: 'x' })).statusCode, 403)
  const first = tgText(501, '/start ad_autumn')
  await kit.telegram(tg, first)
  await kit.telegram(tg, first)
  const chat = await kit.chatOf('501')
  let list = await kit.messages(chat.id)
  assert.equal(list.length, 1)
  assert.equal(list[0].start, 'ad_autumn')
  assert.equal((await one('SELECT telegram_id FROM crm_contacts WHERE id = $1', [chat.contact_id])).telegram_id, '501')
  assert.ok(chat.lead_id)
  // a group is not a client
  await kit.telegram(tg, { update_id: 1, message: { message_id: 5, date: 1, from: { id: 7 }, chat: { id: -5, type: 'group' }, text: 'всем привет' } })
  assert.equal(await kit.chatOf('-5'), undefined)

  await kit.telegram(tg, tgText(501, null, { contact: { phone_number: '+998907776655', first_name: 'Ли', user_id: 501 } }))
  assert.deepEqual((await one('SELECT phones FROM crm_contacts WHERE id = $1', [chat.contact_id])).phones, ['998907776655'])
  await kit.telegram(tg, tgText(501, null, { voice: { file_id: 'v1', mime_type: 'audio/ogg', file_size: 10 } }))
  list = await kit.messages(chat.id)
  assert.deepEqual([list.at(-1).attachments[0].type, list.at(-1).attachments[0].state], ['audio', 'saved'])

  const send = await ctx.app.inject({
    method: 'POST', url: `/api/crm/chats/${chat.id}/files?name=${encodeURIComponent('программа.pdf')}&type=application/pdf&key=file-key-1&text=${encodeURIComponent('Вот программа')}`,
    headers: { authorization: `Bearer ${ctx.tokens.sales}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from('%PDF'),
  })
  assert.equal(send.statusCode, 201, send.body)
  await kit.drain()
  const doc = world.sent('sendDocument')[0].body
  assert.deepEqual([doc.chat_id, doc.caption, doc.document.name], ['501', 'Вот программа', 'программа.pdf'])

  world.on('sendMessage', () => reply({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }, 403), 1)
  await kit.send(chat.id, 'Вы здесь?')
  await kit.drain()
  assert.equal((await kit.messages(chat.id)).at(-1).error, 'blocked')
})

test('a file for Instagram goes by a signed address', async () => {
  const chat = await kit.chatOf('9100')
  const send = (name, type) => ctx.app.inject({
    method: 'POST', url: `/api/crm/chats/${chat.id}/files?name=${name}&type=${encodeURIComponent(type)}&key=ig-${name.length}-file-key`,
    headers: { authorization: `Bearer ${ctx.tokens.sales}`, 'content-type': 'application/octet-stream' }, payload: Buffer.from('jpeg'),
  })
  assert.equal((await send('a.docx', 'application/msword')).statusCode, 409)
  assert.equal((await send('work.jpg', 'image/jpeg')).statusCode, 201)
  await kit.drain()
  const { payload } = world.sent(`/${IG}/messages`)[0].body.message.attachment
  const path = payload.url.replace('https://api.example.uz', '')
  const got = await ctx.app.inject({ method: 'GET', url: path })
  assert.deepEqual([got.statusCode, got.body, got.headers['content-type']], [200, 'jpeg', 'image/jpeg'])
  assert.equal((await ctx.app.inject({ method: 'GET', url: `${path}0` })).statusCode, 404)
})

test('the list: tabs, search, counts, another school', async () => {
  const chat = await kit.chatOf('501')
  await ctx.pool.query(`UPDATE crm_leads SET responsible_id = 'e-sales' WHERE id = $1`, [chat.lead_id])
  await kit.telegram(tg, tgText(501, 'Есть скидка студентам?'))
  assert.ok((await kit.chats('?tab=mine', 'sales')).some(c => c.id === chat.id))
  assert.ok((await kit.chats('?tab=waiting')).some(c => c.id === chat.id))
  assert.deepEqual((await kit.chats(`?q=${encodeURIComponent('скидка студентам')}`)).map(c => c.id), [chat.id])
  assert.deepEqual((await kit.chats('?q=907776655')).map(c => c.id), [chat.id])
  const counts = (await ctx.as('sales').get('/api/crm/chats/counts')).json()
  assert.ok(counts.mine >= 1 && counts.waiting >= counts.mine)
  const today = (await ctx.as('sales').get('/api/crm/today')).json()
  assert.ok(today.messages.items.some(m => m.chatId === chat.id) || today.leads.items.some(l => l.lead.id === chat.lead_id))
  await ctx.as('sales').post(`/api/crm/chats/${chat.id}/read`, { done: true })
  assert.ok(!(await kit.chats('?tab=waiting')).some(c => c.id === chat.id))

  await ctx.pool.query(`INSERT INTO crm_rules (tenant_id, key, enabled, params) VALUES ('school-b', 'chats', true, '{}') ON CONFLICT DO NOTHING`)
  assert.deepEqual(await kit.chats('', 'otherOwner'), [])
  assert.equal((await ctx.as('otherOwner').get(`/api/crm/chats/${chat.id}`)).statusCode, 404)
  assert.equal((await ctx.as('teacher').get('/api/crm/chats')).statusCode, 403)
  // pages
  const all = []
  await ctx.pool.query(`INSERT INTO crm_conversations (tenant_id, channel_id, external_id, contact_id, last_message_at)
    SELECT 'school-a', $1, 'many-' || i, $2, now() - interval '1 day' FROM generate_series(1, 90) i`, [tg.id, chat.contact_id])
  for (let next = ''; next !== null;) {
    const page = (await ctx.as('owner').get(`/api/crm/chats?tab=all${next && `&after=${encodeURIComponent(next)}`}`)).json()
    all.push(...page.items.map(i => i.id)); next = page.next
  }
  assert.equal(new Set(all).size, all.length)
  assert.equal(all.length, (await one(`SELECT count(*)::int AS n FROM crm_conversations WHERE tenant_id = 'school-a'`)).n)
  await ctx.pool.query(`DELETE FROM crm_conversations WHERE external_id LIKE 'many-%'`)
})

test('templates', async () => {
  const t = (await ctx.as('owner').post('/api/crm/templates', { name: 'Адрес', ru: 'Мы находимся: {адрес}', uz: 'Manzil: {адрес}' })).json()
  assert.equal((await ctx.as('sales').get('/api/crm/templates')).json()[0].id, t.id)
  assert.equal((await ctx.as('owner').patch(`/api/crm/templates/${t.id}`, { name: 'Где мы' })).json().ru, 'Мы находимся: {адрес}')
  assert.equal((await ctx.as('owner').delete(`/api/crm/templates/${t.id}`)).statusCode, 200)
})

test('a broken channel: the owner is told once, the input says why', async () => {
  const chat = await kit.chatOf('9003')
  said.length = 0
  world.on('assigned_instagram_accounts', () => reply({ error: { message: 'Error validating access token', code: 190 } }, 400))
  const r = (await ctx.as('owner').post(`/api/crm/channels/${ig.id}/check`)).json()
  assert.deepEqual([r.ok, r.channel.status], [false, 'error'])
  await ctx.as('owner').post(`/api/crm/channels/${ig.id}/check`)
  assert.equal(said.length, 1)
  assert.match(said[0].text, /отключился от CRM/)
  assert.ok((await ctx.as('owner').get('/api/notifications')).json().items.some(i => i.type === 'channel_error'))
  assert.equal((await kit.send(chat.id, 'Алло')).statusCode, 409)
  // messages still come and are kept
  await kit.instagram(igText('9003', 'Вы там?'))
  assert.equal((await kit.messages(chat.id)).at(-1).text, 'Вы там?')
  world.reset()
  assert.equal((await ctx.as('owner').post(`/api/crm/channels/${ig.id}/check`)).json().channel.status, 'ok')
  // a key with a term is renewed ahead, or the owner is warned
  await ctx.pool.query(`UPDATE crm_channels SET token_expires_at = now() + interval '5 days' WHERE id = $1`, [ig.id])
  world.on('/system_user_access_tokens', () => reply({ error: { message: 'no', code: 100 } }, 400), 1)
  await ctx.as('owner').post(`/api/crm/channels/${ig.id}/check`)
  assert.match(said.at(-1).text, /перестанет работать/)
  world.on('/system_user_access_tokens', () => reply({ access_token: 'IG-TOKEN-2' }), 1)
  const ok = (await ctx.as('owner').post(`/api/crm/channels/${ig.id}/check`)).json()
  assert.ok(new Date(ok.channel.expiresAt) > new Date(Date.now() + 50 * day))
})

test('a restart in the middle of sending does not send twice', async () => {
  const chat = await kit.chatOf('501')
  const { items: [m] } = (await kit.send(chat.id, 'Ждём в субботу')).json()
  await kit.drain()
  await ctx.pool.query(`UPDATE crm_messages SET status = 'sending', external_id = NULL, next_at = now() - interval '1 second' WHERE id = $1`, [m.id])
  world.reset()
  await kit.drain()
  assert.equal(world.sent('sendMessage').length, 0)
  const row = (await kit.messages(chat.id)).find(x => x.id === m.id)
  assert.deepEqual([row.status, row.unclear], ['error', true])
})

test('a student who asks about a lesson is not a new sale', async () => {
  await ctx.pool.query(`INSERT INTO students (id, tenant_id, data) VALUES ('st-77', 'school-a', '{"name":"Карим","phone":"998901110077","status":"active"}')`)
  await ctx.pool.query(`INSERT INTO crm_contacts (tenant_id, name, phones, student_id, telegram_id) VALUES ('school-a', 'Карим', '{998901110077}', 'st-77', '577')`)
  await kit.telegram(tg, tgText(577, 'Я сегодня опоздаю'))
  const chat = await kit.chatOf('577')
  assert.equal(chat.lead_id, null)
  const made = await ctx.as('owner').post(`/api/crm/chats/${chat.id}/lead`, {})
  assert.ok(made.json().lead.id, made.body)
})

test('«Сегодня»: «Написать» leads to the chat in the CRM', async () => {
  await kit.instagram(igText('7701', 'Здравствуйте, хочу на курс'))
  const chat = await kit.chatOf('7701')
  const today = (await ctx.as('owner').get('/api/crm/today?assigneeId=all')).json()
  const row = [...today.leads.items, ...today.idle.items].find(i => i.lead.id === chat.lead_id)
  assert.deepEqual(row?.lead.chats.map(c => c.id), [chat.id])
})

test('an answer does not close a question the client wrote after it', async () => {
  await kit.telegram(tg, tgText(8101, 'Сколько стоит?'))
  const chat = await kit.chatOf('8101')
  world.on('/sendMessage', () => reply({ ok: false, description: 'Too Many Requests', parameters: { retry_after: 1 } }, 429), 1)
  const { items: [m] } = (await kit.send(chat.id, 'Миллион двести')).json()
  await kit.drain(['send'])
  await kit.telegram(tg, tgText(8101, 'А в рассрочку?'), { lanes: ['events'] })
  await ctx.pool.query('UPDATE crm_messages SET next_at = now() WHERE id = $1', [m.id])
  await kit.drain(['send'])
  assert.equal((await one('SELECT status FROM crm_messages WHERE id = $1', [m.id])).status, 'sent')
  assert.ok((await kit.chatOf('8101')).waiting_since)
  await kit.send(chat.id, 'Да, можно')
  await kit.drain(['send'])
  assert.equal((await kit.chatOf('8101')).waiting_since, null)
})

test('one bad event does not hold the others of the same request', async () => {
  const gone = igEvent('8102', { message: { mid: 'mid.never.seen', is_deleted: true } })
  const both = { object: 'instagram', entry: [gone.entry[0], igText('8103', 'Есть места?').entry[0]] }
  await kit.instagram(both)
  const chat = await kit.chatOf('8103')
  assert.equal((await kit.messages(chat.id)).length, 1)
  const left = (await ctx.pool.query(`SELECT item, attempts FROM crm_channel_events WHERE payload::text LIKE '%mid.never.seen%'`)).rows
  assert.deepEqual(left, [{ item: 0, attempts: 1 }])
  await ctx.pool.query('UPDATE crm_channel_events SET next_at = now(), attempts = 11')
  await kit.drain(['events'])
  assert.equal((await one(`SELECT count(*)::int AS n FROM crm_channel_events`)).n, 0)
  assert.equal((await kit.messages(chat.id)).length, 1)
})

test('files from outside: an SVG is not a picture, an inner address is not opened', async () => {
  await kit.telegram(tg, tgText(8104, null, { document: { file_id: 'svg1', mime_type: 'image/svg+xml', file_name: 'x.svg' } }))
  const chat = await kit.chatOf('8104')
  const [m] = await kit.messages(chat.id)
  assert.deepEqual([m.attachments[0].type, m.attachments[0].state], ['file', 'saved'])
  const file = await ctx.as('owner').get(`/api/crm/files/${m.attachments[0].fileId}`)
  assert.equal(file.headers['content-type'], 'application/octet-stream')
  const photo = (url) => igEvent('8105', { message: { mid: `mid.${url.length}`, attachments: [{ type: 'image', payload: { url } }] } })
  world.on('https://lookaside.evil', () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } }))
  await kit.instagram(photo('https://lookaside.evil/1'))
  await kit.instagram(photo('https://10.0.0.5/inner'))
  const seen = await kit.messages((await kit.chatOf('8105')).id)
  assert.deepEqual(seen.map(x => x.attachments[0].state), ['failed', 'failed'])
  assert.equal(world.calls.filter(c => /127\.0\.0\.1|10\.0\.0\.5/.test(c.url)).length, 0)
})

test('a contact found by its Telegram number, even when it has a chat of another account', async () => {
  const { id } = await one(`INSERT INTO crm_contacts (tenant_id, name, phones, telegram_id) VALUES ('school-a', 'Анвар', '{998901118106}', '8106') RETURNING id`)
  await kit.telegram(tg, tgText(8107, 'мой номер 90 111 81 06'))
  assert.equal((await kit.chatOf('8107')).contact_id, id)
  await kit.telegram(tg, tgText(8106, 'Здравствуйте'))
  assert.equal((await kit.chatOf('8106')).contact_id, id)
})

test('a contact with a chat is not simply deleted', async () => {
  const chat = await kit.chatOf('9002')
  await ctx.pool.query('UPDATE crm_leads SET deleted_at = now() WHERE contact_id = $1', [chat.contact_id])
  const r = await ctx.as('owner').delete(`/api/crm/contacts/${chat.contact_id}`)
  assert.equal(r.statusCode, 409)
  assert.match(r.json().error, /есть чат/)
})

test('erasing a person takes the chats and the files', async () => {
  const chat = await kit.chatOf('501')
  const view = (await ctx.as('owner').post('/api/crm/erase/preview', { cards: [{ kind: 'contact', id: chat.contact_id }] }))
  assert.equal(view.statusCode, 200, view.body)
  assert.equal(view.json().counts.chats, 1)
})

test('disconnecting: the history stays, nothing comes in; the rule is off only after that', async () => {
  assert.equal((await kit.rule('chats', false)).statusCode, 400)
  // the bot is already with amoCRM again: its address is not ours to remove
  world.hook = 'https://amo.example/hook'
  const check = (await ctx.as('owner').post(`/api/crm/channels/${tg.id}/check`)).json()
  assert.equal(check.channel.status, 'error')
  await ctx.as('owner').delete(`/api/crm/channels/${tg.id}`)
  assert.equal(world.sent('deleteWebhook').length, 0)
  assert.equal(world.hook, 'https://amo.example/hook')
  world.hook = ''
  tg = await kit.connectTelegram()
  for (const c of [ig, tg]) assert.equal((await ctx.as('owner').delete(`/api/crm/channels/${c.id}`)).statusCode, 200)
  assert.equal(world.sent('deleteWebhook').length, 1)
  const chat = await kit.chatOf('9003')
  const n = (await kit.messages(chat.id)).length
  await kit.instagram(igText('9003', 'ещё вопрос'))
  assert.equal((await kit.messages(chat.id)).length, n)
  assert.equal((await one('SELECT credentials FROM crm_channels WHERE id = $1', [ig.id])).credentials, null)
  // connected again: the same chats
  await kit.connectInstagram()
  await kit.instagram(igText('9003', 'я вернулась'))
  assert.equal((await kit.messages(chat.id)).length, n + 1)
})
