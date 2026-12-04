import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'

const ctx = setup({ env: { CORS_ORIGINS: 'https://app.example.uz' } })

const changes = async (who, name, query = '') => {
  const res = await ctx.as(who).get(`/api/collections/${name}/changes${query}`)
  assert.equal(res.statusCode, 200, res.body)
  return res.json()
}

test('lists and documents carry a version; ?v= answers "unchanged" without the document', async () => {
  await ctx.as('owner').put('/api/collections/courses/sy-c1', { name: 'Python' })
  const list = (await ctx.as('owner').get('/api/collections/courses')).json()
  const row = list.find(r => r.id === 'sy-c1')
  assert.deepEqual(row.data, { name: 'Python', tenantId: 'school-a' })
  assert.equal(typeof row.v, 'number')

  const same = (await ctx.as('owner').get(`/api/collections/courses/sy-c1?v=${row.v}`)).json()
  assert.deepEqual(same, { id: 'sy-c1', v: row.v, unchanged: true })

  const written = (await ctx.as('owner').patch('/api/collections/courses/sy-c1', { name: 'Python 2' })).json()
  assert.ok(written.v > row.v)
  const fresh = (await ctx.as('owner').get(`/api/collections/courses/sy-c1?v=${row.v}`)).json()
  assert.equal(fresh.data.name, 'Python 2')
  assert.equal(fresh.v, written.v)
})

test('changes: first call is the whole collection, later calls only what changed or was deleted', async () => {
  for (const id of ['g1', 'g2', 'g3']) await ctx.as('owner').put(`/api/collections/groups/${id}`, { name: id })

  const full = await changes('owner', 'groups')
  assert.equal(full.reset, true)
  assert.deepEqual(full.rows.map(r => r.id).sort(), ['g1', 'g2', 'g3'])
  assert.equal(full.next, null)
  assert.ok(full.cursor > 0)

  // the cursor reaches back half a minute, so a moment later everything is still "recent"
  const again = await changes('owner', 'groups', `?since=${full.cursor}`)
  assert.equal(again.reset, false)
  assert.equal(again.rows.length, 3)

  // pretend the rows are old: only real changes come back from now on
  await ctx.pool.query(`ALTER TABLE groups DISABLE TRIGGER groups_updated_at`)
  await ctx.pool.query(`UPDATE groups SET updated_at = now() - interval '1 hour'`)
  await ctx.pool.query(`ALTER TABLE groups ENABLE TRIGGER groups_updated_at`)
  assert.deepEqual((await changes('owner', 'groups', `?since=${full.cursor}`)).rows, [])

  await ctx.as('owner').patch('/api/collections/groups/g2', { name: 'renamed' })
  await ctx.as('owner').delete('/api/collections/groups/g3')
  await ctx.as('owner').put('/api/collections/groups/g4', { name: 'new' })
  const delta = await changes('owner', 'groups', `?since=${full.cursor}`)
  assert.equal(delta.reset, false)
  assert.deepEqual(delta.rows.map(r => r.id).sort(), ['g2', 'g4'])
  assert.equal(delta.rows.find(r => r.id === 'g2').data.name, 'renamed')
  assert.deepEqual(delta.deleted, ['g3'])

  // deleted and created again under the same id: listed as both, the row wins
  await ctx.as('owner').put('/api/collections/groups/g3', { name: 'back' })
  const back = await changes('owner', 'groups', `?since=${full.cursor}`)
  assert.ok(back.deleted.includes('g3'))
  assert.equal(back.rows.find(r => r.id === 'g3').data.name, 'back')
})

test('changes: pages through big results; a cursor that is too old means start over', async () => {
  for (let i = 0; i < 5; i++) await ctx.as('owner').put(`/api/collections/rooms/r${i}`, { n: i })
  const seen = []
  let page = await changes('owner', 'rooms', '?limit=2')
  seen.push(...page.rows.map(r => r.id))
  assert.ok(page.next)
  const cursor = page.cursor
  while (page.next) {
    page = await changes('owner', 'rooms', `?limit=2&after=${encodeURIComponent(page.next)}`)
    assert.equal(page.cursor, null)
    seen.push(...page.rows.map(r => r.id))
  }
  assert.deepEqual(seen.sort(), ['r0', 'r1', 'r2', 'r3', 'r4'])
  assert.ok(cursor > 0)

  const old = Date.now() * 1000 - 40 * 86_400 * 1_000_000
  assert.equal((await changes('owner', 'rooms', `?since=${old}`)).reset, true)
  assert.equal((await ctx.as('owner').get('/api/collections/rooms/changes?after=junk')).statusCode, 400)
})

