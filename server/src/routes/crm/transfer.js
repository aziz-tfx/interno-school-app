// «Настройки CRM → Переход с amoCRM» (docs/ТЗ_CRM.md, section 16). Owner and
// administrator only. Nothing here writes to amoCRM or switches integrations.
//
//   GET  /api/crm/transfer                     where the school works, the run in progress, last results, doubles left
//   PUT  /api/crm/transfer/mode                { mode: amo | pilot | crm, branches }
//   POST /api/crm/transfer/runs                { kind: check | import, whole }
//   POST /api/crm/transfer/runs/:id/cancel
//   GET  /api/crm/transfer/runs/:id/items?kind=&offset=
//   GET  /api/crm/transfer/runs/:id/export     every difference as a file
//   GET  /api/crm/transfer/doubles             contacts and open deals to put together
//   POST /api/crm/transfer/doubles             { contacts: true } | { leads: 'all' | [{ id, ids }] }
//   GET  /api/crm/transfer/daily               14 days: requests in amoCRM and in the CRM
//   GET  /api/crm/transfer/rollback?from=      deals to carry back into amoCRM by hand

import { tx } from '../../db.js'
import { badRequest, notFound } from '../../lib/errors.js'
import { audit } from '../../lib/audit.js'
import { csvTime, sendCsv } from '../../lib/csv.js'
import { DATE_RE, isUuid } from '../../crm/leadQuery.js'
import { setRule } from '../../crm/rules.js'
import { KINDS } from '../../crm/transfer/check.js'
import { contactDoubles, leadDoubles, mergeAllLeads, mergeLeads, mergeSameContacts } from '../../crm/transfer/doubles.js'
import { lastImportAt, MODES, transferMode } from '../../crm/transfer/mode.js'
import { cancelRun, launch, mapRun, queueRun, schoolAmo } from '../../crm/transfer/runs.js'
import { dailyComparison, rollbackRows } from '../../crm/transfer/watchdays.js'
import { crmGuards } from './guard.js'

const PAGE = 100
const SHOW = 200 // groups of doubles on the page; «all» takes every one
const MODE_NAMES = { amo: 'работаем в amoCRM', pilot: 'пилот: часть филиалов в CRM', crm: 'работаем в CRM' }
const KIND_NAMES = {
  user_unknown: 'Менеджер amoCRM без сотрудника', lead_missing: 'Сделки нет в CRM', lead_stage: 'Разный этап', lead_owner: 'Разный ответственный',
  lead_gone: 'Сделки больше нет в amoCRM', lead_deleted: 'Удалена в CRM, открыта в amoCRM', lead_no_phone: 'Сделка без телефона', contact_missing: 'Контакта нет в CRM',
  task_missing: 'Задачи нет в CRM', task_differs: 'Задача отличается', task_closed: 'Задача закрыта в amoCRM',
  pay_no_student: 'Доплаты: ученик не найден по телефону', pay_several: 'Доплаты: по телефону несколько должников', pay_no_debt: 'Доплаты: ученик ничего не должен',
  pay_sum: 'Доплаты: другая сумма', pay_no_deal: 'Доплаты: должник без сделки в amoCRM',
}

