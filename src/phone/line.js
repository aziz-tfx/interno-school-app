// The line: JsSIP over wss to the school's Asterisk (pbx/). One tab of the
// browser holds it (Web Locks) — only it rings and carries the sound; the other
// tabs show the same through a BroadcastChannel and pass the buttons on. When
// that tab is closed, the next one takes the line.
//
// The password lives for one shift and a new one stops the old: the phone works
// on the device where it was opened last.

import { crm, formatPhone } from '../backend/crm'
import { tr } from '../i18n'
import { getPhone, setPhone, forget, loadPhone } from './store'
import { ringing, waiting, silence, allowSound as unlock } from './tones'

const RETRY = [3, 5, 10, 30] // seconds
const ICE_WAIT_MS = 1200 // for a relay address; without one the call still goes straight
const SHARED = ['status', 'error', 'call', 'after']

let run_ = null // what goes on while the phone is on: { user, channel, leader, heard, queue, abort }
let wish = false // connect anew as soon as the conversation is over
let ahead = 0 // the telephony's clock minus ours
let ua = null, JsSIP = null, session = null, ice = [], until = 0
let timer = null, retries = 0, attempt = 0
const sound = typeof Audio === 'undefined' ? null : new Audio()

// ─── One tab holds the line ──────────────────────────────────────────────

const share = (patch) => {
  setPhone(patch)
  if (run_?.leader) run_.channel?.postMessage({ state: Object.fromEntries(SHARED.map(k => [k, getPhone()[k]])) })
}

export function start(user, { takeOver = false } = {}) {
  if (run_) {
    if (takeOver) run('reconnect')
    return
  }
  const mine = { user, leader: false, heard: false, queue: [], abort: new AbortController(), channel: typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(`interno-phone-${user}`) }
  run_ = mine
  if (mine.channel) {
    mine.channel.onmessage = ({ data }) => {
      if (data.hello && mine.leader) share({})
      if (data.state && !mine.leader) { setPhone(data.state); mine.heard = true; flush() }
      if (data.problem) tellProblem(data.problem)
      if (data.run && mine.leader) COMMANDS[data.run]?.(...data.args)
    }
    mine.channel.postMessage({ hello: true })
  }
  const lead = () => new Promise((release) => {
    if (run_ !== mine) return release()
    mine.leader = true
    mine.release = release
    share({ call: null })
    connect()
    flush()
  })
  if (!navigator.locks) return void lead()
  navigator.locks.request(`interno-phone-${user}`, { signal: mine.abort.signal }, lead).catch(() => {})
  // the tab that holds it may have lost the line to another device
  if (takeOver) setTimeout(() => { if (run_ === mine && !mine.leader) run('reconnect') }, 300)
}

export function stop() {
  const was = run_
  run_ = null
  if (!was) return
  wish = false
  disconnect()
  was.abort.abort()
  was.release?.()
  was.channel?.close()
}

export function run(command, ...args) {
  if (!run_) return
  // just turned on: which tab holds the line becomes known in a moment
  run_.queue.push([command, args])
  flush()
}
function flush() {
  const mine = run_
  if (!mine || (!mine.leader && !mine.heard)) return
  for (const [command, args] of mine.queue.splice(0)) {
    if (mine.leader) COMMANDS[command]?.(...args)
    else mine.channel?.postMessage({ run: command, args })
  }
}

/** The microphone and the sound, asked by a button. Throws { code: 'mic' }. */
export async function allowSound() {
  unlock()
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true })
    s.getTracks().forEach(t => t.stop())
  } catch (err) { throw Object.assign(new Error('mic'), { code: err?.name === 'NotFoundError' ? 'no_mic' : 'mic' }) }
  if (typeof Notification !== 'undefined' && Notification.permission === 'default') Notification.requestPermission().catch(() => {})
}

// ─── The connection ──────────────────────────────────────────────────────

const later = (sec) => { clearTimeout(timer); timer = setTimeout(connect, sec * 1000) }

