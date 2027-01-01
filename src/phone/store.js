// The phone in the browser (the school's own telephony): what the screens know
// about it and the buttons they press. The phone itself — line.js with JsSIP —
// is loaded only when a person has an extension and turned the phone on here.
//
// state:
//   ext, listens, people   from the server: my extension, may I listen, colleagues
//   on        the phone is on in this browser
//   status    off | starting | ready | connecting | replaced | error;  error — why
//   call      { kind: 'client' | 'mate' | 'spy', id, dir, phone, state: 'ringing' |
//               'dialing' | 'talking', since, muted, held, mode } or null
//   after     a client's call that is over and waits for its outcome, or null
//   pad       the window for dialling a number is open

import { useSyncExternalStore } from 'react'
import { crm } from '../backend/crm'

const EMPTY = { ext: null, listens: false, people: [], on: false, status: 'off', error: null, call: null, after: null, pad: false }
let state = EMPTY
let owner = null // whose phone it is: the employee's id
let closing = false // switched off by the owner in the middle of a conversation: let it end
const readers = new Set()

export const getPhone = () => state
export function setPhone(patch) {
  state = { ...state, ...patch }
  readers.forEach(fn => fn())
  if (closing && !state.call) { closing = false; shut() }
}
const subscribe = (fn) => { readers.add(fn); return () => readers.delete(fn) }
export const usePhone = () => useSyncExternalStore(subscribe, getPhone)

const key = () => `interno_phone_on:${owner}`
const isOn = () => { try { return localStorage.getItem(key()) === '1' } catch { return false } }
const remember = (on) => { try { on ? localStorage.setItem(key(), '1') : localStorage.removeItem(key()) } catch { /* private mode: until reload */ } }

/** The phone was opened on another device: this browser doesn't start it by itself any more. */
export const forget = () => remember(false)

let line = null // the loaded line.js
const loadLine = () => (line ||= import('./line.js').catch((err) => { line = null; throw err }))

/** Asks the server whether this person has a phone; starts it where it was on. */
export async function loadPhone(userId) {
  if (owner !== userId) { stopPhone(); owner = userId }
  let p
  try { p = await crm.phone() } catch (err) {
    if (err?.status !== 403) return // an older server, or no network: as it was
    p = {} // «Звонки» are switched off
  }
  if (owner !== userId) return
  const had = state.ext
  closing = false
  setPhone({ ext: p.enabled ? p.ext : null, listens: !!p.listens, people: p.people || [] })
  if (!state.ext) {
    if (state.call) closing = true; else shut()
    return
  }
  if (had && had !== state.ext && state.on) (await loadLine()).run('renew') // another extension: another login
  if (isOn() && !state.on) { setPhone({ on: true, status: 'starting' }); (await loadLine()).start(userId) }
}
async function shut() {
  closing = false
  line?.then(l => l.stop(), () => {})
  setPhone({ on: false, status: 'off', call: null, after: null, pad: false })
}
/** Logged out, or somebody else signed in. */
export function stopPhone() {
  owner = null
  closing = false
  line?.then(l => l.stop(), () => {})
  setPhone(EMPTY)
}

/** By a button: the browser asks for the microphone now, not in the middle of a call. */
export async function turnOn() {
  if (state.on && ['ready', 'connecting', 'starting'].includes(state.status)) return
  const user = owner
  setPhone({ on: true, status: state.call ? state.status : 'starting', error: null })
  try {
    const l = await loadLine()
    await l.allowSound()
    if (owner !== user) return
    remember(true)
    l.start(user, { takeOver: true })
  } catch (err) {
    setPhone({ on: false, status: 'error', error: err?.code || 'load' })
  }
}
export async function turnOff() {
  remember(false)
  await shut()
}
// another tab turned it on or off
if (typeof window !== 'undefined') {
  window.addEventListener('storage', async (e) => {
    if (!owner || e.key !== key()) return
    if (isOn() && !state.on && state.ext) { setPhone({ on: true, status: 'starting' }); (await loadLine()).start(owner) } else if (!isOn() && state.on) shut()
  })
}

const tell = (command) => async (arg) => {
  // a button's own event is no argument, and it can't travel to another tab
  if (state.on) (await loadLine()).run(command, ...(typeof arg === 'string' ? [arg] : []))
}
export const answer = tell('answer')
export const hangup = tell('hangup')
export const mute = tell('mute')
export const hold = tell('hold')
export const digit = tell('digit')
export const transfer = tell('transfer')
export const closeAfter = tell('closeAfter')
export const openPad = (pad) => setPhone({ pad })

async function callOut(...args) {
  await turnOn()
  if (!state.on) return
  setPhone({ pad: false })
  ;(await loadLine()).run(...args)
}
/** A client's number or a colleague's extension. */
export const dial = (phone) => callOut('dial', String(phone))
/** `pass` — what the server gave for listening to somebody's conversation. */
export const listenIn = (pass, mode, title) => callOut('spy', pass, mode, title)
