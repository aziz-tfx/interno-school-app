// Meta, Telegram and OpenAI for the chat tests: nothing leaves the computer.
// Event examples follow Meta's and Telegram's documentation.

import { createHmac } from 'node:crypto'

export const IG = '17841400000000001' // the school's account
export const APP_SECRET = 'app-secret-for-tests'
export const BOT = '7000000001:AAtest_token_for_the_sales_bot_000'

const real = globalThis.fetch
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

/** Replaces fetch. world.calls — what was asked; world.on(part, fn) — answer differently. */
export function createWorld() {
  const w = { calls: [], rules: [], ai: [], n: 0, hook: '', profiles: {} }
  w.on = (part, fn, times = Infinity) => w.rules.unshift({ part, fn, times })
  w.reset = () => { w.calls = []; w.rules = []; w.ai = [] }
  w.sent = (part) => w.calls.filter(c => c.url.includes(part))
  w.restore = () => { globalThis.fetch = real }
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input)
    let body = init.body
    if (typeof body === 'string') body = body.startsWith('{') || body.startsWith('[') ? JSON.parse(body) : Object.fromEntries(new URLSearchParams(body))
    else if (body instanceof URLSearchParams) body = Object.fromEntries(body)
    else if (body instanceof FormData) body = Object.fromEntries([...body].map(([k, v]) => [k, v instanceof Blob ? { size: v.size, type: v.type, name: v.name } : v]))
    const call = { url, method: init.method || 'GET', body, auth: init.headers?.Authorization || null }
    w.calls.push(call)
    const rule = w.rules.find(r => url.includes(r.part) && r.times > 0)
    if (rule) { rule.times--; return rule.fn(call) }
    return standard(w, call)
  }
  return w
}

function standard(w, { url, method, body }) {
  if (url.startsWith('https://api.telegram.org/file/')) return new Response(Buffer.from('file-bytes'), { headers: { 'content-type': 'application/octet-stream' } })
  if (url.startsWith('https://api.telegram.org/')) {
    const name = url.split('/').pop()
    if (name === 'getMe') return json({ ok: true, result: { id: 7000000001, username: 'interno_sales_bot' } })
    if (name === 'getWebhookInfo') return json({ ok: true, result: { url: w.hook } })
    if (name === 'setWebhook') { w.hook = body.url; return json({ ok: true, result: true }) }
    if (name === 'deleteWebhook') { w.hook = ''; return json({ ok: true, result: true }) }
    if (name === 'getFile') return json({ ok: true, result: { file_path: `voice/${body.file_id}.oga` } })
    return json({ ok: true, result: { message_id: 9000 + ++w.n } })
  }
  if (url.startsWith('https://graph.facebook.com/')) {
    const path = new URL(url).pathname.replace('/v27.0', '')
    if (path === '/oauth/access_token') return json({ access_token: 'IG-TOKEN' })
    if (path === '/me/assigned_instagram_accounts') return json({ data: [{ id: IG, username: 'interno.school' }] })
    if (path.endsWith('/subscribed_apps')) return json({ success: true })
    if (path.endsWith('/messages')) return json({ recipient_id: body.recipient.id || 'igsid', message_id: `mid.out.${++w.n}` })
    if (path.endsWith('/replies')) return json({ id: `1800${++w.n}` })
    if (method === 'GET') return json(w.profiles[path.slice(1)] || { name: 'Мадина', username: 'madina.design', permalink: 'https://www.instagram.com/p/abc/', caption: 'Набор на курс' })
    return json({ success: true })
  }
  if (url.includes('api.openai.com/v1/chat/completions')) return json(w.ai.shift() || say('Здравствуйте!'))
  if (url.includes('api.openai.com/v1/audio')) return json({ text: 'Сколько стоит курс дизайна?' })
  if (url.startsWith('https://lookaside.')) return new Response(Buffer.from('picture'), { headers: { 'content-type': 'image/jpeg' } })
  throw new Error(`unexpected request: ${method} ${url}`)
}

export const say = (content, tools = []) => ({
  choices: [{ message: { role: 'assistant', content, ...(tools.length && { tool_calls: tools.map(([name, args], i) => ({ id: `c${i}`, type: 'function', function: { name, arguments: JSON.stringify(args) } })) }) } }],
  usage: { prompt_tokens: 100, completion_tokens: 10 },
})
export const reply = json

// ─── Events ──────────────────────────────────────────────────────────────

