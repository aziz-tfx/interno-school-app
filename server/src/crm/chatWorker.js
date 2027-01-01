// What the chats do in the background. Each lane takes one thing at a time,
// claimed in the database, and talks to the network outside a transaction:
//
//   events     what the channels sent → messages (crm/chats.js)
//   files      attachments: their addresses at Meta and Telegram don't last
//   send       answers; one that may have gone through is never repeated by itself
//   ai         the agent's answers and reminders (crm/chatAgent.js)
//   channels   every half an hour: do the keys work, do the events come
//
// kick('events') wakes a lane at once; the timers are for what waits its time.

import { tx as withTx } from '../db.js'
import { ADAPTERS, applyEvent, dropFiles, getChannel, markFailed, markSent, NotYet, sendState } from './chats.js'
import { publicFileUrl, readStored, saveFile } from './chatFiles.js'
import { ChannelError } from './channels/common.js'
import { checkChannel } from './channelSetup.js'
import { answerNext, followUpNext } from './chatAgent.js'
import { loadRules } from './rules.js'

const EVENT_TRIES = 12      // with the pauses below: about ten hours
const KEEP_EVENT_DAYS = 14
const FILE_TRIES = 6
const SEND_TRIES = 8
const CHECK_EVERY_MS = 30 * 60_000
const pause = (attempts, baseSec = 2) => Math.min(3600, baseSec * 2 ** Math.min(attempts, 11))

