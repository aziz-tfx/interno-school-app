// Instagram as a CRM channel, through Meta's Unified Login. How and why:
// docs/crm-instagram.md (checked against Meta's documentation on 1 January 2027).
// Nothing here has met a live account yet; what the documentation doesn't
// show is marked «to check». Addresses, permissions and limits are in one
// place — when Meta changes them, only this file changes.

import { createHmac } from 'node:crypto'
import { ChannelError, download, fileKind, request, splitBy } from './common.js'

const GRAPH = 'https://graph.facebook.com/v27.0'
const LOGIN = 'https://www.facebook.com/dialog/oauth'
const FIELDS = ['messages', 'messaging_seen', 'message_reactions', 'messaging_postbacks', 'messaging_referral', 'comments', 'live_comments', 'mentions']
const MAX_BYTES = 1000 // of UTF-8: about 500 Russian letters

const HOUR = 3600_000
export const WINDOW_MS = 24 * HOUR       // free answers after the client's message
export const HUMAN_MS = 7 * 24 * HOUR    // a person, with Meta's Human Agent
export const COMMENT_MS = 7 * 24 * HOUR  // one private answer to a comment

// ─── Graph API ───────────────────────────────────────────────────────────

/** Meta's error → what it means for the message. */
export function explain(status, e = {}) {
  const { code, error_subcode: sub, message = `ответ ${status}` } = e
  const detail = `${message}${code ? ` (${code}${sub ? `/${sub}` : ''})` : ''}`
  const no = (word) => new ChannelError('rejected', word, detail)
  if (code === 190) return new ChannelError('auth', 'token', detail)
  if (code === 4 || code === 613 || status === 429) return new ChannelError('retry', 'rate', detail, { retryAfter: 60 })
  if ([2534022, 2018278, 2018065].includes(sub)) return no('window')
  if (code === 551 || [1545041, 2018108].includes(sub)) return no('blocked')
  if (sub === 2534014) return no('not_found')
  if (sub === 2534025) return no('comment_used')
  if (sub === 2534041) return no('closed_dm')
  if ([2018300, 2534037].includes(sub)) return no('taken')
  if ([2018008, 2018109].includes(sub)) return no('file')
  if (code === 10 || code === 200 || (code === 100 && sub === 33)) return no('permission')
  if (status >= 500 || code === 1 || code === 2) return new ChannelError('unclear', 'network', detail)
  return no('refused')
}

async function graph(path, { token, method = 'GET', query = {}, json = null, form = null, timeoutMs } = {}) {
  const q = new URLSearchParams(query).toString()
  const r = await request(`${GRAPH}${path}${q ? `?${q}` : ''}`, {
    method, timeoutMs,
    headers: { ...(token && { Authorization: `Bearer ${token}` }), ...(json && { 'Content-Type': 'application/json' }) },
    ...(json && { body: JSON.stringify(json) }), ...(form && { body: new URLSearchParams(form) }),
  })
  const body = await r.json().catch(() => null)
  if (r.ok && body && !body.error) return body
  throw explain(r.status, body?.error)
}

// ─── Connecting ──────────────────────────────────────────────────────────

export const loginUrl = (app, { redirectUri, state }) =>
  `${LOGIN}?${new URLSearchParams({ client_id: app.appId, config_id: app.configId, redirect_uri: redirectUri, response_type: 'code', state })}`

/** The code from the login window → { token, expiresAt }. */
export async function exchangeCode(app, { code, redirectUri }) {
  const r = await graph('/oauth/access_token', { query: { client_id: app.appId, client_secret: app.secret, code, redirect_uri: redirectUri } })
  if (!r.access_token) throw new ChannelError('auth', 'token', 'Meta не вернула ключ')
  return { token: r.access_token, expiresAt: Number(r.expires_in) > 0 ? new Date(Date.now() + r.expires_in * 1000) : null }
}

/** Accounts the key was given for: [{ id, username }]. */
export async function accounts(token) {
  const r = await graph('/me/assigned_instagram_accounts', { token, query: { fields: 'id,username' } })
  return (r.data || []).map(a => ({ id: String(a.id), username: a.username || '' }))
}

