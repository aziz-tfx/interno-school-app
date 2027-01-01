// CRM set-up:
//
//   GET   /api/crm/settings                 switches + what this person may do
//   PATCH /api/crm/settings                 { autoStages, access, dedupe, nextTask, stageFields, paymentPlans }   (owner, admin)
//   The automation rules: automation.js
//   GET   /api/crm/mapping                  current stages and the suggested mapping
//   POST  /api/crm/mapping                  apply it
//   GET   /api/crm/loss-reasons, POST, PATCH/DELETE /api/crm/loss-reasons/:id
//   GET   /api/crm/reports/sales-check?from=&to=   CRM sales against «Финансы»

import { tx } from '../../db.js'
import { notFound, badRequest, HttpError } from '../../lib/errors.js'
import { audit } from '../../lib/audit.js'
import { isUuid, DATE_RE } from '../../crm/leadQuery.js'
import { loadRules, setRule } from '../../crm/rules.js'
import { mappingState, applyMapping } from '../../crm/stages.js'
import { POSTPAY_STAGES, releasePostpay } from '../../crm/plans.js'
import { codedPipeline, salesCheck } from '../../crm/sales.js'
import { listReasons, mapReason } from '../../crm/lossReasons.js'
import { workHours } from '../../crm/rules.js'
import { automationView } from './automation.js'
import { crmGuards } from './guard.js'

const SWITCHES = { autoStages: 'auto_stages', access: 'access', dedupe: 'dedupe', nextTask: 'next_task', stageFields: 'stage_fields', paymentPlans: 'payment_plans' }
const LABELS = {
  paymentPlans: 'графики доплат', nextTask: 'обязательная следующая задача', stageFields: 'обязательные поля этапов',
  autoStages: '«Бронь» и «Успешно» ставит система', access: 'права по филиалам и менеджерам', dedupe: 'одна открытая сделка на клиента',
}

