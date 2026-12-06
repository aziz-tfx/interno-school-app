import { test } from 'node:test'
import assert from 'node:assert/strict'
import { setup } from './helpers.js'

const ctx = setup()

const IMG = 'data:image/png;base64,' + 'A'.repeat(5000)
const SIG = 'data:image/png;base64,' + 'S'.repeat(3000)
const payment = {
  amount: 100, studentId: 'st-1', type: 'income',
  signatureData: SIG, contractSigned: true,
  files: [
    { id: 1, name: 'old.png', type: 'image/png', size: 5000, data: IMG },
    { id: 2, name: 'new.png', type: 'image/png', size: 70, url: 'https://storage.example/new.png' },
  ],
}

test('lists, sync and query-by-id send payments without base64; the single document is whole', async () => {
  await ctx.as('owner').put('/api/collections/payments/sp-1', payment)
  await ctx.as('owner').put('/api/collections/payments/sp-plain', { amount: 5, signatureData: null, files: null })

  const list = (await ctx.as('owner').get('/api/collections/payments')).json()
  const slim = list.find(r => r.id === 'sp-1').data
  assert.equal(slim.signatureData, undefined)
  assert.equal(slim.hasSignature, true)
  assert.equal(slim.contractSigned, true)
  assert.deepEqual(slim.files, [
    { id: 1, name: 'old.png', type: 'image/png', size: 5000, hasData: true },
    { id: 2, name: 'new.png', type: 'image/png', size: 70, url: 'https://storage.example/new.png' },
  ])
  // nothing to slim: left exactly as stored
  assert.deepEqual(list.find(r => r.id === 'sp-plain').data, { amount: 5, signatureData: null, files: null, tenantId: 'school-a' })

  const sync = (await ctx.as('owner').get('/api/collections/payments/changes')).json()
  assert.deepEqual(sync.rows.find(r => r.id === 'sp-1').data, slim)

  const where = encodeURIComponent(JSON.stringify([['id', 'in', ['sp-1']]]))
  const byId = (await ctx.as('owner').get(`/api/collections/payments?where=${where}`)).json()
  assert.deepEqual(byId[0].data, slim)

  const whole = (await ctx.as('owner').get('/api/collections/payments/sp-1')).json()
  assert.equal(whole.data.signatureData, SIG)
  assert.equal(whole.data.files[0].data, IMG)
  assert.equal(whole.data.hasSignature, undefined)
})

test('writing a slim copy back keeps the stored base64', async () => {
  await ctx.as('owner').put('/api/collections/payments/sp-2', payment)
  const slim = (await ctx.as('owner').get('/api/collections/payments')).json().find(r => r.id === 'sp-2').data

  // the whole slim document as a replace, then just its files as an update
  await ctx.as('owner').put('/api/collections/payments/sp-2', { ...slim, amount: 200 })
  await ctx.as('owner').patch('/api/collections/payments/sp-2', { files: slim.files })

  const whole = (await ctx.as('owner').get('/api/collections/payments/sp-2')).json().data
  assert.equal(whole.amount, 200)
  assert.equal(whole.signatureData, SIG)
  assert.equal(whole.hasSignature, undefined)
  assert.deepEqual(whole.files, payment.files)

  // a file that really is removed stays removed
  await ctx.as('owner').patch('/api/collections/payments/sp-2', { files: [slim.files[1]] })
  assert.deepEqual((await ctx.as('owner').get('/api/collections/payments/sp-2')).json().data.files, [payment.files[1]])
})
