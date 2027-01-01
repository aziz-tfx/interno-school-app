// Small state on disk. Written aside and renamed, so a power cut leaves the old file.

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export async function readJson(path, fallback) {
  try { return JSON.parse(await readFile(path, 'utf8')) } catch { return fallback }
}

let n = 0
export async function writeFileSafe(path, data, mode = 0o600) {
  await mkdir(dirname(path), { recursive: true })
  const aside = `${path}.${process.pid}.${n++}.tmp`
  await writeFile(aside, data, { mode })
  await rename(aside, path)
}
export const writeJson = (path, value) => writeFileSafe(path, JSON.stringify(value))

/** Runs async steps one after another; an error of one doesn't stop the next. */
export function series() {
  let last = Promise.resolve()
  return (fn) => {
    const run = last.then(fn)
    last = run.catch(() => {})
    return run
  }
}
