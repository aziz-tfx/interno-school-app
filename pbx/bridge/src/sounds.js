// What callers hear: greetings in two languages, the menu, music on hold.
// The owner uploads them in the CRM; here they become what Asterisk plays.

import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, rename, stat, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { writeFileSafe } from './files.js'

export const SLOTS = ['greeting_ru', 'greeting_uz', 'menu', 'closed_ru', 'closed_uz', 'voicemail_ru', 'voicemail_uz', 'hold']
const BYTES_SEC = 16_000 // 8 kHz, 16 bits
const MAX_SEC = 300

export function ffmpeg(args, { nice = false } = {}) {
  return new Promise((resolve, reject) => {
    const cmd = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-nostdin', '-y', ...args]
    const p = nice ? spawn('nice', ['-n', '15', ...cmd]) : spawn(cmd[0], cmd.slice(1))
    let err = ''
    const timer = setTimeout(() => p.kill('SIGKILL'), 10 * 60_000)
    p.stderr.on('data', d => { err = (err + d).slice(-500) })
    p.on('error', (e) => { clearTimeout(timer); reject(e) })
    p.on('close', code => { clearTimeout(timer); if (code === 0) resolve(); else reject(new Error(`ffmpeg: ${err.trim() || code}`)) })
  })
}

export function createSounds({ cfg }) {
  const { sounds: dir, hold } = cfg.dirs
  const fileOf = (slot) => (slot === 'hold' ? join(hold, 'music.wav') : join(dir, `${slot}.wav`))
  const quiet = join(hold, 'default.wav')
  return {
    async start() {
      await mkdir(dir, { recursive: true })
      await mkdir(hold, { recursive: true })
      if (!existsSync(join(dir, 'beep.wav'))) await ffmpeg(['-f', 'lavfi', '-i', 'sine=f=1000:d=0.4,volume=0.5', '-ar', '8000', '-ac', '1', '-c:a', 'pcm_s16le', join(dir, 'beep.wav')])
      // soft chords until the school uploads its own music
      if (!existsSync(quiet) && !existsSync(fileOf('hold'))) {
        const notes = [[262, 330, 392], [220, 262, 330], [175, 220, 262], [196, 247, 294]].map((c, i) => c.map(f => `sin(2*PI*${f}*t)*exp(-1.1*mod(t,3))*between(mod(t,12),${i * 3},${i * 3 + 2.999})`).join('+')).join('+')
        await ffmpeg(['-f', 'lavfi', '-i', `aevalsrc='0.06*(${notes})':d=60:s=8000`, '-c:a', 'pcm_s16le', quiet])
      }
    },
    /** What the dialplan plays: one language if it is known, else both. */
    say(kind, lang) {
      const slots = kind === 'menu' ? ['menu'] : lang && existsSync(fileOf(`${kind}_${lang}`)) ? [`${kind}_${lang}`] : [`${kind}_uz`, `${kind}_ru`]
      return slots.filter(s => existsSync(fileOf(s))).map(s => join(dir, s)).join('&')
    },
    async list() {
      const out = {}
      for (const slot of SLOTS) { const s = await stat(fileOf(slot)).catch(() => null); if (s) out[slot] = { sec: Math.round(s.size / BYTES_SEC), at: s.mtime.toISOString() } }
      return out
    },
    async put(slot, buf) {
      const raw = join(cfg.dirs.data, `upload-${slot}`), made = `${raw}.wav`
      await writeFileSafe(raw, buf)
      try {
        // only what is sound inside; one loudness for all
        await ffmpeg(['-protocol_whitelist', 'file', '-i', raw, '-vn', '-t', String(MAX_SEC), '-af', 'loudnorm=I=-18:TP=-2', '-ar', '8000', '-ac', '1', '-c:a', 'pcm_s16le', made])
        if ((await stat(made)).size < BYTES_SEC / 4) throw new Error('пустой файл')
        await ffmpeg(['-i', made, '-c', 'copy', `${fileOf(slot)}.new.wav`]) // across volumes
        await rename(`${fileOf(slot)}.new.wav`, fileOf(slot))
        if (slot === 'hold') await unlink(quiet).catch(() => {})
      } finally { await unlink(raw).catch(() => {}); await unlink(made).catch(() => {}) }
    },
    async remove(slot) { await unlink(fileOf(slot)).catch(() => {}); if (slot === 'hold') await this.start() },
    path: fileOf,
  }
}
