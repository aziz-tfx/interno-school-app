// The AI agent in the CRM's own chats, without amoCRM (docs/ТЗ_CRM.md, 10.3)

import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setup } from './helpers.js'
import { chatKit, createWorld, ENV, IG, igComment, igEcho, igEvent, igText, reply, say, tgText } from './chatWorld.js'
import { suggestedPlan } from './mapping.js'
import { runFollowUps } from '../src/vercel/_lib/aiAgent.js'
import { configureAmoFetch } from '../src/vercel/_lib/amoFetch.js'

const ctx = setup({ env: { ...ENV, APP_URL: 'https://app.example.uz', FILES_DIR: mkdtempSync(join(tmpdir(), 'chats-')) }, telegram: { send: async () => {} } })
const kit = chatKit(ctx)
const { one } = kit
let world, ig, tg

const agent = (extra = {}) => ctx.pool.query(
  `INSERT INTO tenant_integrations (id, tenant_id, data) VALUES ('school-a', 'school-a', $1) ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data`,
  [{ telegram: { botToken: '111:student_bot', chats: { tashkent: '-100' } },
     amocrm: { subdomain: 'interno', accessToken: 'amo-token' },
     aiAgent: { enabled: true, testMode: false, openaiKey: 'sk-test', model: 'gpt-4.1-mini', knowledge: 'Курс дизайна 1 200 000 сум', webhookKey: 'hook-key', contactReplyFieldId: '1', salesbotId: '2', includeCourses: false, ...extra } }])
const models = () => world.sent('chat/completions')
const managers = () => world.sent('/bot111:student_bot/sendMessage').map(c => c.body.text)
const last = async (id) => (await kit.messages(id)).at(-1)

before(() => { world = createWorld(); configureAmoFetch({ minIntervalMs: 0 }) })
after(() => world.restore())
beforeEach(() => { world.reset() })

test('the agent stays with amoCRM until it is switched', async () => {
  await agent()
  const funnels = await ctx.as('owner').post('/api/crm/mapping', await suggestedPlan(ctx.as('owner')))
  assert.equal(funnels.statusCode, 200, funnels.body)
  await kit.rule('chats', true)
  ig = (await kit.connectInstagram()).channel
  tg = await kit.connectTelegram()
  await kit.canSend(ig.id)
  await kit.instagram(igText('1001', 'Здравствуйте'))
  const chat = await kit.chatOf('1001')
  assert.equal(chat.ai_due_at, null)
  assert.equal(models().length, 0)
  const r = await kit.rule('chats', undefined, { ai: true })
  assert.equal(r.json().params.ai, true, r.body)
})

test('answers after a pause, all the client wrote at once, and remembers the talk', async () => {
  await kit.instagram(igText('1002', 'Здравствуйте'))
  await kit.instagram(igText('1002', 'сколько стоит дизайн?'))
  assert.equal(models().length, 0) // the client may still be writing
  world.ai.push(say('Здравствуйте! Курс дизайна стоит 1 200 000 сум.'))
  const { id } = await kit.chatOf('1002')
  await kit.agentNow(id)
  assert.equal(models().length, 1)
  const { messages } = models()[0].body
  assert.match(messages[0].content, /1 200 000/)
  assert.match(messages[0].content, /скидк/)
  assert.equal(messages.at(-1).content, 'Здравствуйте\nсколько стоит дизайн?')
  const m = await last(id)
  assert.deepEqual([m.authorType, m.status, m.text], ['ai', 'sent', 'Здравствуйте! Курс дизайна стоит 1 200 000 сум.'])
  const chat = await kit.chatOf('1002')
  assert.equal(chat.waiting_since, null)
  assert.ok(chat.follow_up_at)
  await kit.instagram(igText('1002', 'А рассрочка?'))
  await kit.agentNow(id)
  assert.deepEqual(models().at(-1).body.messages.slice(1).map(x => x.role), ['user', 'user', 'assistant', 'user'])
  assert.equal(world.sent('amocrm.ru').length, 0)
})

