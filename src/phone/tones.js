// The ring of an incoming call and the long tones while we wait for an answer,
// made in the browser: no sound files to load.

let ctx = null
let playing = null

const context = () => (ctx ||= new (window.AudioContext || window.webkitAudioContext)())
export function allowSound() { try { context().resume() } catch { /* no sound at all here */ } }
for (const e of ['pointerdown', 'keydown']) window.addEventListener(e, () => { if (ctx?.state !== 'running') allowSound() }, { passive: true })

/** `notes` — [frequency, from, length] within a period of `every` seconds. */
function play(notes, every, volume) {
  silence()
  allowSound()
  const mine = playing = { gain: null, timer: null }
  const once = () => {
    if (playing !== mine || !ctx) return
    const t = ctx.currentTime + 0.05
    for (const [freq, from, len] of notes) {
      const osc = ctx.createOscillator(), gain = ctx.createGain()
      osc.frequency.value = freq
      gain.gain.setValueAtTime(0, t + from)
      gain.gain.linearRampToValueAtTime(volume, t + from + 0.02)
      gain.gain.setValueAtTime(volume, t + from + len - 0.04)
      gain.gain.linearRampToValueAtTime(0, t + from + len)
      osc.connect(gain).connect(mine.gain)
      osc.start(t + from)
      osc.stop(t + from + len)
    }
  }
  try {
    mine.gain = ctx.createGain()
    mine.gain.connect(ctx.destination)
    once()
    mine.timer = setInterval(once, every * 1000)
  } catch { /* the card on screen is enough */ }
}
export const ringing = () => play([[660, 0, 0.25], [880, 0.25, 0.25], [660, 0.6, 0.25], [880, 0.85, 0.25]], 2.4, 0.25)
export const waiting = () => play([[425, 0, 1]], 4, 0.08)
export function silence() {
  if (!playing) return
  clearInterval(playing.timer)
  try { playing.gain?.disconnect() } catch { /* never connected */ }
  playing = null
}