test('changes: schools are isolated and students get only their own rows, always in full', async () => {
  await ctx.as('owner').put('/api/collections/payments/sy-p1', { studentId: 'st-1', amount: 100 })
  await ctx.as('owner').put('/api/collections/payments/sy-p2', { studentId: 'st-2', amount: 200 })
  await ctx.as('otherOwner').put('/api/collections/payments/sy-b1', { studentId: 'st-1', amount: 300 })

  assert.deepEqual((await changes('owner', 'payments')).rows.map(r => r.id).sort(), ['sy-p1', 'sy-p2'])
  assert.deepEqual((await changes('otherOwner', 'payments')).rows.map(r => r.id), ['sy-b1'])

  const mine = await changes('student', 'payments')
  assert.deepEqual(mine.rows.map(r => r.id), ['sy-p1'])
  const later = await changes('student', 'payments', `?since=${mine.cursor}`)
  assert.equal(later.reset, true) // a row can stop being theirs without being deleted
  assert.deepEqual(later.rows.map(r => r.id), ['sy-p1'])

  assert.equal((await ctx.as('student').get('/api/collections/salesPlans/changes')).statusCode, 403)
  assert.equal((await ctx.as(null).get('/api/collections/payments/changes')).statusCode, 401)
})

// ─── live events carry the document ─────────────────────────────────────

async function openStream(base, ticket, collections) {
  const res = await fetch(`${base}/api/realtime?ticket=${ticket}&collections=${collections}`)
  const reader = res.body.getReader()
  const events = []
  let buf = ''
  ;(async () => {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buf += new TextDecoder().decode(value)
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const type = chunk.match(/^event: (.*)$/m)?.[1]
        const data = chunk.match(/^data: (.*)$/m)?.[1]
        if (type) events.push({ type, data: JSON.parse(data) })
      }
    }
  })().catch(() => {})
  const waitFor = async (pred, ms = 3000) => {
    const start = Date.now()
    while (Date.now() - start < ms) {
      const hit = events.find(pred)
      if (hit) return hit
      await new Promise(r => setTimeout(r, 20))
    }
    return null
  }
  return { events, waitFor, close: () => reader.cancel() }
}

test('live events carry the document — to staff always, to a student only for their own rows', async () => {
  const base = await ctx.app.listen({ port: 0, host: '127.0.0.1' })
  const ticket = async (who) => (await ctx.as(who).post('/api/realtime/ticket')).json().ticket
  const staff = await openStream(base, await ticket('owner'), 'payments,lmsLessons')
  const student = await openStream(base, await ticket('student'), 'payments,lmsLessons')
  assert.ok(await staff.waitFor(e => e.type === 'ready'))
  assert.ok(await student.waitFor(e => e.type === 'ready'))

  const own = (await ctx.as('owner').put('/api/collections/payments/lv-1', { studentId: 'st-1', amount: 5 })).json()
  await ctx.as('owner').put('/api/collections/payments/lv-2', { studentId: 'st-2', amount: 7 })
  await ctx.as('owner').put('/api/collections/lmsLessons/lv-l1', { title: 'Урок' })

  const s1 = await staff.waitFor(e => e.data.id === 'lv-1')
  assert.deepEqual(s1.data, { collection: 'payments', id: 'lv-1', op: 'insert', data: { studentId: 'st-1', amount: 5, tenantId: 'school-a' }, v: own.v })
  assert.equal((await staff.waitFor(e => e.data.id === 'lv-2')).data.data.amount, 7)

  assert.equal((await student.waitFor(e => e.data.id === 'lv-1')).data.data.amount, 5)
  const foreign = await student.waitFor(e => e.data.id === 'lv-2')
  assert.deepEqual(foreign.data, { collection: 'payments', id: 'lv-2', op: 'insert', hidden: true })
  assert.equal((await student.waitFor(e => e.data.id === 'lv-l1')).data.data.title, 'Урок') // shared with all students

  await ctx.as('owner').delete('/api/collections/payments/lv-1')
  const gone = await staff.waitFor(e => e.data.id === 'lv-1' && e.data.op === 'delete')
  assert.deepEqual(gone.data, { collection: 'payments', id: 'lv-1', op: 'delete' })
  staff.close(); student.close()
})

test('preflight answers may be cached by the browser', async () => {
  const res = await ctx.app.inject({
    method: 'OPTIONS', url: '/api/collections/students',
    headers: { origin: 'https://app.example.uz', 'access-control-request-method': 'GET', 'access-control-request-headers': 'authorization' },
  })
  assert.equal(res.headers['access-control-max-age'], '86400')
})
