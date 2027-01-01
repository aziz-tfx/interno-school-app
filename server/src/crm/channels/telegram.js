// Telegram bot as a CRM channel (docs/ТЗ_CRM.md, section 10.4). Not the bot
// that serves students (routes/telegram.js): connecting one refuses the other.
//
// A bot has one webhook address, so connecting it here takes it from amoCRM.
// Telegram tells neither that a message was read nor that it was deleted.

import { ChannelError, download, fileKind, request, splitBy } from './common.js'

const API = 'https://api.telegram.org'
const MAX_TEXT = 4096
const MAX_CAPTION = 1024
export const UPDATES = ['message', 'edited_message']

/** Call the Bot API; a refusal is a ChannelError in the words of the CRM. */
export async function call(token, method, params = {}) {
  const form = params instanceof FormData
  const r = await request(`${API}/bot${token}/${method}`, {
    method: 'POST', body: form ? params : JSON.stringify(params), ...(form ? { timeoutMs: 90_000 } : { headers: { 'Content-Type': 'application/json' } }),
  })
  const body = await r.json().catch(() => null)
  if (body?.ok) return body.result
  const why = body?.description || `ответ ${r.status}`
  if (r.status === 429) throw new ChannelError('retry', 'rate', why, { retryAfter: body?.parameters?.retry_after })
  if (r.status >= 500 || !body) throw new ChannelError('unclear', 'network', why)
  if (r.status === 401 || r.status === 404) throw new ChannelError('auth', 'token', why)
  if (r.status === 403) throw new ChannelError('rejected', 'blocked', why)
  if (/chat not found|PEER_ID_INVALID/i.test(why)) throw new ChannelError('rejected', 'not_found', why)
  if (/too (big|large|long)/i.test(why)) throw new ChannelError('rejected', 'file_big', why)
  throw new ChannelError('rejected', 'refused', why)
}

const KINDS = [
  ['voice', 'audio', 'voice.ogg'], ['audio', 'audio', 'audio.mp3'], ['video', 'video', 'video.mp4'], ['video_note', 'video', 'video.mp4'],
  ['animation', 'video', 'animation.mp4'], ['document', 'file', 'file'], ['sticker', 'image', 'sticker.webp'],
]
const MIMES = { voice: 'audio/ogg', audio: 'audio/mpeg', video: 'video/mp4', video_note: 'video/mp4', animation: 'video/mp4', sticker: 'image/webp' }

function attachmentsOf(m) {
  if (m.photo?.length) {
    const p = m.photo.at(-1) // the largest
    return [{ type: 'image', ref: p.file_id, name: 'photo.jpg', mime: 'image/jpeg', size: p.file_size }]
  }
  for (const [key, type, name] of KINDS) {
    const f = m[key]
    if (!f) continue
    // animated stickers are not pictures
    if (key === 'sticker' && (f.is_animated || f.is_video)) return f.thumbnail ? [{ type: 'image', ref: f.thumbnail.file_id, name, mime: 'image/webp' }] : []
    const mime = f.mime_type || MIMES[key] || null
    return [{ type: key === 'document' ? fileKind(mime) : type, ref: f.file_id, name: f.file_name || name, mime, size: f.file_size, ...(key === 'voice' && { voice: true }) }]
  }
  return []
}

export function parse(update) {
  const m = update?.message || update?.edited_message
  // groups and channels are not clients
  if (!m?.chat?.id || m.chat.type !== 'private' || m.from?.is_bot) return []
  const personId = String(m.chat.id)
  const externalId = `${personId}:${m.message_id}`
  const text = String(m.text ?? m.caption ?? '').trim()
  if (update.edited_message) return [{ type: 'edited', personId, externalId, text }]

  const meta = {}
  const start = /^\/start(?:\s+(.*))?$/i.exec(text)
  if (start) meta.start = start[1] || true
  let body = text
  if (!body && m.sticker?.emoji) body = m.sticker.emoji
  if (m.location) body = `https://maps.google.com/?q=${m.location.latitude},${m.location.longitude}`
  if (m.contact) body = [m.contact.first_name, m.contact.last_name, m.contact.phone_number && `+${String(m.contact.phone_number).replace(/\D/g, '')}`].filter(Boolean).join(' ')
  return [{
    type: 'message', personId, externalId, kind: 'direct', echo: false, at: new Date(m.date * 1000),
    text: body, attachments: attachmentsOf(m), meta,
    replyTo: m.reply_to_message ? `${personId}:${m.reply_to_message.message_id}` : null,
    name: [m.chat.first_name, m.chat.last_name].filter(Boolean).join(' '), username: m.chat.username || null,
    // «Поделиться контактом» with their own number
    ...(m.contact?.user_id && m.contact.user_id === m.from?.id && { phone: m.contact.phone_number }),
  }]
}

export const splitText = (text) => splitBy(text, t => t.length <= MAX_TEXT)

export async function send(channel, { personId, text, file, replyTo }) {
  const token = channel.creds.token
  const reply = replyTo ? { reply_parameters: { message_id: Number(String(replyTo).split(':')[1]), allow_sending_without_reply: true } } : {}
  let result
  if (file) {
    const kind = fileKind(file.mime)
    const [method, field] = /ogg|opus/.test(file.mime || '') ? ['sendVoice', 'voice'] : { image: ['sendPhoto', 'photo'], video: ['sendVideo', 'video'], audio: ['sendAudio', 'audio'] }[kind] || ['sendDocument', 'document']
    const form = new FormData()
    form.append('chat_id', personId)
    form.append(field, new Blob([file.buf], { type: file.mime || 'application/octet-stream' }), file.name || 'file')
    if (text) form.append('caption', text.slice(0, MAX_CAPTION))
    result = await call(token, method, form)
  } else {
    result = await call(token, 'sendMessage', { chat_id: personId, text, ...reply })
  }
  return { externalId: `${personId}:${result.message_id}` }
}

export async function fetchFile(channel, attachment) {
  const token = channel.creds.token
  const file = await call(token, 'getFile', { file_id: attachment.ref }) // Telegram gives a bot files up to 20 MB
  const { buf, mime } = await download(`${API}/file/bot${token}/${file.file_path}`)
  return { buf, mime: attachment.mime || mime, name: attachment.name || file.file_path.split('/').pop() }
}

/** The bot's name comes with every message. */
export const profile = async () => ({})

/** Who the key belongs to: { externalId, name }. */
export async function identify(token) {
  const me = await call(token, 'getMe')
  return { externalId: String(me.id), name: `@${me.username}` }
}

export const webhookInfo = (token) => call(token, 'getWebhookInfo')
export const connect = (token, { url, secret }) => call(token, 'setWebhook', { url, secret_token: secret, allowed_updates: UPDATES })

/** Is the bot alive, and do its messages still come here? `url` — our address. */
export async function check(channel, { url }) {
  const me = await identify(channel.creds.token)
  const hook = await webhookInfo(channel.creds.token)
  if (hook.url !== url) {
    throw new ChannelError('auth', hook.url ? 'taken' : 'detached', hook.url ? 'сообщения бота получает другая программа' : 'адрес для сообщений не установлен')
  }
  return { name: me.name }
}

/** Only our own address is taken away: another program may have the bot by now. */
export async function disconnect(channel, { url }) {
  if ((await webhookInfo(channel.creds.token)).url === url) await call(channel.creds.token, 'deleteWebhook')
}
