import { mkdtemp, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadConfig } from '../src/config.js'

export const ENV = { CRM_URL: 'https://crm.test', CRM_SCHOOL: 'school-a', CRM_SECRET: 'x'.repeat(43), PBX_DOMAIN: 'pbx.test', TURN_SECRET: 't', AMI_SECRET: 'a', TRUNK_HOST: 'op.test' }
export async function config(more = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'bridge-'))
  const cfg = loadConfig({ ...ENV, DATA_DIR: join(dir, 'data'), SHARED_DIR: join(dir, 'shared'), ...more })
  for (const d of [cfg.dirs.rec, cfg.dirs.recordings, cfg.dirs.outbox]) await mkdir(d, { recursive: true })
  return cfg
}
export const log = { info() {}, error() {} }
export async function until(check, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end;) { const v = await check(); if (v) return v; await new Promise(r => setTimeout(r, 10)) }
  throw new Error('не дождались')
}