export const subscribe = (token, accountId) =>
  graph(`/${accountId}/subscribed_apps`, { token, method: 'POST', form: { subscribed_fields: FIELDS.join(',') } })

/** A key with a term → a new one for 60 days. */
export async function renew(app, token) {
  const { client_business_id: business } = await graph('/me', { token, query: { fields: 'client_business_id' } })
  const r = await graph(`/${business}/system_user_access_tokens`, {
    method: 'POST', token, form: { set_token_expires_in_60_days: 'true', appsecret_proof: createHmac('sha256', app.secret).update(token).digest('hex') },
  })
  if (!r.access_token) throw new ChannelError('auth', 'token', 'Meta не продлила ключ')
  return { token: r.access_token, expiresAt: new Date(Date.now() + 60 * 24 * HOUR) }
}

/**
 * Does the key still open the account? Subscribes again too: after an hour of
 * failures Meta stops sending events without a word.
 */
export async function check(channel) {
  const mine = (await accounts(channel.creds.token)).find(a => a.id === channel.external_id)
  if (!mine) throw new ChannelError('auth', 'token', 'ключ больше не открывает этот аккаунт')
  await subscribe(channel.creds.token, channel.external_id)
  return { name: `@${mine.username}` }
}

export const disconnect = (channel) => graph(`/${channel.external_id}/subscribed_apps`, { token: channel.creds.token, method: 'DELETE' }) // to check

// ─── Receiving ───────────────────────────────────────────────────────────

const TYPES = { image: 'image', video: 'video', audio: 'audio', file: 'file', ephemeral: 'gone', story_mention: 'story', story: 'story', ig_story: 'story' }
// posts and reels somebody shares are links to Instagram, the file behind them may be anything
const attachmentOf = (a) => ({ type: TYPES[a.type] || 'post', ...(a.payload?.url && { url: a.payload.url }) })

/** One item of entry[].messaging → events. */
function messaging(accountId, item) {
  const echo = item.message?.is_echo === true || String(item.sender?.id) === accountId
  const personId = String((echo ? item.recipient : item.sender)?.id || '')
  if (!personId || personId === accountId) return []
  const at = new Date(Number(item.timestamp) || Date.now())
  const base = { accountId, personId }
  if (item.message) {
    const m = item.message
    if (m.is_deleted) return [{ type: 'deleted', ...base, externalId: m.mid }]
    const meta = {}
    if (m.is_unsupported) meta.unsupported = true
    if (m.reply_to?.story) meta.story = true
    const ad = m.referral
    if (ad?.ad_id) meta.ad = { id: ad.ad_id, title: ad.ads_context_data?.ad_title || null, ref: ad.ref || null }
    else if (ad?.ref) meta.ref = ad.ref
    if (m.attachments?.some(a => a.type === 'story_mention')) meta.mention = true
    return [{
      type: 'message', ...base, externalId: m.mid, at, kind: 'direct', echo, text: String(m.text || '').trim(), meta, replyTo: m.reply_to?.mid || null,
      attachments: [...(m.reply_to?.story ? [{ type: 'story', url: m.reply_to.story.url }] : []), ...(m.attachments || []).map(attachmentOf)],
    }]
  }
  if (item.message_edit) return [{ type: 'edited', ...base, externalId: item.message_edit.mid, text: String(item.message_edit.text || '').trim() }]
  if (item.reaction) return echo ? [] : [{ type: 'reaction', ...base, externalId: item.reaction.mid, emoji: item.reaction.action === 'react' ? item.reaction.emoji || '❤' : null }]
  if (item.read) return [{ type: 'read', ...base, externalId: item.read.mid, at }]
  if (item.postback && !echo) {
    return [{ type: 'message', ...base, externalId: item.postback.mid, at, kind: 'direct', echo: false, text: item.postback.title || '', attachments: [], meta: { button: true }, replyTo: null }]
  }
  return []
}