test('books an open lesson from the school\'s list, without amoCRM', async () => {
  await ctx.pool.query(`INSERT INTO crm_rules (tenant_id, key, enabled, params) VALUES ('school-a', 'lessons', true, '{}') ON CONFLICT (tenant_id, key) DO UPDATE SET enabled = true`)
  const { rows: [lesson] } = await ctx.pool.query(
    `INSERT INTO crm_open_lessons (tenant_id, branch_id, starts_at, seats) VALUES ('school-a', 'tashkent', now() + interval '2 days', 5) RETURNING id`)
  await kit.instagram(igText('1003', 'Хочу на пробный'))
  const { id } = await kit.chatOf('1003')
  world.ai.push(say('', [['book_open_lesson', { lesson_id: lesson.id, date_time: 'послезавтра', name: 'Сабина' }]]), say('Оставьте номер телефона, пожалуйста'))
  await kit.agentNow(id)
  assert.match(JSON.parse(models().at(-1).body.messages.at(-1).content).error, /телефон/)
  world.ai.push(say('', [['book_open_lesson', { lesson_id: lesson.id, date_time: 'послезавтра', name: 'Сабина', phone: '+998 90 222 33 44' }]]), say('Записала вас!'))
  await kit.instagram(igText('1003', 'Сабина'))
  await kit.agentNow(id)
  const chat = await kit.chatOf('1003')
  const b = await one('SELECT * FROM crm_lesson_bookings WHERE lesson_id = $1', [lesson.id])
  assert.equal(b?.lead_id, chat.lead_id, JSON.stringify(models().at(-1).body.messages.at(-1)))
  const c = await one('SELECT name, phones FROM crm_contacts WHERE id = $1', [chat.contact_id])
  assert.deepEqual([c.name, c.phones], ['Сабина', ['998902223344']])
  assert.match((await last(id)).actions[0], /Записан на открытый урок/)
  assert.ok(managers().some(t => /Запись на открытый урок/.test(t) && t.includes(`https://app.example.uz/crm/chats?chat=${id}`)))
  assert.equal(world.sent('amocrm.ru').length, 0)
})

test('hands over to a manager: the client waits, the agent is silent until turned on', async () => {
  await kit.instagram(igText('1004', 'Хочу поговорить с человеком'))
  const { id } = await kit.chatOf('1004')
  world.ai.push(say('', [['handoff_to_manager', { reason: 'просит менеджера' }]]), say('Передаю менеджеру!'))
  await kit.agentNow(id)
  let chat = await kit.chatOf('1004')
  assert.deepEqual([chat.mode, chat.handoff_reason, chat.ai_resume_at], ['human', 'просит менеджера', null])
  assert.ok(chat.waiting_since)
  assert.equal((await last(id)).status, 'sent')
  assert.match(managers()[0], /Клиент ждёт менеджера/)
  const before = models().length
  await kit.instagram(igText('1004', 'алло'))
  await kit.agentNow(id)
  assert.equal(models().length, before)
  const log = (await ctx.app.inject({ method: 'GET', url: '/api/ai/amo-agent?mode=log&tenantId=school-a', headers: { authorization: `Bearer ${ctx.tokens.owner}` } })).json()
  const item = log.conversations.find(c => c.id === `crm:${id}`)
  assert.deepEqual([item.paused, item.handoffReason, item.channel], [true, 'просит менеджера', 'instagram'])
  const detail = (await ctx.app.inject({ method: 'GET', url: `/api/ai/amo-agent?mode=log&tenantId=school-a&id=crm:${id}`, headers: { authorization: `Bearer ${ctx.tokens.owner}` } })).json()
  assert.equal(detail.conversation.messages.length, 3)

  assert.equal((await ctx.as('sales').post(`/api/crm/chats/${id}/mode`, { mode: 'ai' })).json().mode, 'ai')
  await kit.drain()
  assert.equal(models().length, before + 1) // the client was waiting
  chat = await kit.chatOf('1004')
  assert.equal(chat.waiting_since, null)
})

test('«Забрать себе», an employee\'s answer and the Instagram app silence it', async () => {
  const silent = async (person, act) => {
    await kit.instagram(igText(person, 'вопрос'))
    const { id } = await kit.chatOf(person)
    await act(id)
    const n = models().length
    await kit.instagram(igText(person, 'ещё вопрос'))
    await kit.agentNow(id)
    assert.equal(models().length, n, person)
    const c = await kit.chatOf(person)
    assert.equal(c.mode, 'human')
    return id
  }
  await silent('1011', (id) => ctx.as('sales').post(`/api/crm/chats/${id}/mode`, { mode: 'human' }))
  await silent('1012', async (id) => { await kit.send(id, 'Добрый день, я Гулнора'); await kit.drain() })
  const id = await silent('1013', () => kit.instagram(igEcho('1013', 'Пишу из приложения')))
  // the pause is over: the next message goes to the agent again
  await ctx.pool.query(`UPDATE crm_conversations SET ai_resume_at = now() - interval '1 minute' WHERE id = $1`, [id])
  await kit.instagram(igText('1013', 'а цена?'))
  await kit.agentNow(id)
  assert.equal((await last(id)).authorType, 'ai')
})

