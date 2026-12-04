// Firestore-shaped REST API over the ERP document tables.
//
//   GET    /api/collections/:name?where=[[f,op,v],…]&orderBy=f&direction=desc&limit=&offset=
//   GET    /api/collections/:name/changes?since=&after=   only what changed (documents.js)
//   GET    /api/collections/:name/:id[?v=]   v = the version the caller has
//          (both also take these values in an X-Sync header)
//   POST   /api/collections/:name              addDoc     → { id, … }
//   PUT    /api/collections/:name/:id[?merge=1] setDoc
//   PATCH  /api/collections/:name/:id          updateDoc  (dotted paths, $increment…)
//   DELETE /api/collections/:name/:id          deleteDoc
//   POST   /api/batch  { ops: [{ op: set|merge|update|create|delete, collection, id, data }] }
//                                               writeBatch — all or nothing

import { tx } from '../db.js'
import { listDocsJson, listChanges, getDocument, writeDoc, deleteDocument, MAX_BATCH } from '../documents.js'
import { badRequest, notFound } from '../lib/errors.js'
import { limitConcurrency } from '../lib/limit.js'

const listSlot = limitConcurrency(4)

function parseWhere(raw) {
  if (!raw) return []
  try {
    const where = JSON.parse(raw)
    if (!Array.isArray(where)) throw new Error()
    return where
  } catch {
    throw badRequest('where: ожидается JSON-массив условий')
  }
}

export default async function collectionRoutes(app, { pool }) {
  const auth = { preHandler: app.authenticate }

  // A list can be thousands of documents (payments?limit=5000). PostgreSQL
  // hands it over as ready JSON text; only a few at a time, so several big
  // answers never sit in memory together.
  const JSON_TYPE = 'application/json; charset=utf-8'
  app.get('/api/collections/:name', auth, async (req, reply) => {
    const { where, orderBy, direction, limit, offset } = req.query
    const opts = { where: parseWhere(where), orderBy, direction, limit, offset }
    const body = await listSlot(() => listDocsJson(pool, req.user, req.params.name, opts))
    return reply.type(JSON_TYPE).send(body)
  })

  app.get('/api/collections/:name/changes', auth, async (req, reply) => {
    // The app sends "since;after" in X-Sync so the URL stays the same from
    // one sync to the next (see fetchChanges in the frontend's serverStore.js)
    const [hSince, hAfter] = String(req.headers['x-sync'] ?? '').split(';')
    const since = req.query.since ?? hSince
    const after = req.query.after ?? (hAfter ? decodeURIComponent(hAfter) : undefined)
    const { limit } = req.query
    const c = await listSlot(() => listChanges(pool, req.user, req.params.name, { since, after, limit }))
    const head = JSON.stringify({ reset: c.reset, deleted: c.deleted, cursor: c.cursor, next: c.next })
    return reply.type(JSON_TYPE).send(`${head.slice(0, -1)},"rows":${c.rows}}`)
  })

  app.get('/api/collections/:name/:id', auth, async (req) => {
    const doc = await getDocument(pool, req.user, req.params.name, req.params.id)
    if (!doc) throw notFound('Документ не найден')
    // the caller already has this version — don't send the document again
    const have = req.query.v ?? req.headers['x-sync']
    if (have != null && String(doc.v) === String(have)) return { id: doc.id, v: doc.v, unchanged: true }
    return doc
  })

  app.post('/api/collections/:name', auth, async (req, reply) => {
    const { id, ...data } = req.body || {}
    const doc = await tx(pool, c => writeDoc(c, req.user, req.params.name, id, data, 'create'))
    return reply.code(201).send(doc)
  })

  app.put('/api/collections/:name/:id', auth, async (req) => {
    const mode = ['1', 'true'].includes(String(req.query.merge)) ? 'merge' : 'set'
    return tx(pool, c => writeDoc(c, req.user, req.params.name, req.params.id, req.body || {}, mode))
  })

  app.patch('/api/collections/:name/:id', auth, async (req) => {
    return tx(pool, c => writeDoc(c, req.user, req.params.name, req.params.id, req.body || {}, 'update'))
  })

  app.delete('/api/collections/:name/:id', auth, async (req) => {
    await tx(pool, c => deleteDocument(c, req.user, req.params.name, req.params.id))
    return { ok: true }
  })

  app.post('/api/batch', {
    ...auth,
    schema: {
      body: {
        type: 'object',
        required: ['ops'],
        properties: {
          ops: {
            type: 'array',
            maxItems: MAX_BATCH,
            items: {
              type: 'object',
              required: ['op', 'collection'],
              properties: {
                op: { enum: ['create', 'set', 'merge', 'update', 'delete'] },
                collection: { type: 'string' },
                id: { type: 'string' },
                data: { type: 'object' },
              },
            },
          },
        },
      },
    },
  }, async (req) => {
    const results = await tx(pool, async (c) => {
      const out = []
      for (const op of req.body.ops) {
        if (op.op === 'delete') {
          if (!op.id) throw badRequest('delete: нужен id')
          await deleteDocument(c, req.user, op.collection, op.id)
          out.push({ id: op.id })
        } else {
          if (op.op !== 'create' && !op.id) throw badRequest(`${op.op}: нужен id`)
          out.push(await writeDoc(c, req.user, op.collection, op.id, op.data || {}, op.op))
        }
      }
      return out
    })
    return { results }
  })
}