export function createChatWorker({ pool, config, log, telegram }) {
  const tx = (fn) => withTx(pool, fn)
  const deps = { config, log, pool, tx: (p, fn) => withTx(p, fn), telegram }

  // ─── What came in ──────────────────────────────────────────────────────

  async function nextEvent() {
    // the row is leased, not locked: names are asked from the channel meanwhile
    const { rows: [e] } = await pool.query(
      `UPDATE crm_channel_events SET attempts = attempts + 1, next_at = now() + interval '2 minutes'
        WHERE id = (SELECT id FROM crm_channel_events WHERE next_at <= now() ORDER BY id LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)
    if (!e) return false
    try {
      await handleEvent(e)
      await pool.query('DELETE FROM crm_channel_events WHERE id = $1', [e.id])
    } catch (err) {
      const last = e.attempts >= EVENT_TRIES
      if (err instanceof NotYet && last) await pool.query('DELETE FROM crm_channel_events WHERE id = $1', [e.id])
      else {
        if (!(err instanceof NotYet)) log?.error({ err, eventId: e.id, tenantId: e.tenant_id }, 'chats: event failed')
        await pool.query(`UPDATE crm_channel_events SET error = $2, next_at = CASE WHEN $3 THEN 'infinity' ELSE now() + make_interval(secs => $4) END WHERE id = $1`,
          [e.id, String(err.message).slice(0, 500), last, pause(e.attempts)])
      }
    }
    return true
  }

  /** Meta puts several events into one request: one that fails waits alone, the others don't wait for it. */
  async function handleEvent(e) {
    const all = ADAPTERS[e.type].parse(e.payload)
    for (const [i, ev] of all.entries()) {
      if (e.item !== null && e.item !== i) continue
      try { await handleItem(e, ev) } catch (err) {
        if (e.item !== null || all.length === 1) throw err
        if (!(err instanceof NotYet)) log?.error({ err, eventId: e.id, tenantId: e.tenant_id }, 'chats: event failed')
        await pool.query(
          `INSERT INTO crm_channel_events (tenant_id, channel_id, type, payload, item, attempts, next_at, error, received_at)
           SELECT tenant_id, channel_id, type, payload, $2, 1, now() + make_interval(secs => $3), $4, received_at FROM crm_channel_events WHERE id = $1`, [e.id, i, pause(1), String(err.message).slice(0, 500)])
      }
    }
    kick('files')
    kick('ai')
  }

  async function handleItem(e, ev) {
    const { rows: [c] } = await pool.query(
      `SELECT id FROM crm_channels WHERE tenant_id = $1 AND type = $2 AND status <> 'off' AND (id = $3 OR ($3::uuid IS NULL AND external_id = $4))`,
      [e.tenant_id, e.type, e.channel_id, ev.accountId || null])
    if (!c) return // disconnected, or an account nobody connected here
    await applyEvent(pool, await getChannel(pool, config, c.id), ev, deps)
  }

  // ─── Attachments ───────────────────────────────────────────────────────

  async function nextFiles() {
    const { rows: [m] } = await pool.query(
      `UPDATE crm_messages SET attempts = attempts + 1, files_due_at = now() + interval '5 minutes'
        WHERE id = (SELECT id FROM crm_messages WHERE files_due_at <= now() ORDER BY files_due_at LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)
    if (!m) return false
    const channel = await getChannel(pool, config, m.channel_id)
    const { rows: [conv] } = await pool.query('SELECT contact_id FROM crm_conversations WHERE id = $1', [m.conversation_id])
    const list = m.attachments
    const saved = []
    let again = false
    for (const [i, a] of list.entries()) {
      if (a.state !== 'pending') continue
      try {
        const { buf, mime, name } = await ADAPTERS[channel.type].fetchFile(channel, a)
        const f = await saveFile(pool, config, { tenantId: m.tenant_id, contactId: conv.contact_id, messageId: m.id, name, mime, buf })
        saved.push(f.id)
        list[i] = { type: a.type, name: f.name, mime, size: buf.length, fileId: f.id, state: 'saved', ...(a.voice && { voice: true }) }
      } catch (err) {
        const final = !(err instanceof ChannelError) || err.kind === 'rejected' || m.attempts >= FILE_TRIES
        if (!(err instanceof ChannelError)) log?.error({ err, messageId: m.id }, 'chats: file failed')
        if (final) list[i] = { type: a.type, name: a.name, mime: a.mime, state: 'failed' }
        else again = true
      }
    }
    const gone = await tx(async (db) => {
      const { rows: [now] } = await db.query('SELECT deleted_at FROM crm_messages WHERE id = $1 FOR UPDATE', [m.id])
      if (!now || now.deleted_at) { // unsent while it was being fetched
        await db.query('DELETE FROM crm_files WHERE id = ANY($1::uuid[])', [saved])
        return saved
      }
      await db.query('UPDATE crm_messages SET attachments = $2, files_due_at = CASE WHEN $3 THEN now() + make_interval(secs => $4) END WHERE id = $1',
        [m.id, JSON.stringify(list), again, pause(m.attempts, 5)])
      return []
    })
    await dropFiles(config, m.tenant_id, gone)
    kick('ai')
    return true
  }

  // ─── Answers ───────────────────────────────────────────────────────────

  async function nextSend() {
    // somebody restarted the server in the middle of a request: it may have gone through
    const { rows: [stale] } = await pool.query(`SELECT * FROM crm_messages WHERE status = 'sending' AND next_at <= now() LIMIT 1`)
    if (stale) { await tx(db => markFailed(db, stale, new ChannelError('unclear', 'network', 'сервер перезапустился во время отправки'))); return true }

    const { rows: [m] } = await pool.query(
      `UPDATE crm_messages SET status = 'sending', attempts = attempts + 1, next_at = now() + interval '5 minutes'
        WHERE id = (SELECT m.id FROM crm_messages m WHERE m.status = 'queued' AND m.next_at <= now()
                       -- in the order they were written
                       AND NOT EXISTS (SELECT 1 FROM crm_messages e WHERE e.conversation_id = m.conversation_id AND e.status IN ('queued', 'sending') AND e.seq < m.seq)
                     ORDER BY m.next_at, m.seq LIMIT 1 FOR UPDATE SKIP LOCKED) RETURNING *`)
    if (!m) return false
    const channel = await getChannel(pool, config, m.channel_id)
    let result
    try {
      result = await deliver(channel, m)
    } catch (err) {
      const e = err instanceof ChannelError ? err : new ChannelError('unclear', 'network', err.message)
      if (e !== err) log?.error({ err, messageId: m.id }, 'chats: sending failed')
      if (e.kind === 'retry' && m.attempts < SEND_TRIES) {
        await pool.query(`UPDATE crm_messages SET status = 'queued', error_detail = $2, next_at = now() + make_interval(secs => $3) WHERE id = $1 AND status = 'sending'`,
          [m.id, e.detail, Number(e.retryAfter) || pause(m.attempts)])
        // a person took the chat meanwhile: the agent's answer doesn't wait for its next try
        await pool.query(
          `DELETE FROM crm_messages m USING crm_conversations v WHERE m.id = $1 AND m.status = 'queued' AND m.author_type = 'ai' AND v.id = m.conversation_id
              AND ((v.mode <> 'ai' AND v.handoff_reason IS NULL) OR EXISTS (SELECT 1 FROM crm_messages p WHERE p.conversation_id = v.id AND p.direction = 'out' AND p.author_type IN ('employee', 'app') AND p.seq > m.seq))`, [m.id])
      } else {
        await tx(db => markFailed(db, m, e))
        if (e.kind === 'auth') await channelBroken(channel, e)
      }
      return true
    }
    const sent = () => tx(db => markSent(db, m, result))
    await sent().catch(sent) // the echo may be saving the same message right now
    return true
  }

  async function deliver(channel, m) {
    const { rows: [conv] } = await pool.query('SELECT * FROM crm_conversations WHERE id = $1', [m.conversation_id])
    const { rows: [parent] } = m.reply_to ? await pool.query('SELECT external_id, kind FROM crm_messages WHERE id = $1', [m.reply_to]) : { rows: [] }
    const onComment = m.kind === 'comment' || !!m.private_reply_to
    // things change while a message waits: the switch, the 24 hours
    const state = sendState(channel, onComment ? { ...conv, last_inbound_at: new Date() } : conv, await loadRules(pool, m.tenant_id), { person: m.author_type === 'employee' })
    if (!state.ok) throw new ChannelError('rejected', state.code)
    let file = null
    const a = m.attachments[0]
    if (a?.fileId) {
      file = { name: a.name, mime: a.mime }
      if (channel.type === 'instagram') file.url = publicFileUrl(config, m.tenant_id, a.fileId)
      else file.buf = await readStored(config, m.tenant_id, a.fileId).catch(() => { throw new ChannelError('rejected', 'file', 'файл не найден на диске') })
    }
    return ADAPTERS[channel.type].send(channel, {
      personId: conv.external_id, text: m.body, file, late: state.late, isPrivate: !!m.private_reply_to,
      ...(onComment ? { commentId: parent?.external_id } : { replyTo: parent?.external_id }),
    })
  }

  // ─── Are the channels alive ────────────────────────────────────────────

  const channelBroken = (channel, err) => checkChannel(deps, channel, { failure: err }).catch(e => log?.error({ err: e }, 'chats: channel state'))

  async function nextCheck() {
    const { rows: [c] } = await pool.query(
      `SELECT id FROM crm_channels WHERE status <> 'off' AND coalesce(checked_at, 'epoch') < now() - make_interval(secs => $1) ORDER BY checked_at NULLS FIRST LIMIT 1`, [CHECK_EVERY_MS / 1000])
    if (!c) return false
    await checkChannel(deps, await getChannel(pool, config, c.id))
    return true
  }

  // ─── Lanes ─────────────────────────────────────────────────────────────

  const LANES = {
    events: nextEvent, files: nextFiles, send: nextSend, channels: nextCheck,
    ai: async () => (await answerNext(deps, () => kick('send'))) || followUpNext(deps, () => kick('send')),
  }
  const AT_ONCE = { files: 2, send: 3, ai: 4 } // events go one by one, in the order they came
  const running = {}
  const wanted = {}
  let stopped = false

  /** Run a lane until nothing is due. A second call while it runs makes it look once more. */
  function kick(lane) {
    wanted[lane] = true
    running[lane] ||= (async () => {
      try {
        while (wanted[lane] && !stopped) {
          wanted[lane] = false
          await Promise.all(Array.from({ length: AT_ONCE[lane] || 1 }, async () => { while (!stopped && await LANES[lane]()) { /* next */ } }))
        }
      } catch (err) {
        if (!stopped) log?.error({ err, lane }, 'chats: lane failed')
      } finally { running[lane] = null }
    })()
    return running[lane]
  }

  /** Everything due now, to the end: for tests. */
  async function drain(lanes = ['events', 'files', 'send', 'ai']) {
    for (let i = 0; i < 2; i++) for (const lane of lanes) await kick(lane)
  }

  const timers = []
  function start() {
    const every = (lane, ms) => timers.push(setInterval(() => kick(lane), ms))
    every('events', 2000); every('send', 1000); every('files', 3000); every('ai', 2000); every('channels', 60_000)
    timers.push(setInterval(() => pool.query(`DELETE FROM crm_channel_events WHERE received_at < now() - make_interval(days => ${KEEP_EVENT_DAYS})`)
      .catch(err => log?.error({ err }, 'chats: pruning failed')), 6 * 3600_000))
    for (const t of timers) t.unref()
  }
  async function stop() {
    stopped = true
    for (const t of timers) clearInterval(t)
    await Promise.all(Object.values(running).filter(Boolean))
  }

  return { kick, drain, start, stop, deps }
}
