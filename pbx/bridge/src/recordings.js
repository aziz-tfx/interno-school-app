// Recordings: Asterisk writes them as they sound, here they become small mp3
// files, are given to the CRM by the id of the call, and deleted when their
// time comes — unless a head has pinned one.

import { existsSync } from 'node:fs'
import { mkdir, readdir, rename, stat, statfs, unlink, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { series } from './files.js'
import { ffmpeg } from './sounds.js'

const VOICE_BYTES = 44 + 16_000 * 1.5 // shorter than a second and a half — nothing was said
const DAY = 86_400_000
const SAFE = /^[\w.-]{8,64}$/

export function createRecordings({ cfg, log, tell, keepDays }) {
  const inTurn = series() // one at a time: voices need the processor more
  const all = new Map() // id → { path, at, pinned }
  const wav = (name) => join(cfg.dirs.rec, `${name}.wav`)

  async function pack(name, id) {
    if (!existsSync(wav(name))) return
    const at = (await stat(wav(name))).mtimeMs
    const dir = join(cfg.dirs.recordings, new Date(at).toISOString().slice(0, 7))
    await mkdir(dir, { recursive: true })
    const path = join(dir, `${id}.mp3`)
    await ffmpeg(['-i', wav(name), '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '32k', `${path}.tmp.mp3`], { nice: true })
    await rename(`${path}.tmp.mp3`, path)
    all.set(id, { path, at, pinned: existsSync(`${path}.pin`) })
    await unlink(wav(name))
  }
  const drop = (name) => unlink(wav(name)).catch(() => {})

  async function purge(now = Date.now()) {
    const gone = []
    for (const [id, r] of all) {
      if (r.pinned || now - r.at < keepDays() * DAY) continue
      await unlink(r.path).catch(() => {})
      all.delete(id)
      gone.push(id)
    }
    for (let i = 0; i < gone.length; i += 500) await tell({ type: 'expired', ids: gone.slice(i, i + 500) })
    return gone.length
  }
  let timer = null

  return {
    purge,
    async start() {
      await mkdir(cfg.dirs.recordings, { recursive: true })
      await mkdir(cfg.dirs.rec, { recursive: true })
      for (const month of await readdir(cfg.dirs.recordings)) {
        for (const f of await readdir(join(cfg.dirs.recordings, month)).catch(() => [])) {
          const path = join(cfg.dirs.recordings, month, f)
          if (f.endsWith('.tmp.mp3')) await unlink(path)
          else if (f.endsWith('.mp3')) all.set(f.slice(0, -4), { path, at: (await stat(path)).mtimeMs, pinned: existsSync(`${path}.pin`) })
        }
      }
      timer = setInterval(() => purge().catch(err => log.error(`старые записи: ${err.message}`)), 3600_000)
    },
    /** Files left by a bridge that stopped in the middle; `busy` — ids of calls going on. */
    async collect(busy) {
      const old = Date.now() - 10 * 60_000 // a live one is written to all the time
      for (const f of await readdir(cfg.dirs.rec)) {
        const name = basename(f, '.wav'), id = name.replace(/-vm$/, '')
        if (f.endsWith('.wav') && SAFE.test(name) && !busy(id) && !all.has(id) && ((await stat(wav(name)).catch(() => null))?.mtimeMs ?? Infinity) < old) inTurn(() => pack(name, id)).catch(err => log.error(`запись ${id}: ${err.message}`))
      }
    },
    hasVoice: async (name) => ((await stat(wav(name)).catch(() => null))?.size || 0) > VOICE_BYTES,
    /** How long people talked by the file Asterisk wrote: { sec, at } or null. */
    async wave(name) {
      const s = await stat(wav(name)).catch(() => null)
      return s && s.size > VOICE_BYTES ? { sec: Math.round((s.size - 44) / 16_000), at: s.mtimeMs } : null
    },
    finish(id, { voice, keep }) {
      const name = voice ? `${id}-vm` : id
      drop(voice ? id : `${id}-vm`)
      if (!keep) return drop(name)
      return inTurn(() => pack(name, id)).catch(err => log.error(`запись ${id}: ${err.message}`))
    },
    find: (id) => (SAFE.test(id) && all.get(id)) || null,
    pending: (id) => SAFE.test(id) && (existsSync(wav(id)) || existsSync(wav(`${id}-vm`))),
    async pin(id, pinned) {
      const r = all.get(id)
      if (!r) return false
      if (pinned) await writeFile(`${r.path}.pin`, ''); else await unlink(`${r.path}.pin`).catch(() => {})
      r.pinned = pinned
      return true
    },
    async erase(ids) {
      for (const id of ids.filter(x => SAFE.test(x))) {
        const r = all.get(id)
        if (r) { await unlink(r.path).catch(() => {}); await unlink(`${r.path}.pin`).catch(() => {}); all.delete(id) }
        await drop(id); await drop(`${id}-vm`)
      }
    },
    async disk() {
      const s = await statfs(cfg.dirs.recordings)
      return { freeGb: Math.round(s.bavail * s.bsize / 1e8) / 10, usedPct: Math.round((1 - s.bavail / s.blocks) * 100), recordings: all.size }
    },
    stop() { clearInterval(timer) },
  }
}