test('a person took the chat while the model was thinking: its answer is dropped', async () => {
  await kit.instagram(igText('1020', 'вопрос'))
  const { id } = await kit.chatOf('1020')
  world.on('chat/completions', async () => { await ctx.as('sales').post(`/api/crm/chats/${id}/mode`, { mode: 'human' }); return reply(say('Поздно')) }, 1)
  await kit.agentNow(id)
  assert.ok((await kit.messages(id)).every(m => m.authorType !== 'ai'))
  // the client wrote more meanwhile: one answer to everything
  await kit.instagram(igText('1021', 'раз'))
  const { id: id2 } = await kit.chatOf('1021')
  world.on('chat/completions', async () => { await kit.instagram(igText('1021', 'два'), { lanes: ['events'] }); return reply(say('только на раз')) }, 1)
  await kit.agentNow(id2)
  world.ai.push(say('на всё'))
  await kit.agentNow(id2)
  assert.deepEqual((await kit.messages(id2)).map(m => m.text), ['раз', 'два', 'на всё'])
})

test('understands a voice message and sees a photo', async () => {
  await kit.telegram(tg, tgText(2001, null, { voice: { file_id: 'v77', mime_type: 'audio/ogg' } }))
  await kit.telegram(tg, tgText(2001, null, { photo: [{ file_id: 'p1' }, { file_id: 'p2' }], caption: 'вот моя работа' }))
  const { id } = await kit.chatOf('2001')
  await kit.agentNow(id)
  const turn = models()[0].body.messages.at(-1).content
  assert.match(turn[0].text, /Голосовое сообщение, расшифровка\] Сколько стоит курс дизайна\?\nвот моя работа/)
  assert.match(turn[1].image_url.url, /^data:image\/jpeg;base64,/)
  assert.equal((await kit.messages(id))[0].transcript, 'Сколько стоит курс дизайна?')
  assert.match(models()[0].body.messages[0].content, /в Telegram/)
})

test('a comment is answered in public; no reminders there', async () => {
  await kit.instagram(igComment('1030', 'nodira', 'Цена?', '17900000000000300'))
  const { id } = await kit.chatOf('1030')
  world.ai.push(say('Напишите нам в директ!'))
  await kit.agentNow(id)
  assert.equal(world.sent('/17900000000000300/replies')[0].body.message, 'Напишите нам в директ!')
  const chat = await kit.chatOf('1030')
  assert.deepEqual([chat.follow_up_at, chat.lead_id], [null, null])
})

test('reminds after 2 and 20 hours, not later than the window and not after an answer', async () => {
  const { id } = await kit.chatOf('1002')
  const hour = (new Date().getUTCHours() + 5) % 24
  ctx.app.chats.deps.now = () => Date.UTC(2027, 0, 4, 7) // noon in Tashkent, whatever the clock says
  const due = () => ctx.pool.query(`UPDATE crm_conversations SET follow_up_at = now(), follow_up_base = now() - interval '2 hours' WHERE id = $1 AND follow_up_at IS NOT NULL`, [id])
  await due()
  world.ai.push(say('Удалось подумать?'))
  await kit.drain()
  const m = await last(id)
  assert.deepEqual([m.text, m.followUp], ['Удалось подумать?', true], `hour ${hour}`)
  let chat = await kit.chatOf('1002')
  assert.equal(chat.follow_ups_sent, 1)
  assert.ok(chat.follow_up_at > new Date(Date.now() + 17 * 3600_000))
  await ctx.pool.query(`UPDATE crm_conversations SET last_inbound_at = now() - interval '23 hours 30 minutes' WHERE id = $1`, [id])
  await due()
  const n = models().length
  await kit.drain()
  assert.equal(models().length, n)
  await kit.instagram(igText('1002', 'да'))
  chat = await kit.chatOf('1002')
  assert.deepEqual([chat.follow_up_at, chat.follow_ups_sent], [null, 0])
  ctx.app.chats.deps.now = () => Date.UTC(2027, 0, 4, 20) // night
})