export default async function crmSettingsRoutes(app, { pool }) {
  const { crm, owner, reasons } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId

  const view = (rules, scope) => ({
    autoStages: rules.auto_stages.enabled, autoStagesSince: rules.auto_stages.params.since || null,
    access: rules.access.enabled, dedupe: rules.dedupe.enabled,
    nextTask: rules.next_task.enabled, stageFields: rules.stage_fields.enabled,
    paymentPlans: rules.payment_plans.enabled, paymentPlansSince: rules.payment_plans.params.since || null,
    automation: automationView(rules), workHours: workHours(rules),
    can: {
      write: !scope.readOnly, assign: scope.canAssign, configure: scope.canConfigure, editReasons: scope.canEditReasons,
      export: scope.canExport, delete: scope.canDelete, seeMoney: !scope.hideMoney,
      chat: scope.canChat, calls: scope.canCalls, templates: scope.canEditTemplates,
    },
  })

  app.get('/api/crm/settings', crm, async (req) => view(req.crm.rules, req.crm.scope))

  app.patch('/api/crm/settings', {
    ...owner,
    schema: { body: { type: 'object', properties: Object.fromEntries(Object.keys(SWITCHES).map(k => [k, { type: 'boolean' }])) } },
  }, async (req) => {
    const tenantId = T(req)
    await tx(pool, async (db) => {
      const rules = await loadRules(db, tenantId)
      for (const [name, key] of Object.entries(SWITCHES)) {
        const on = req.body?.[name]
        if (on === undefined || on === rules[key].enabled) continue
        let params = rules[key].params
        if (key === 'auto_stages' && on) {
          const pipeline = await codedPipeline(db, tenantId, 'sales')
          if (!pipeline?.stages.booking || !pipeline.stages.won) throw badRequest('Сначала примените новые этапы воронок')
          params = { since: new Date().toISOString() }
        }
        if (key === 'payment_plans' && on) {
          const pipeline = await codedPipeline(db, tenantId, 'postpay')
          if (!pipeline || POSTPAY_STAGES.some(c => !pipeline.stages[c])) throw badRequest('Сначала примените новые этапы воронок')
          params = { since: new Date().toISOString() }
        }
        await setRule(db, tenantId, key, on, params, req.user.employeeId)
        // Old debts get their schedules through the queue (the trial run: GET /api/crm/payments/transfer)
        if (key === 'payment_plans' && on) {
          await db.query(
            `INSERT INTO outbox_events (tenant_id, topic, entity_id)
             SELECT s.tenant_id, 'student.money', s.id FROM students s
              WHERE s.tenant_id = $1 AND coalesce(s.status, '') <> 'archived' AND safe_numeric(s.data->>'totalCoursePrice') > 0
                AND EXISTS (SELECT 1 FROM payments p WHERE p.student_id = s.id AND p.type = 'income')`, [tenantId])
        }
        if (key === 'payment_plans' && !on) await releasePostpay(db, tenantId)
        if (key === 'auto_stages' && on) {
          // Payments of deals it already holds may have changed while it was off
          await db.query(
            `INSERT INTO outbox_events (tenant_id, topic, entity_id)
             SELECT DISTINCT tenant_id, 'student.money', student_id FROM crm_leads
              WHERE tenant_id = $1 AND stage_by_system AND student_id IS NOT NULL AND deleted_at IS NULL`, [tenantId])
        }
        await audit(db, tenantId, req.user, {
          action: 'update', collection: 'crm_rules', documentId: key, before: { enabled: !on }, after: { enabled: on },
          description: `CRM: ${on ? 'включено' : 'выключено'} — ${LABELS[name]}`,
        })
      }
    })
    return view(await loadRules(pool, tenantId), req.crm.scope)
  })

  // ─── Funnels: from what there is to the three standard ones ────────────

  app.get('/api/crm/mapping', owner, async (req) => mappingState(pool, T(req)))

  app.post('/api/crm/mapping', {
    ...owner,
    schema: {
      body: {
        type: 'object',
        required: ['sales', 'postpay', 'return'],
        properties: Object.fromEntries(['sales', 'postpay', 'return'].map(f => [f, {
          type: 'object',
          properties: { pipelineId: { type: ['string', 'null'] }, stages: { type: 'object', additionalProperties: { type: 'string' } } },
        }])),
      },
    },
  }, async (req) => {
    for (const f of Object.values(req.body)) if (f.pipelineId && !isUuid(f.pipelineId)) throw badRequest('pipelineId: неверный id')
    const summary = await tx(pool, async (db) => {
      const before = await mappingState(db, T(req))
      const done = await applyMapping(db, T(req), req.body)
      await audit(db, T(req), req.user, {
        action: 'update', collection: 'crm_pipelines',
        before: { pipelines: before.pipelines }, after: { plan: req.body, ...done },
        description: `CRM: применены этапы воронок, перенесено сделок: ${done.movedLeads}`,
      })
      return done
    })
    return { ...summary, state: await mappingState(pool, T(req)) }
  })

  // ─── Loss reasons ──────────────────────────────────────────────────────

  const reasonSchema = (required = []) => ({
    body: {
      type: 'object',
      required,
      properties: {
        nameRu: { type: 'string', minLength: 1, maxLength: 200 }, nameUz: { type: 'string', maxLength: 200 },
        returnable: { type: 'boolean' }, returnAfterDays: { type: ['integer', 'null'], minimum: 0, maximum: 3650 },
        needsComment: { type: 'boolean' }, sort: { type: 'integer' },
      },
    },
  })
  const unique = (err) => { throw err.code === '23505' ? new HttpError(409, 'Такая причина уже есть') : err }
  const oneReason = (req) => { if (!isUuid(req.params.id)) throw notFound('Причина не найдена'); return req.params.id }
  const reasonAudit = (req, action, r, description) =>
    audit(pool, T(req), req.user, { action, collection: 'crm_loss_reasons', documentId: r.id, after: mapReason(r), description })

  app.get('/api/crm/loss-reasons', crm, async (req) => listReasons(pool, T(req)))

  app.post('/api/crm/loss-reasons', { ...reasons, schema: reasonSchema(['nameRu']) }, async (req, reply) => {
    const { nameRu, nameUz = '', returnable = true, returnAfterDays = null, needsComment = false } = req.body
    await listReasons(pool, T(req)) // the standard list comes first
    // an archived one with this name comes back
    const { rows: [r] } = await pool.query(
      `INSERT INTO crm_loss_reasons (tenant_id, name_ru, name_uz, returnable, return_after_days, needs_comment, sort)
       SELECT $1, $2, $3, $4, $5, $6, coalesce(max(sort) + 1, 0) FROM crm_loss_reasons WHERE tenant_id = $1
       ON CONFLICT (tenant_id, name_ru) DO UPDATE SET archived = false, name_uz = EXCLUDED.name_uz, returnable = EXCLUDED.returnable,
         return_after_days = EXCLUDED.return_after_days, needs_comment = EXCLUDED.needs_comment
         WHERE crm_loss_reasons.archived
       RETURNING *`, [T(req), nameRu.trim(), nameUz.trim(), returnable, returnAfterDays, needsComment])
    if (!r) throw new HttpError(409, 'Такая причина уже есть')
    await reasonAudit(req, 'create', r, `CRM: добавлена причина отказа «${r.name_ru}»`)
    return reply.code(201).send(mapReason(r))
  })

  app.patch('/api/crm/loss-reasons/:id', { ...reasons, schema: reasonSchema() }, async (req) => {
    const b = req.body || {}
    if (b.returnable) {
      const { rows: [never] } = await pool.query(`SELECT 1 FROM crm_loss_reasons WHERE id = $1 AND tenant_id = $2 AND code = 'never'`, [oneReason(req), T(req)])
      if (never) throw badRequest('Клиентов, которые просили не беспокоить, возвращать нельзя')
    }
    const { rows: [r] } = await pool.query(
      `UPDATE crm_loss_reasons SET name_ru = coalesce($3, name_ru), name_uz = coalesce($4, name_uz), returnable = coalesce($5, returnable),
         return_after_days = CASE WHEN $6 THEN $7 ELSE return_after_days END, needs_comment = coalesce($8, needs_comment), sort = coalesce($9, sort)
        WHERE id = $1 AND tenant_id = $2 RETURNING *`,
      [oneReason(req), T(req), b.nameRu?.trim() || null, b.nameUz?.trim() ?? null, b.returnable ?? null,
       b.returnAfterDays !== undefined, b.returnAfterDays ?? null, b.needsComment ?? null, b.sort ?? null]).catch(unique)
    if (!r) throw notFound('Причина не найдена')
    await reasonAudit(req, 'update', r, `CRM: изменена причина отказа «${r.name_ru}»`)
    return mapReason(r)
  })

  // Closed deals keep referring to it, so it is only hidden from the list
  app.delete('/api/crm/loss-reasons/:id', reasons, async (req) => {
    const { rows: [r] } = await pool.query(
      'UPDATE crm_loss_reasons SET archived = true WHERE id = $1 AND tenant_id = $2 RETURNING *', [oneReason(req), T(req)])
    if (!r) throw notFound('Причина не найдена')
    await reasonAudit(req, 'delete', r, `CRM: убрана причина отказа «${r.name_ru}»`)
    return { ok: true }
  })

  // ─── CRM sales against «Финансы» ───────────────────────────────────────

  app.get('/api/crm/reports/sales-check', owner, async (req) => {
    const { from, to } = req.query
    if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '')) throw badRequest('from/to: YYYY-MM-DD')
    return salesCheck(pool, T(req), { from, to })
  })
}
