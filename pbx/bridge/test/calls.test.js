// The bridge may restart in the middle of calls: neither the money, nor the
// conversation, nor its recording may be lost.

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createCalls } from '../src/calls.js'
import { createLimits } from '../src/limits.js'
import { createRecordings } from '../src/recordings.js'
import { config, log, until } from './helpers.js'

async function bridge(cfg, channels = []) {
  const ami = Object.assign(new EventEmitter(), { list: async () => { await new Promise(r => setTimeout(r, 20)); return channels } })
  const told = [], limits = createLimits({ cfg, log, onLimit() {} })
  const recordings = createRecordings({ cfg, log, tell: async () => {}, keepDays: () => 183 })
  recordings.finish = (id, x) => { told.push({ finish: id, ...x }) }
  const calls = createCalls({ cfg, ami, log, limits, recordings, tell: async e => { told.push(e) }, personOf: ext => ({ id: `e-${ext}` }) })
  await limits.start(); await calls.start()
  return { ami, calls, limits, told, over: id => until(() => told.find(e => e.id === id && e.endedAt)), stop: () => limits.stop() }
}
const out = { id: 'call-0001', dir: 'out', uniqueid: 'a1', channel: 'PJSIP/e201-1', phone: '998901234567', number: null, ext: '201', employeeId: 'e-201' }
const leg = { Linkedid: 'a1', Uniqueid: 't1', Channel: 'PJSIP/trunk-1' }
const wav = (cfg, id, sec) => writeFile(join(cfg.dirs.rec, `${id}.wav`), Buffer.alloc(44 + sec * 16_000))

test('minutes go on being counted after a restart', async () => {
  const cfg = await config(), one = await bridge(cfg)
  one.calls.begin(out)
  one.ami.emit('Newchannel', leg)
  one.ami.emit('BridgeEnter', leg); one.ami.emit('BridgeEnter', { Linkedid: 'a1', Uniqueid: 'a1', Channel: out.channel })
  await new Promise(r => setTimeout(r, 20))
  assert.equal(one.limits.usage().minutes, 1)
  await new Promise(r => setTimeout(r, 50))
  const two = await bridge(cfg, [{ ...leg, BridgeId: 'b' }, { Linkedid: 'a1', Uniqueid: 'a1', Channel: out.channel, BridgeId: 'b' }])
  assert.equal(two.limits.usage().minutes, 1)
  two.ami.emit('ready')
  await new Promise(r => setTimeout(r, 60))
  assert.equal(two.told.length, 0) // still going on
  two.ami.emit('Hangup', leg); two.ami.emit('Hangup', { Uniqueid: 'a1' })
  const e = await two.over(out.id)
  assert.deepEqual([e.status, two.limits.usage().minutes], ['answered', 1])
  one.stop(); two.stop()
})

test('picked up and over while the bridge was away: the recording tells that they talked', async () => {
  const cfg = await config(), one = await bridge(cfg)
  one.calls.begin(out)
  await wav(cfg, out.id, 130)
  await new Promise(r => setTimeout(r, 50))
  const two = await bridge(cfg, [])
  two.ami.emit('ready')
  const e = await two.over(out.id)
  assert.deepEqual([e.status, e.talkSec, e.recordingKey, two.limits.usage().minutes], ['answered', 130, out.id, 3])
  assert.equal(two.told.find(x => x.finish).keep, true)
  assert.ok(existsSync(join(cfg.dirs.rec, `${out.id}.wav`)))
  one.stop(); two.stop()
})

test('picked up while the bridge was away and still going on', async () => {
  const cfg = await config(), one = await bridge(cfg)
  one.calls.begin(out)
  await wav(cfg, out.id, 60)
  await new Promise(r => setTimeout(r, 50))
  const two = await bridge(cfg, [{ ...leg, BridgeId: 'b' }, { Linkedid: 'a1', Uniqueid: 'a1', Channel: out.channel, BridgeId: 'b' }])
  two.ami.emit('ready')
  const e = await until(() => two.told.find(x => x.status === 'talking'))
  assert.ok(Math.abs(Date.parse(e.answeredAt) - (Date.now() - 60_000)) < 2000)
  assert.ok(two.limits.usage().minutes >= 1)
  one.stop(); two.stop()
})

test('a call that begins during the check after a restart is not taken for a dead one', async () => {
  const b = await bridge(await config(), [])
  b.ami.emit('ready')
  b.calls.begin({ ...out, id: 'call-0002', uniqueid: 'n1' })
  await new Promise(r => setTimeout(r, 600))
  assert.equal(b.calls.count(), 1)
  assert.ok(!b.told.some(e => e.endedAt))
  b.stop()
})