async function connect() {
  const mine = run_
  clearTimeout(timer)
  if (!mine?.leader) return
  const nth = ++attempt // several reasons to connect may come at once: the last one counts
  drop()
  wish = false
  share({ status: getPhone().status === 'ready' ? 'connecting' : 'starting', error: null })
  try {
    const [s, lib] = await Promise.all([crm.phoneSession(), JsSIP || import('jssip')])
    if (run_ !== mine || nth !== attempt) return
    JsSIP = lib.default?.UA ? lib.default : lib
    JsSIP.debug?.disable?.()
    ice = s.ice || []
    until = s.until
    ahead = s.now ? s.now - Date.now() : 0
    const mineUa = ua = new JsSIP.UA({
      sockets: [new JsSIP.WebSocketInterface(s.ws)], uri: `sip:${s.user}@${s.domain}`, password: s.password,
      register_expires: 60, session_timers: false, user_agent: 'CRM', connection_recovery_min_interval: 2, connection_recovery_max_interval: 20,
    })
    const on = (name, fn) => ua.on(name, (e) => { if (ua === mineUa) fn(e) })
    let worked = false
    on('registered', () => { worked = true; retries = 0; share({ status: 'ready', error: null }) })
    on('disconnected', () => { if (getPhone().status !== 'replaced') share({ status: 'connecting' }); awake() })
    on('registrationFailed', async ({ response }) => {
      const wait = RETRY[Math.min(retries++, RETRY.length - 1)]
      const refused = [401, 403, 407].includes(response?.status_code)
      if (refused && worked) { // the password is not good any more: switched off, another extension, or opened on another device
        const now = await crm.phone().catch(err => (err?.status === 403 ? {} : null))
        if (ua !== mineUa) return
        if (!now) return later(wait)
        if (!now.enabled || now.ext !== getPhone().ext) return void loadPhone(mine.user)
        forget() // or a reload of this page would take the line back from it
        share({ status: 'replaced' })
        if (!session) drop()
      } else if (refused) later(wait)
      else setTimeout(() => { if (ua === mineUa && ua.isConnected() && !ua.isRegistered()) ua.register() }, wait * 1000)
    })
    on('newRTCSession', (e) => { if (e.originator === 'remote') incoming(e.session, e.request) })
    ua.start()
    // the shift ends
    timer = setTimeout(renew, Math.max(60_000, until - Date.now() - 5 * 60_000))
  } catch (err) {
    if (run_ !== mine || nth !== attempt) return
    if (err.status >= 400 && err.status < 500 && err.status !== 429) return share({ status: 'error', error: err.message })
    share({ status: 'connecting', error: err.message || null })
    later(RETRY[Math.min(retries++, RETRY.length - 1)])
  }
}
/** A new password, but never in the middle of a conversation. */
function renew() { if (session) wish = true; else connect() }
/** A computer that slept past the end of the shift: its timer is late and the pass is no good. */
function awake() { if (run_?.leader && ua && until && Date.now() > until - 60_000 && getPhone().status !== 'replaced') renew() }
function drop() {
  const was = ua
  ua = null
  try { was?.stop() } catch { /* it was not running */ }
}
function disconnect() {
  clearTimeout(timer)
  try { session?.terminate() } catch { /* over already */ }
  session = null
  silence()
  drop()
}

// ─── A call ──────────────────────────────────────────────────────────────

const media = { audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false }
const options = () => ({ mediaConstraints: media, pcConfig: { iceServers: ice } })
const isExt = (n) => /^[2-4]\d\d$/.test(n)
const patchCall = (patch) => { const c = getPhone().call; if (c) share({ call: { ...c, ...patch } }) }

/** JsSIP waits for every address, seconds long; enough is the relay one, or a short while. */
function quickIce(s) {
  let wait = null
  s.on('icecandidate', ({ candidate, ready }) => {
    if (/ typ relay /.test(candidate.candidate)) { clearTimeout(wait); wait = setTimeout(ready, 50) } else wait ||= setTimeout(ready, ICE_WAIT_MS)
  })
}
function listen(pc) {
  pc.addEventListener('track', (e) => {
    sound.srcObject = e.streams[0] || new MediaStream([e.track])
    sound.play().catch(() => {})
  })
}

function follow(s, call) {
  session = s
  share({ call, after: null })
  quickIce(s)
  if (s.connection) listen(s.connection)
  s.on('peerconnection', ({ peerconnection }) => listen(peerconnection))
  s.on('progress', ({ originator, response }) => { if (originator === 'remote' && !response?.body) waiting() })
  s.on('accepted', () => { silence(); patchCall({ state: 'talking', since: Date.now() }); if (call.mode === 'listen') s.mute() })
  const over = (e) => {
    if (session !== s) return
    session = null
    silence()
    closeNotice()
    sound.srcObject = null
    const c = getPhone().call
    const answered = c?.state === 'talking'
    const ask = c?.kind === 'client' && c.id && !c.passed && (answered || (c.dir === 'out' && !e.refused))
    share({ call: null, after: ask ? { id: c.id, phone: c.phone, dir: c.dir, answered } : null })
    if (wish) connect()
    // replaced while talking: now it may stop
    else if (getPhone().status === 'replaced') drop()
  }
  s.on('ended', over)
  s.on('failed', (e) => {
    const code = e.message?.status_code
    const why = e.cause === 'User Denied Media Access' ? 'mic' : e.originator === 'local' || call.dir === 'in' ? null
      : { 484: 'number', 403: 'limit', 486: 'busy', 503: 'trunk', 480: 'silent', 408: 'silent', 404: 'absent' }[code] || 'failed'
    if (why) problem(why)
    over({ refused: ['number', 'limit', 'trunk', 'mic'].includes(why) })
  })
}