let n = 0
export const igEvent = (person, item, time = Date.now()) => ({
  object: 'instagram', entry: [{ id: IG, time, messaging: [{ sender: { id: person }, recipient: { id: IG }, timestamp: time, ...item }] }],
})
export const igText = (person, text, extra = {}, time) => igEvent(person, { message: { mid: extra.mid || `mid.in.${++n}`, text, ...extra } }, time)
/** Sent from the Instagram app — or ours, told back. */
export const igEcho = (person, text, mid = `mid.app.${++n}`) => ({
  object: 'instagram', entry: [{ id: IG, time: Date.now(), messaging: [{ sender: { id: IG }, recipient: { id: person }, timestamp: Date.now(), message: { mid, text, is_echo: true } }] }],
})
export const igComment = (person, username, text, id = `1790${++n}`, parent) => ({
  object: 'instagram', entry: [{ id: IG, time: Math.floor(Date.now() / 1000), changes: [{ field: 'comments', value: {
    from: { id: person, username }, comment_id: id, ...(parent && { parent_id: parent }), text, media: { id: '18000000000000001', media_product_type: 'FEED' } } }] }],
})
export const tgText = (person, text, extra = {}) => ({
  update_id: ++n, message: { message_id: extra.message_id || ++n, date: Math.floor(Date.now() / 1000), from: { id: person, is_bot: false, first_name: 'Ли' }, chat: { id: person, type: 'private', first_name: 'Ли', username: `tg${person}` }, ...(text && { text }), ...extra },
})

// ─── The school ──────────────────────────────────────────────────────────

export const ORIGIN = 'https://app.example.uz'
export const ENV = { PUBLIC_URL: 'https://api.example.uz', CORS_ORIGINS: ORIGIN }

export function chatKit(ctx) {
  const post = (url, payload, headers = {}) => ctx.app.inject({ method: 'POST', url, headers: { 'content-type': 'application/json', ...headers }, payload: JSON.stringify(payload) })
  const kit = {
    /** Settings of a rule, as they are saved by the site. */
    rule: (key, enabled, params) => ctx.as('owner').patch(`/api/crm/settings/rules/${key}`, { enabled, params }),
    connectInstagram: async () => {
      await ctx.as('owner').put('/api/crm/channels/instagram/app', { appId: '123456789', configId: '987654321', secret: APP_SECRET })
      const { url } = (await ctx.as('owner').post('/api/crm/channels/instagram/login', { origin: ORIGIN })).json()
      const state = new URL(url).searchParams.get('state')
      const back = await ctx.app.inject({ method: 'GET', url: `/api/channels/instagram/callback?code=abc&state=${encodeURIComponent(state)}` })
      const { channels } = (await ctx.as('owner').get('/api/crm/channels')).json()
      return { back, url, channel: channels.find(c => c.type === 'instagram') }
    },
    connectTelegram: async () => (await ctx.as('owner').post('/api/crm/channels/telegram', { token: BOT })).json().channel,
    canSend: (id, canSend = true) => ctx.as('owner').patch(`/api/crm/channels/${id}`, { canSend }),
    /** An event comes from Meta, signed, and is worked through. */
    instagram: async (payload, { secret = APP_SECRET, lanes } = {}) => {
      const raw = JSON.stringify(payload)
      const res = await ctx.app.inject({
        method: 'POST', url: '/api/channels/instagram/school-a', payload: raw,
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}` },
      })
      await ctx.app.chats.drain(lanes)
      return res
    },
    telegram: async (channel, update, { secret, lanes } = {}) => {
      const { telegramSecret } = await import('../src/crm/channelSetup.js')
      const res = await post(`/api/channels/telegram/${channel.id}`, update, { 'x-telegram-bot-api-secret-token': secret ?? telegramSecret(ctx.config, channel.id) })
      await ctx.app.chats.drain(lanes)
      return res
    },
    drain: (lanes) => ctx.app.chats.drain(lanes),
    chats: async (q = '', who = 'owner') => (await ctx.as(who).get(`/api/crm/chats${q}`)).json().items,
    chatOf: async (externalId) => (await ctx.pool.query('SELECT * FROM crm_conversations WHERE external_id = $1', [String(externalId)])).rows[0],
    messages: async (id, who = 'owner') => (await ctx.as(who).get(`/api/crm/chats/${id}/messages`)).json().items,
    send: (id, text, extra = {}, who = 'sales') => ctx.as(who).post(`/api/crm/chats/${id}/messages`, { text, key: `key-${++n}-00000000`, ...extra }),
    /** The agent's pause after the client's message is over. */
    agentNow: async (id) => { await ctx.pool.query('UPDATE crm_conversations SET ai_due_at = now() WHERE id = $1 AND ai_due_at IS NOT NULL', [id]); await ctx.app.chats.drain() },
    one: async (sql, params) => (await ctx.pool.query(sql, params)).rows[0],
  }
  return kit
}