/** A comment under a post. Our own are the answers written in Instagram. */
function comment(accountId, v, time) {
  const externalId = String(v.comment_id || v.id || '') // the other kind of login calls it id
  if (!externalId || !v.from?.id) return [] // mentions bring no author: nothing to answer to
  const echo = String(v.from.id) === accountId
  return [{
    type: 'message', accountId, personId: echo ? null : String(v.from.id), username: echo ? null : v.from.username || null, externalId,
    at: new Date((Number(time) || Date.now() / 1000) * 1000), kind: 'comment', echo, text: String(v.text || '').trim(), attachments: [],
    replyTo: v.parent_id || null,
    meta: { media: v.media?.id ? { id: v.media.id, type: v.media.media_product_type || null } : null, ...(v.media?.ad_id && { ad: { id: v.media.ad_id, title: v.media.ad_title || null } }) },
  }]
}

export function parse(payload) {
  if (payload?.object !== 'instagram') return []
  return (payload.entry || []).flatMap((entry) => {
    const accountId = String(entry.id)
    return [
      ...(entry.messaging || []).flatMap(item => messaging(accountId, item)),
      ...(entry.changes || []).filter(c => c.field === 'comments' || c.field === 'live_comments')
        .flatMap(c => comment(accountId, c.value || {}, entry.time).map(e => (c.field === 'live_comments' ? { ...e, meta: { ...e.meta, live: true } } : e))),
    ]
  })
}

export async function profile(channel, personId) {
  const r = await graph(`/${personId}`, { token: channel.creds.token, query: { fields: 'name,username' }, timeoutMs: 3000 })
  return { name: r.name || '', username: r.username || null }
}

/** The post a comment stands under: { link, caption }. */
export async function media(channel, id) {
  const r = await graph(`/${id}`, { token: channel.creds.token, query: { fields: 'permalink,caption' }, timeoutMs: 3000 })
  return { link: r.permalink || null, caption: r.caption ? String(r.caption).slice(0, 200) : null }
}

export async function fetchFile(channel, attachment) {
  const { buf, mime } = await download(attachment.url)
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'video/mp4': 'mp4', 'audio/mp4': 'm4a', 'application/pdf': 'pdf' }[mime] || mime?.split('/')[1] || 'bin'
  return { buf, mime, name: `${attachment.type}.${ext}` }
}

// ─── Sending ─────────────────────────────────────────────────────────────

export const fitsText = (text) => Buffer.byteLength(text, 'utf8') <= MAX_BYTES
export const splitText = (text) => splitBy(text, fitsText)

/** What Instagram takes: pictures up to 8 MB; sound, video and PDF up to 25 MB. */
export function fileProblem({ mime, size }) {
  const kind = fileKind(mime)
  if (kind === 'image') return !/png|jpe?g/.test(mime) ? 'file_type' : size > 8 * 1024 * 1024 ? 'file_big' : null
  if (kind === 'file' && mime !== 'application/pdf') return 'file_type'
  return size > 25 * 1024 * 1024 ? 'file_big' : null
}

/**
 * commentId + private: the one private answer; commentId alone: a public one.
 * late: after 24 hours, with Meta's Human Agent — people only.
 */
export async function send(channel, { personId, text, file, commentId, isPrivate, late }) {
  const token = channel.creds.token
  if (commentId && !isPrivate) {
    const r = await graph(`/${commentId}/replies`, { token, method: 'POST', form: { message: text } })
    return { externalId: String(r.id) }
  }
  const message = file ? { attachment: { type: fileKind(file.mime), payload: { url: file.url } } } : { text }
  const r = await graph(`/${channel.external_id}/messages`, {
    token, method: 'POST',
    json: { recipient: commentId ? { comment_id: commentId } : { id: personId }, message, ...(late && { messaging_type: 'MESSAGE_TAG', tag: 'HUMAN_AGENT' }) },
  })
  return { externalId: r.message_id, personId: r.recipient_id ? String(r.recipient_id) : null }
}

/** hide | unhide | delete a client's comment. */
export const moderate = (channel, commentId, action) => (action === 'delete'
  ? graph(`/${commentId}`, { token: channel.creds.token, method: 'DELETE' })
  : graph(`/${commentId}`, { token: channel.creds.token, method: 'POST', form: { hide: String(action === 'hide') } })) // to check
