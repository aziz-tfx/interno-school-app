// FastAGI: the dialplan (asterisk/conf/extensions.conf) asks what to do with a
// call, a handler answers with variables. A handler that fails answers nothing:
// the dialplan goes on with its own defaults.

import { createServer } from 'node:net'

const quote = (v) => `"${String(v ?? '').replace(/[\r\n\0]+/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`

/** handlers: { in: async ({ uniqueid, channel, callerid, args }) => ({ NAME: value }) } */
export function createAgi({ handlers, log }) {
  return createServer((socket) => {
    socket.setEncoding('utf8')
    socket.setTimeout(10_000, () => socket.destroy())
    socket.on('error', () => {})
    let buf = '', started = false
    let closed = false
    const answers = []
    const reply = () => new Promise((resolve) => { if (closed) resolve(null); else answers.push(resolve) })
    socket.on('close', () => { closed = true; for (const resolve of answers.splice(0)) resolve(null) })
    socket.on('data', async (chunk) => {
      buf += chunk
      if (started) {
        for (let i; (i = buf.indexOf('\n')) >= 0;) { const line = buf.slice(0, i); buf = buf.slice(i + 1); answers.shift()?.(line) }
        return
      }
      const end = buf.indexOf('\n\n')
      if (end < 0) return
      started = true
      const env = Object.fromEntries(buf.slice(0, end).split('\n').map(l => [l.slice(0, l.indexOf(':')).replace(/^agi_/, ''), l.slice(l.indexOf(':') + 1).trim()]))
      buf = buf.slice(end + 2)
      const name = env.network_script
      try {
        const args = Object.keys(env).filter(k => /^arg_\d+$/.test(k)).sort((a, b) => a.slice(4) - b.slice(4)).map(k => env[k])
        const vars = await handlers[name]?.({ uniqueid: env.uniqueid, channel: env.channel, callerid: env.callerid, args }) || {}
        for (const [k, v] of Object.entries(vars)) {
          socket.write(`SET VARIABLE ${k} ${quote(v)}\n`)
          if (await reply() === null) break // hung up
        }
      } catch (err) { log.error(`звонок, шаг ${name}: ${err.stack}`) }
      socket.end()
    })
  })
}