test('a failure is retried, the managers are told once; the client waits in the list', async () => {
  await kit.telegram(tg, tgText(2002, 'привет'))
  const { id } = await kit.chatOf('2002')
  world.on('chat/completions', () => reply({ error: { message: 'quota billing' } }, 429), 2)
  await kit.agentNow(id)
  let chat = await kit.chatOf('2002')
  assert.match(chat.ai_error, /429/)
  assert.ok(chat.ai_due_at > new Date())
  await kit.agentNow(id)
  assert.equal(managers().filter(t => /не смог ответить/.test(t)).length, 1)
  assert.match(managers()[0], /crm\/chats\?chat=/)
  await kit.agentNow(id)
  chat = await kit.chatOf('2002')
  assert.deepEqual([chat.ai_error, chat.waiting_since], [null, null])
})

test('test mode answers only in deals with the tag', async () => {
  await agent({ testMode: true })
  await kit.telegram(tg, tgText(2003, 'привет'))
  const chat = await kit.chatOf('2003')
  await kit.agentNow(chat.id)
  assert.equal(models().length, 0)
  assert.equal((await kit.chatOf('2003')).ai_due_at, null)
  await ctx.pool.query(`UPDATE crm_leads SET tags = '{ии-тест}' WHERE id = $1`, [chat.lead_id])
  await kit.telegram(tg, tgText(2003, 'ещё раз'))
  await kit.agentNow(chat.id)
  assert.equal(models().length, 1)
  await agent()
})

test('a broken channel: the model is not asked; when it works again the client gets the answer', async () => {
  await agent()
  world.on('assigned_instagram_accounts', () => reply({ error: { message: 'expired', code: 190 } }, 400))
  await ctx.as('owner').post(`/api/crm/channels/${ig.id}/check`)
  await kit.instagram(igText('1050', 'Сколько стоит?'))
  const { id } = await kit.chatOf('1050')
  await kit.agentNow(id)
  assert.equal(models().length, 0)
  assert.equal((await kit.chatOf('1050')).ai_due_at, null)
  world.reset()
  await ctx.as('owner').post(`/api/crm/channels/${ig.id}/check`)
  await kit.agentNow(id)
  assert.equal((await last(id)).authorType, 'ai')
})

test('the agent\'s log shows CRM chats only to those who may see them', async () => {
  const { id } = await kit.chatOf('1050')
  const log = (who, extra = '') => ctx.as(who).get(`/api/ai/amo-agent?mode=log${extra}`)
  assert.ok((await log('owner')).json().conversations.some(c => c.id === `crm:${id}`))
  assert.ok(!(await log('teacher')).body.includes('crm:'))
  assert.equal((await log('teacher', `&id=crm:${id}`)).statusCode, 403)
  assert.equal((await ctx.as('teacher').post('/api/ai/amo-agent?mode=log', { id: `crm:${id}`, paused: true })).statusCode, 403)
  assert.equal((await kit.chatOf('1050')).mode, 'ai')
})

test('amoCRM\'s webhook leaves the channels of the CRM alone, and answers again after the switch back', async () => {
  const hook = (origin) => ctx.app.inject({
    method: 'POST', url: '/api/ai/amo-agent?mode=webhook&tenantId=school-a&key=hook-key', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    payload: new URLSearchParams({ 'message[add][0][id]': `m-${origin}-${Math.random()}`, 'message[add][0][text]': 'привет', 'message[add][0][type]': 'incoming', 'message[add][0][origin]': origin, 'message[add][0][entity_type]': 'lead', 'message[add][0][entity_id]': '55' }).toString(),
  })
  assert.equal((await hook('instagram_business')).json().accepted, 0)
  assert.equal((await hook('telegram')).json().accepted, 0)
  assert.equal(world.sent('amocrm.ru').length, 0)
  await kit.rule('chats', undefined, { ai: false })
  world.on('amocrm.ru', () => reply({ id: 55, _embedded: { tags: [], contacts: [] } }))
  assert.equal((await hook('telegram')).json().accepted, 1)
  await runFollowUps()
  await kit.instagram(igText('1040', 'привет'))
  assert.equal((await kit.chatOf('1040')).ai_due_at, null)
})