function incoming(s, request) {
  if (session) return s.terminate({ status_code: 486 })
  const from = s.remote_identity.uri.user
  const phone = request.getHeader('X-Client') || from
  const id = request.getHeader('X-Call-Id') || null
  const mate = isExt(phone)
  follow(s, { kind: mate ? 'mate' : 'client', id: mate ? null : id, dir: 'in', phone, state: 'ringing' })
  ringing()
  notice(phone)
}

function out(target, call, headers = []) {
  if (session || !ua?.isRegistered()) return false
  // follow() needs the session before its first event
  const catchIt = ({ session: s, originator }) => { if (originator === 'local') follow(s, call) }
  ua.once('newRTCSession', catchIt)
  try { ua.call(target, { ...options(), extraHeaders: headers }) } catch { ua.off('newRTCSession', catchIt); return false }
  return true
}
/** Right after the phone was turned on it needs a moment to register. */
async function whenReady() {
  for (let i = 0; i < 80 && run_; i++) {
    if (ua?.isRegistered()) return true
    if (['error', 'replaced'].includes(getPhone().status)) return false
    await new Promise(r => setTimeout(r, 100))
  }
  return false
}
/** Said in the tab that is being looked at: the line may be held by another one. */
const tellProblem = (why) => { if (document.visibilityState === 'visible') window.dispatchEvent(new CustomEvent('phone-problem', { detail: why })) }
const problem = (why) => { tellProblem(why); run_?.channel?.postMessage({ problem: why }) }

/** The id of an outgoing call carries its time (UUID v7): the telephony takes only fresh ones. */
function callId() {
  const time = (Date.now() + ahead).toString(16).padStart(12, '0')
  return `${time.slice(0, 8)}-${time.slice(8)}-7${crypto.randomUUID().slice(15)}`
}

const COMMANDS = {
  reconnect() { if (getPhone().status !== 'ready') renew() },
  renew,
  async dial(phone) {
    if (session) return problem('in_call')
    if (!await whenReady()) return problem('not_ready')
    const number = phone.replace(/[^\d]/g, '')
    if (isExt(number)) return void (out(number, { kind: 'mate', id: null, dir: 'out', phone: number, state: 'dialing' }) || problem('failed'))
    const id = callId()
    if (!out(number, { kind: 'client', id, dir: 'out', phone: number.length === 9 ? `998${number}` : number, state: 'dialing' }, [`X-Call-Id: ${id}`])) problem('failed')
  },
  async spy(pass, mode, title) {
    if (session) return problem('in_call')
    if (!await whenReady()) return problem('not_ready')
    if (!out(pass, { kind: 'spy', id: null, dir: 'out', phone: title || '', mode, state: 'dialing' })) problem('failed')
  },
  answer() { if (session && getPhone().call?.state === 'ringing') { silence(); closeNotice(); session.answer(options()) } },
  hangup() { try { session?.terminate() } catch { /* over already */ } },
  mute() {
    if (!session) return
    const muted = !session.isMuted().audio
    muted ? session.mute() : session.unmute()
    patchCall({ muted })
  },
  hold() {
    const held = !session?.isOnHold().local
    if (session && (held ? session.hold() : session.unhold())) patchCall({ held })
  },
  digit(d) { if (/^[\d*#]$/.test(d)) session?.sendDTMF(d, { transportType: 'RFC2833' }) },
  transfer(ext) {
    const was = session
    if (!was || !isExt(ext)) return
    patchCall({ passing: ext })
    const r = was.refer(ext)
    r.on('accepted', () => { patchCall({ passed: true }); try { was.terminate() } catch { /* over already */ } })
    const no = () => { patchCall({ passing: null }); problem('transfer') }
    r.on('requestFailed', no)
    r.on('failed', no)
  },
  closeAfter() { share({ after: null }) },
}

// ─── A call while the CRM is not in front ────────────────────────────────

let shown = null
function notice(phone) {
  if (document.visibilityState === 'visible' && document.hasFocus()) return
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  try {
    shown = new Notification(tr('phone.ringing'), { body: isExt(phone) ? phone : formatPhone(phone) || '', tag: 'interno-phone', requireInteraction: true })
    shown.onclick = () => { window.focus(); closeNotice() }
  } catch { /* phones allow it only from a service worker */ }
}
function closeNotice() { shown?.close(); shown = null }

for (const e of ['online', 'focus']) window.addEventListener(e, awake)
document.addEventListener('visibilitychange', awake)
window.addEventListener('beforeunload', (e) => { if (session) { e.preventDefault(); e.returnValue = '' } })
window.addEventListener('pagehide', (e) => { if (!e.persisted && run_?.leader) disconnect() })