export default async function crmTransferRoutes(app, { pool, launchTransfer = launch }) {
  const { owner } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId
  const runOf = async (req) => {
    if (!isUuid(req.params.id)) throw notFound('Проверка не найдена')
    const { rows: [run] } = await pool.query('SELECT * FROM crm_transfer_runs WHERE id = $1 AND tenant_id = $2', [req.params.id, T(req)])
    if (!run) throw notFound('Проверка не найдена')
    return run
  }

  app.get('/api/crm/transfer', owner, async (req) => {
    const last = async (kind) => mapRun((await pool.query(
      `SELECT * FROM crm_transfer_runs WHERE tenant_id = $1 AND kind = $2 AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 1`, [T(req), kind])).rows[0])
    const done = async (kind) => mapRun((await pool.query(
      `SELECT * FROM crm_transfer_runs WHERE tenant_id = $1 AND kind = $2 AND status = 'done' ORDER BY created_at DESC LIMIT 1`, [T(req), kind])).rows[0])
    const [mode, amo, check, checked, imported, importAt, { rows: branches }] = await Promise.all([
      transferMode(pool, T(req)), schoolAmo(T(req)), last('check'), done('check'), last('import'), lastImportAt(pool, T(req)),
      pool.query(`SELECT id, data->>'name' AS name FROM branches WHERE tenant_id = $1 ORDER BY data->>'name'`, [T(req)]),
    ])
    return {
      ...mode, branchList: branches, subdomain: amo.subdomain || null, connected: !!(amo.subdomain && amo.accessToken),
      active: [check, imported].find(r => r && ['queued', 'running'].includes(r.status)) || null,
      check, checked, import: imported, lastImportAt: importAt,
    }
  })

  app.put('/api/crm/transfer/mode', {
    ...owner,
    schema: { body: { type: 'object', required: ['mode'], properties: { mode: { enum: MODES }, branches: { type: 'array', maxItems: 100, items: { type: 'string', maxLength: 100 } } } } },
  }, async (req) => {
    const { mode } = req.body
    const branches = mode === 'pilot' ? [...new Set(req.body.branches || [])] : []
    if (mode === 'pilot') {
      const { rows } = await pool.query('SELECT id FROM branches WHERE tenant_id = $1 AND id = ANY($2::text[])', [T(req), branches])
      if (!branches.length || rows.length !== branches.length) throw badRequest('Выберите филиалы, которые работают в CRM')
    }
    const before = await transferMode(pool, T(req))
    // «since» is the day of the switch: the way back is counted from it
    const since = mode === 'amo' ? null : mode === before.mode ? before.since : new Date().toISOString()
    await tx(pool, async (db) => {
      await setRule(db, T(req), 'transfer', mode !== 'amo', { mode, branches, since }, req.user.employeeId)
      await audit(db, T(req), req.user, { action: 'update', collection: 'crm_settings', documentId: 'transfer', before, after: { mode, branches }, description: `Переход с amoCRM: ${MODE_NAMES[mode]}` })
    })
    return transferMode(pool, T(req))
  })

  app.post('/api/crm/transfer/runs', {
    ...owner,
    schema: { body: { type: 'object', required: ['kind'], properties: { kind: { enum: ['check', 'import'] }, whole: { type: 'boolean' } } } },
  }, async (req, reply) => {
    const run = await queueRun(pool, T(req), { ...req.body, userId: req.user.employeeId })
    if (run.kind === 'import') {
      await audit(pool, T(req), req.user, { action: 'update', collection: 'crm_leads', description: `Запущен перенос из amoCRM${run.whole ? ' (всё заново)' : ''}` })
    }
    launchTransfer(run, req.log)
    return reply.code(201).send(mapRun(run))
  })

  app.post('/api/crm/transfer/runs/:id/cancel', owner, async (req) => {
    const run = await runOf(req)
    return { ok: await cancelRun(pool, T(req), run.id) }
  })

  app.get('/api/crm/transfer/runs/:id/items', owner, async (req) => {
    const run = await runOf(req)
    if (!KINDS.includes(req.query.kind)) throw badRequest('Неизвестный список')
    const offset = Math.max(0, Math.trunc(Number(req.query.offset)) || 0)
    const { rows } = await pool.query(
      `SELECT i.*, l.deleted_at IS NULL AND l.id IS NOT NULL AS alive FROM crm_transfer_items i LEFT JOIN crm_leads l ON l.id = i.lead_id
        WHERE i.run_id = $1 AND i.kind = $2 ORDER BY i.id LIMIT ${PAGE} OFFSET $3`, [run.id, req.query.kind, offset])
    return {
      total: run.result?.counts?.[req.query.kind] || 0,
      items: rows.map(r => ({
        id: r.id, name: r.name, amoLead: r.amo_lead, amoContact: r.amo_contact, leadId: r.alive ? r.lead_id : null,
        studentId: r.student_id, inAmo: r.in_amo, inCrm: r.in_crm, side: r.side,
      })),
    }
  })

  app.get('/api/crm/transfer/runs/:id/export', owner, async (req, reply) => {
    const run = await runOf(req)
    const [{ subdomain }, { rows }] = await Promise.all([
      schoolAmo(T(req)), pool.query('SELECT * FROM crm_transfer_items WHERE run_id = $1 ORDER BY id', [run.id])])
    rows.sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || a.id - b.id)
    await audit(pool, T(req), req.user, { action: 'update', collection: 'crm_leads', description: `Выгрузка расхождений с amoCRM: ${rows.length}` })
    const LATER = { amo: 'позже изменено в amoCRM', crm: 'изменено в CRM', done: 'в CRM выполнена' }
    return sendCsv(reply, 'amocrm-crm', [
      ['Расхождение', 'Клиент', 'В amoCRM', 'В CRM', 'Примечание', 'Ссылка amoCRM', `Проверка ${csvTime(run.started_at)}`],
      ...rows.map(r => [
        KIND_NAMES[r.kind], r.name, r.in_amo, r.in_crm, LATER[r.side],
        r.amo_lead ? `https://${subdomain}.amocrm.ru/leads/detail/${r.amo_lead}` : r.amo_contact ? `https://${subdomain}.amocrm.ru/contacts/detail/${r.amo_contact}` : '', '',
      ]),
    ])
  })

  app.get('/api/crm/transfer/doubles', owner, async (req) => {
    const [contacts, leads] = await Promise.all([contactDoubles(pool, T(req)), leadDoubles(pool, T(req))])
    return {
      contacts: { total: contacts.length, same: contacts.filter(g => g.same).length, groups: contacts.filter(g => !g.same).slice(0, SHOW) },
      leads: { total: leads.length, auto: leads.filter(g => !g.byHand).length, groups: [...leads.filter(g => g.byHand), ...leads.filter(g => !g.byHand)].slice(0, SHOW) },
    }
  })

  app.post('/api/crm/transfer/doubles', {
    ...owner,
    schema: {
      body: {
        type: 'object',
        properties: {
          contacts: { const: true },
          leads: {
            anyOf: [{ const: 'all' }, {
              type: 'array', minItems: 1, maxItems: 200,
              items: { type: 'object', required: ['id', 'ids'], properties: { id: { type: 'string' }, ids: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'string' } } } },
            }],
          },
        },
      },
    },
  }, async (req) => {
    const { contacts, leads } = req.body
    if (!contacts === !leads) throw badRequest('Выберите, что объединить')
    return tx(pool, async (db) => {
      let folded = 0
      let left = 0
      if (contacts) ({ folded, left } = await mergeSameContacts(db, T(req), req.user.employeeId))
      else if (leads === 'all') ({ folded, left } = await mergeAllLeads(db, T(req), req.user.employeeId))
      else {
        for (const g of leads) {
          if (![g.id, ...g.ids].every(isUuid)) throw badRequest('Неверный id сделки')
          folded += await mergeLeads(db, T(req), g.id, [...new Set(g.ids)], req.user.employeeId)
        }
      }
      if (folded) {
        await audit(db, T(req), req.user, {
          action: 'update', collection: contacts ? 'crm_contacts' : 'crm_leads', description: contacts ? `Объединены одинаковые контакты: ${folded}` : `Объединены повторные сделки: ${folded}`,
        })
      }
      return { folded, left }
    })
  })

  app.get('/api/crm/transfer/daily', owner, async (req) => dailyComparison(pool, T(req)))

  app.get('/api/crm/transfer/rollback', owner, async (req, reply) => {
    const { since } = await transferMode(pool, T(req))
    if (req.query.from && !DATE_RE.test(req.query.from)) throw badRequest('from: YYYY-MM-DD')
    const from = req.query.from ? new Date(`${req.query.from}T00:00:00+05:00`) : since && new Date(since)
    if (!from || Number.isNaN(from.getTime())) throw badRequest('Укажите, с какого дня выгрузить сделки')
    const rows = await rollbackRows(pool, T(req), from, (await schoolAmo(T(req))).subdomain)
    await audit(pool, T(req), req.user, { action: 'update', collection: 'crm_leads', description: `Выгрузка сделок для возврата в amoCRM: ${rows.length - 1}` })
    return sendCsv(reply, 'vozvrat-v-amocrm', rows)
  })
}
