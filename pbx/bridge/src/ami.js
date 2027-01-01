// Asterisk Manager Interface: events of calls, queue members, reloads.
//
//   ami.on(event, fn)           'BridgeEnter', 'Hangup' …; 'ready' — logged in and all modules are loaded
//   await ami.action({ Action, … })          the answer; throws on an error
//   await ami.list({ Action, … }, 'Entry')   the events that follow the answer

import { EventEmitter } from 'node:events'
import { connect } from 'node:net'

const ANSWER_MS = 8000

/** "Key: value" blocks; a key that comes twice keeps the first value. */
export function parseBlock(text) {
  const out = {}
  for (const line of text.split('\r\n')) {
    const i = line.indexOf(':')
    if (i > 0) out[line.slice(0, i)] ??= line.slice(i + 1).trim()
  }
  return out
}

export function createAmi({ host = '127.0.0.1', port = 5038, user = 'bridge', secret, log }) {
  const ami = new EventEmitter()
  ami.setMaxListeners(50)
  const waiting = new Map() // ActionID → { resolve, reject, timer, list, items }
  let socket = null, stopped = false, n = 0, retry = null
  ami.connected = false

  const failAll = (why) => { for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(new Error(why)) } waiting.clear() }

  function receive(msg) {
    const w = waiting.get(msg.ActionID)
    if (msg.Response && w) {
      if (msg.Response === 'Error') { done(msg.ActionID); return w.reject(Object.assign(new Error(msg.Message || 'AMI error'), { ami: true })) }
      if (!w.list) { done(msg.ActionID); w.resolve(msg) }
      return
    }
    if (!msg.Event) return
    // comes after each login, but not before the queues and phones are loaded
    if (msg.Event === 'FullyBooted' && !ami.connected) { ami.connected = true; ami.emit('ready') }
    if (w?.list) {
      if (msg.Event === w.list) w.items.push(msg)
      else if (msg.EventList === 'Complete') { done(msg.ActionID); w.resolve(w.items) }
      return
    }
    ami.emit('event', msg)
    ami.emit(msg.Event, msg)
  }
  const done = (id) => { clearTimeout(waiting.get(id)?.timer); waiting.delete(id) }

  function send(fields, list) {
    if (!socket?.writable) return Promise.reject(new Error('Asterisk не отвечает'))
    const id = `b${++n}`
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(id); reject(new Error(`AMI: нет ответа на ${fields.Action}`)) }, ANSWER_MS)
      waiting.set(id, { resolve, reject, timer, list, items: [] })
      // a line break inside a value would be another command
      const lines = Object.entries(fields).filter(([, v]) => v != null).map(([k, v]) => `${k}: ${String(v).replace(/[\r\n]+/g, ' ')}`)
      socket.write(`${lines.join('\r\n')}\r\nActionID: ${id}\r\n\r\n`)
    })
  }
  ami.action = (fields) => send(fields)
  ami.list = (fields, event) => send(fields, event)

  ami.start = () => {
    let buf = '', greeted = false
    const s = connect({ host, port })
    socket = s
    s.setEncoding('utf8')
    s.setKeepAlive(true, 15_000)
    s.on('data', (chunk) => {
      buf += chunk
      if (!greeted) { // "Asterisk Call Manager/x.y.z"
        const i = buf.indexOf('\r\n')
        if (i < 0) return
        buf = buf.slice(i + 2)
        greeted = true
        send({ Action: 'Login', Username: user, Secret: secret, Events: 'on' }).then(
          () => {},
          (err) => { log.error(`Asterisk не принял вход: ${err.message}`); s.destroy() })
      }
      for (let i; (i = buf.indexOf('\r\n\r\n')) >= 0;) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 4)
        try { receive(parseBlock(block)) } catch (err) { log.error(`событие Asterisk: ${err.stack}`) }
      }
    })
    s.on('error', () => {})
    s.on('close', () => {
      if (ami.connected) { log.error('связь с Asterisk потеряна'); ami.connected = false; ami.emit('lost') }
      failAll('Asterisk не отвечает')
      if (!stopped) retry = setTimeout(ami.start, 1000)
    })
  }
  ami.stop = () => { stopped = true; clearTimeout(retry); socket?.destroy() }
  return ami
}
