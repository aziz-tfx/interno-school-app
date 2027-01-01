// Erasing a person's data on their request — owner and administrator only.
// What exactly goes and stays: crm/erase.js.
//
//   GET  /api/crm/erase/search?q=            cards by phone or name, hidden ones too
//   POST /api/crm/erase/preview { cards }    what would go; changes nothing
//   POST /api/crm/erase { cards, confirm }   cannot be undone
//
// cards: [{ kind: contact | deal | student | account | request, id }]

import { tx } from '../../db.js'
import { findPeople, previewErase, erase, removeFiles, KINDS } from '../../crm/erase.js'
import { crmGuards } from './guard.js'

const cards = {
  type: 'array', minItems: 1, maxItems: 50,
  items: { type: 'object', required: ['kind', 'id'], properties: { kind: { type: 'string', enum: KINDS }, id: { type: 'string', maxLength: 200 } } },
}

export default async function crmEraseRoutes(app, { pool, config }) {
  const { owner } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId

  app.get('/api/crm/erase/search', owner, async (req) => ({ items: await findPeople(pool, T(req), req.query.q) }))

  app.post('/api/crm/erase/preview', { ...owner, schema: { body: { type: 'object', required: ['cards'], properties: { cards } } } },
    async (req) => previewErase(pool, T(req), req.body.cards))

  app.post('/api/crm/erase', {
    ...owner, schema: { body: { type: 'object', required: ['cards', 'confirm'], properties: { cards, confirm: { type: 'boolean', const: true } } } },
  }, async (req) => {
    const { result, files } = await tx(pool, (db) => erase(db, T(req), req.body.cards, req.user))
    const filesLeft = await removeFiles(config.filesDir, T(req), files)
    if (filesLeft.length) req.log.error({ files: filesLeft }, 'erased files are still on the disk')
    return { ...result, filesLeft: filesLeft.length }
  })
}
