// CRM business logic, shared by the HTTP routes, inbound channels (landing,
// Telegram, telephony — next stage) and the amoCRM import.
//
// All functions take a pg client/pool as `db` and a tenantId; callers own
// the transaction.

import { normalizePhone, normalizePhones } from '../lib/phone.js'
import { notFound, badRequest, forbidden, HttpError } from '../lib/errors.js'
import { audit } from '../lib/audit.js'
import { SYSTEM_SCOPE, assertLeadPatch } from './access.js'
import { loadRules } from './rules.js'
import { enqueue } from './events.js'
import { resolveReason } from './lossReasons.js'
import { missingStageFields } from '../../shared/stageFields.js'
import { afterActivity } from './touch.js'
import { adoptCalls, callsToLead } from './calls.js'
import { distribute } from './distribution.js'
import { bringBack, cameBackAlone } from './returns.js'

export const DEFAULT_STAGES = [
  { name: 'Неразобранное', color: '#94a3b8', kind: 'open', isInbox: true },
  { name: 'Новая заявка', color: '#3b82f6', kind: 'open' },
  { name: 'Связались', color: '#06b6d4', kind: 'open' },
  { name: 'Записан на пробный урок', color: '#8b5cf6', kind: 'open' },
  { name: 'Пришёл на пробный', color: '#f59e0b', kind: 'open' },
  { name: 'Успешно реализовано', color: '#10b981', kind: 'won' },
  { name: 'Закрыто и не реализовано', color: '#ef4444', kind: 'lost' },
]

// Foreign keys alone would happily link a lead to another school's contact
// or employee — every id coming from a request is checked against the tenant.
const REF_TABLES = {
  responsibleId: 'employees', assigneeId: 'employees', studentId: 'students',
  paymentId: 'payments', contactId: 'crm_contacts', leadId: 'crm_leads',
}

export async function assertRefs(db, tenantId, input) {
  for (const [key, table] of Object.entries(REF_TABLES)) {
    const id = input[key]
    if (id === undefined || id === null || id === '') continue
    const { rows } = await db.query(`SELECT 1 FROM ${table} WHERE id::text = $1 AND tenant_id = $2`, [String(id), tenantId])
    if (!rows[0]) throw badRequest(`${key}: запись не найдена`)
  }
}

// ─── Row mappers (snake_case rows → camelCase API objects) ──────────────

export const mapStage = (r) => ({
  id: r.id, pipelineId: r.pipeline_id, name: r.name, color: r.color, sort: r.sort,
  kind: r.kind, isInbox: r.is_inbox, code: r.code,
})

export const mapContact = (r) => ({
  id: r.id, name: r.name, phones: r.phones, email: r.email, instagram: r.instagram,
  telegramId: r.telegram_id, telegramUsername: r.telegram_username, studentId: r.student_id,
  responsibleId: r.responsible_id, source: r.source, custom: r.custom,
  createdAt: r.created_at, updatedAt: r.updated_at,
})

export const mapLead = (r) => ({
  id: r.id, title: r.title, contactId: r.contact_id, pipelineId: r.pipeline_id, stageId: r.stage_id,
  responsibleId: r.responsible_id, source: r.source, branchId: r.branch_id, courseId: r.course_id,
  format: r.format, language: r.language, amount: r.amount, tags: r.tags, custom: r.custom, lossReason: r.loss_reason, lossReasonId: r.loss_reason_id,
  parentLeadId: r.parent_lead_id, originSource: r.origin_source, stageBySystem: r.stage_by_system, saleState: r.sale_state,
  studentId: r.student_id, paymentId: r.payment_id,
  stageChangedAt: r.stage_changed_at, closedAt: r.closed_at, firstResponseAt: r.first_response_at,
  firstResponseMin: r.first_response_min, assignedAt: r.assigned_at, returnOn: r.return_on,
  lastActivityAt: r.last_activity_at, createdBy: r.created_by, createdAt: r.created_at, updatedAt: r.updated_at,
  ...(r.contact_name !== undefined && { contact: { name: r.contact_name, phones: r.contact_phones } }),
  ...(r.next_task_at !== undefined && { nextTaskAt: r.next_task_at }),
  ...(r.next_task_text !== undefined && { nextTaskText: r.next_task_text }),
})

export const mapActivity = (r) => ({
  id: r.id, leadId: r.lead_id, contactId: r.contact_id, type: r.type, direction: r.direction,
  channel: r.channel, authorId: r.author_id, body: r.body, meta: r.meta, createdAt: r.created_at,
  ...(r.message_id && { messageId: r.message_id, conversationId: r.conversation_id, attachments: r.attachments, unsent: !!r.unsent_at }),
})

/** The timeline (alias a). The text of a chat message stays with the message: unsent there, it is gone here. */
export const ACTIVITIES = {
  fields: `a.id, a.tenant_id, a.lead_id, a.contact_id, a.type, a.direction, a.channel, a.author_id, a.meta, a.created_at, a.message_id,
    coalesce(a.body, xm.body) AS body, xm.conversation_id, xm.attachments, xm.deleted_at AS unsent_at`,
  from: 'crm_activities a LEFT JOIN crm_messages xm ON xm.id = a.message_id',
}

export const mapTask = (r) => ({
  id: r.id, leadId: r.lead_id, contactId: r.contact_id, assigneeId: r.assignee_id, text: r.text,
  dueAt: r.due_at, doneAt: r.done_at, result: r.result, createdBy: r.created_by,
  createdAt: r.created_at, updatedAt: r.updated_at,
  // closing it leaves an open deal without a plan → ask what comes next
  ...(r.needs_next !== undefined && { needsNext: r.needs_next }),
})

/** SQL: task `t` is the only open one of an open deal (`visible`: a condition on that deal, alias nl). */
export const NOT_POSTPAY = (l) => `(${l}.sale_state->>'kind') IS DISTINCT FROM 'postpay'` // those get their tasks from the schedule
/** Deals the system put into «Возврат лидов» are not requests waiting for an answer. */
export const NOT_RETURN = (l) => `(${l}.parent_lead_id IS NULL OR NOT EXISTS (SELECT 1 FROM crm_pipelines rp WHERE rp.id = ${l}.pipeline_id AND rp.code = 'return'))`
export const needsNext = (visible = 'true') => `(t.done_at IS NULL AND EXISTS (
  SELECT 1 FROM crm_leads nl JOIN crm_stages ns ON ns.id = nl.stage_id
   WHERE nl.id = t.lead_id AND nl.deleted_at IS NULL AND ns.kind = 'open' AND ${NOT_POSTPAY('nl')} AND ${visible})
  AND NOT EXISTS (SELECT 1 FROM crm_tasks nt WHERE nt.lead_id = t.lead_id AND nt.done_at IS NULL AND nt.id <> t.id))`

// ─── Pipelines ───────────────────────────────────────────────────────────

export async function listPipelines(db, tenantId) {
  const { rows: pipes } = await db.query(
    'SELECT * FROM crm_pipelines WHERE tenant_id = $1 AND NOT archived ORDER BY sort, created_at', [tenantId]
  )
  const { rows: stages } = await db.query(
    'SELECT * FROM crm_stages WHERE tenant_id = $1 ORDER BY sort, created_at', [tenantId]
  )
  return pipes.map(p => ({
    id: p.id, name: p.name, code: p.code, sort: p.sort, isDefault: p.is_default,
    stages: stages.filter(s => s.pipeline_id === p.id && !s.merged_into).map(mapStage),
    // folded into other stages by the mapping: only their names, for the timeline
    mergedStages: stages.filter(s => s.pipeline_id === p.id && s.merged_into).map(s => ({ id: s.id, name: s.name })),
  }))
}

export async function createPipeline(db, tenantId, { name, stages = DEFAULT_STAGES, isDefault, amoId = null }) {
  if (!name) throw badRequest('Укажите название воронки')
  const { rows: [{ n }] } = await db.query('SELECT count(*)::int AS n FROM crm_pipelines WHERE tenant_id = $1', [tenantId])
  const makeDefault = isDefault ?? n === 0 // the first pipeline is the default one
  if (makeDefault) await db.query('UPDATE crm_pipelines SET is_default = false WHERE tenant_id = $1', [tenantId])
  const { rows: [p] } = await db.query(
    `INSERT INTO crm_pipelines (tenant_id, name, sort, is_default, amo_id) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [tenantId, name, n, makeDefault, amoId]
  )
  for (const [i, s] of stages.entries()) await addStage(db, tenantId, p.id, { ...s, sort: s.sort ?? i })
  return p
}

export async function addStage(db, tenantId, pipelineId, { name, color = null, kind = 'open', isInbox = false, sort, amoId = null }) {
  if (!name) throw badRequest('Укажите название этапа')
  if (!['open', 'won', 'lost'].includes(kind)) throw badRequest('kind: open | won | lost')
  const { rows: [s] } = await db.query(
    `INSERT INTO crm_stages (tenant_id, pipeline_id, name, color, kind, is_inbox, sort, amo_id)
     SELECT $1, id, $3, $4, $5, $6,
            coalesce($7, (SELECT coalesce(max(sort) + 1, 0) FROM crm_stages WHERE pipeline_id = $2)), $8
       FROM crm_pipelines WHERE id = $2 AND tenant_id = $1
     RETURNING *`,
    [tenantId, pipelineId, name, color, kind, isInbox, sort ?? null, amoId]
  )
  if (!s) throw notFound('Воронка не найдена')
  return mapStage(s)
}

async function defaultPipeline(db, tenantId) {
  const { rows } = await db.query(
    `SELECT * FROM crm_pipelines WHERE tenant_id = $1 AND NOT archived ORDER BY is_default DESC, sort LIMIT 1`, [tenantId]
  )
  if (rows[0]) return rows[0]
  // Brand-new school: the CRM works out of the box with the standard funnel.
  return createPipeline(db, tenantId, { name: 'Продажи' })
}

async function getStage(db, tenantId, stageId) {
  const { rows } = await db.query(
    `SELECT s.*, p.code AS pipeline_code FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id
      WHERE s.id::text = $1 AND s.tenant_id = $2 AND s.merged_into IS NULL`, [String(stageId), tenantId])
  if (!rows[0]) throw badRequest('Этап не найден')
  return rows[0]
}

/** First stage new leads land in: the inbox if the pipeline has one. */
async function entryStage(db, pipelineId) {
  const { rows } = await db.query(
    `SELECT * FROM crm_stages WHERE pipeline_id = $1 AND kind = 'open' AND merged_into IS NULL ORDER BY is_inbox DESC, sort LIMIT 1`, [pipelineId]
  )
  if (!rows[0]) throw badRequest('В воронке нет открытых этапов')
  return rows[0]
}

/** Held until the end of the caller's transaction. */
const lock = (db, key) => db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key])

// ─── Contacts ────────────────────────────────────────────────────────────

export async function findContactByPhone(db, tenantId, phone) {
  const p = normalizePhone(phone)
  if (!p) return null
  const { rows } = await db.query(
    `SELECT * FROM crm_contacts WHERE tenant_id = $1 AND deleted_at IS NULL AND phones @> ARRAY[$2]
     ORDER BY created_at LIMIT 1`, [tenantId, p]
  )
  return rows[0] || null
}

export async function createContact(db, tenantId, input, authorId = null) {
  await assertRefs(db, tenantId, { studentId: input.studentId, responsibleId: input.responsibleId })
  const phones = normalizePhones([...(input.phones || []), input.phone])
  const { rows: [c] } = await db.query(
    `INSERT INTO crm_contacts (tenant_id, name, phones, email, instagram, telegram_id, telegram_username,
                               student_id, responsible_id, source, custom, amo_id, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
    [tenantId, (input.name || '').trim(), phones, input.email || null, input.instagram || null,
     input.telegramId || null, input.telegramUsername || null, input.studentId || null,
     input.responsibleId || null, input.source || null, input.custom || {}, input.amoId || null, authorId]
  )
  if (phones.length) await adoptCalls(db, tenantId, phones)
  return c
}

/**
 * Find a contact by any of its phones (or Telegram/Instagram id), else
 * create one. Missing details on an existing contact are filled in.
 */
export async function findOrCreateContact(db, tenantId, input, authorId = null) {
  const phones = normalizePhones([...(input.phones || []), input.phone])
  // Two requests at once (a double click on the landing) must meet in one
  // contact: the second waits until the first has saved it. Sorted, so two
  // transactions never wait for each other.
  for (const phone of [...phones].sort()) await lock(db, `crm-phone:${tenantId}:${phone}`)
  let existing = null
  if (phones.length) {
    const { rows } = await db.query(
      `SELECT * FROM crm_contacts WHERE tenant_id = $1 AND deleted_at IS NULL AND phones && $2
       ORDER BY created_at LIMIT 1`, [tenantId, phones]
    )
    existing = rows[0]
  }
  for (const [col, val] of [['telegram_id', input.telegramId], ['instagram', input.instagram]]) {
    if (existing || !val) continue
    const { rows } = await db.query(
      `SELECT * FROM crm_contacts WHERE tenant_id = $1 AND deleted_at IS NULL AND ${col} = $2 LIMIT 1`, [tenantId, String(val)]
    )
    existing = rows[0]
  }
  if (!existing) return { contact: await createContact(db, tenantId, input, authorId), created: true }

  const { rows: [c] } = await db.query(
    `UPDATE crm_contacts SET
       phones = (SELECT array_agg(DISTINCT p) FROM unnest(phones || $2::text[]) p),
       name = CASE WHEN name = '' THEN $3 ELSE name END,
       telegram_id = coalesce(telegram_id, $4),
       telegram_username = coalesce(telegram_username, $5),
       instagram = coalesce(instagram, $6),
       email = coalesce(email, $7)
     WHERE id = $1 RETURNING *`,
    [existing.id, phones, (input.name || '').trim(), input.telegramId || null,
     input.telegramUsername || null, input.instagram || null, input.email || null]
  )
  if (c.phones?.length > existing.phones.length) await adoptCalls(db, tenantId, phones)
  return { contact: c, created: false }
}

/**
 * Everything of the other contacts moves to `id`: deals, chats, timeline,
 * tasks, files; phones are combined and empty details filled in. The others
 * are soft-deleted (still in the database). Who may do it is the caller's check.
 */
export async function mergeContacts(db, tenantId, id, ids, authorId = null) {
  const { rows } = await db.query('SELECT * FROM crm_contacts WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL ORDER BY id FOR UPDATE', [tenantId, [id, ...ids]])
  const target = rows.find(c => c.id === id)
  const sources = ids.map(x => rows.find(c => c.id === x)).filter(Boolean)
  if (!target || sources.length !== ids.length) throw notFound('Контакт не найден')
  for (const table of ['crm_leads', 'crm_activities', 'crm_tasks', 'crm_files', 'crm_conversations', 'crm_calls']) {
    await db.query(`UPDATE ${table} SET contact_id = $1 WHERE contact_id = ANY($2::uuid[])`, [id, ids])
  }
  // free the unique telegram/instagram ids before the target takes them
  // merged_into: where an import from amoCRM finds them (crm/amoImport.js)
  await db.query('UPDATE crm_contacts SET deleted_at = coalesce(deleted_at, now()), merged_into = $2 WHERE id = ANY($1::uuid[]) OR merged_into = ANY($1::uuid[])', [ids, id])
  const pick = (key) => target[key] || sources.find(s => s[key])?.[key] || null
  const fields = Object.assign({}, ...sources.map(s => s.custom?.fields || {}), target.custom?.fields || {})
  const { rows: [c] } = await db.query(
    `UPDATE crm_contacts SET name = $2, phones = $3, email = $4, instagram = $5, telegram_id = $6,
       telegram_username = $7, student_id = $8, responsible_id = $9,
       custom = jsonb_set(custom, '{fields}', $10::jsonb)
     WHERE id = $1 RETURNING *`,
    [id, target.name || sources.find(s => s.name)?.name || '',
     normalizePhones([...target.phones, ...sources.flatMap(s => s.phones)]),
     pick('email'), pick('instagram'), pick('telegram_id'), pick('telegram_username'), pick('student_id'),
     pick('responsible_id'), fields]
  )
  await db.query(
    `INSERT INTO crm_activities (tenant_id, contact_id, type, author_id, body, meta)
     VALUES ($1, $2, 'system', $3, $4, $5)`,
    [tenantId, id, authorId, `Объединены контакты: ${sources.map(s => s.name || s.phones[0] || '—').join(', ')}`, { mergedIds: ids }]
  )
  return c
}

// ─── Activities ──────────────────────────────────────────────────────────

export async function addActivity(db, tenantId, { leadId = null, contactId = null, type, direction = null,
  channel = null, authorId = null, body = null, meta = {}, createdAt = null, amoKey = null, messageId = null }) {
  const { rows: [a] } = await db.query(
    `INSERT INTO crm_activities (tenant_id, lead_id, contact_id, type, direction, channel, author_id, body, meta, amo_key, created_at, message_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11, now()), $12)
     ON CONFLICT (tenant_id, amo_key) DO UPDATE SET body = EXCLUDED.body, meta = EXCLUDED.meta
     RETURNING *`,
    [tenantId, leadId, contactId, type, direction, channel, authorId, body, meta, amoKey, createdAt, messageId]
  )
  if (leadId) {
    await db.query('UPDATE crm_leads SET last_activity_at = greatest(coalesce(last_activity_at, $2), $2) WHERE id = $1', [leadId, a.created_at])
  }
  await afterActivity(db, tenantId, a) // the first answer and the rules that follow a call or a message
  return a
}

// ─── Leads ───────────────────────────────────────────────────────────────

/** `scope` limits it to the deals this person may see; the rest are "not found". */
export async function getLeadRow(db, tenantId, id, { forUpdate = false, scope = SYSTEM_SCOPE } = {}) {
  const params = [id, tenantId]
  const { rows } = await db.query(
    `SELECT l.* FROM crm_leads l WHERE l.id = $1 AND l.tenant_id = $2 AND l.deleted_at IS NULL
        AND ${scope.lead(params)} ${forUpdate ? 'FOR UPDATE' : ''}`, params)
  if (!rows[0]) throw notFound('Сделка не найдена')
  return rows[0]
}

const SYSTEM_STAGES = { won: 'Успешно реализовано', booking: 'Бронь' }

const POSTPAY_MOVES = 'В «Контроле постоплат» сделки двигает система: по графику и оплатам'

/** Stages of the sales funnel that follow the payments can't be set by hand. */
function assertManualStage(rules, stage) {
  if (rules.auto_stages.enabled && stage.pipeline_code === 'sales' && SYSTEM_STAGES[stage.code]) {
    throw badRequest(`На этап «${stage.name}» сделку переводит система по оплате и договору`)
  }
  // closing by hand is for deals left from amo; a deal with a schedule is stopped in updateLead
  if (rules.payment_plans.enabled && stage.pipeline_code === 'postpay' && stage.kind !== 'lost') {
    throw badRequest(POSTPAY_MOVES)
  }
}

const SOURCE_NAMES = {
  instagram: 'Instagram', instagram_comment: 'комментарий в Instagram', telegram: 'Telegram', landing: 'лендинг', call: 'звонок', manual: 'вручную',
}

async function openLead(db, tenantId, contactId, pipelineId, exceptId = null) {
  const { rows } = await db.query(
    `SELECT l.* FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
      WHERE l.tenant_id = $1 AND l.contact_id = $2 AND l.pipeline_id = $3 AND l.deleted_at IS NULL AND s.kind = 'open'
        AND l.id IS DISTINCT FROM $4::uuid
      ORDER BY l.last_activity_at DESC NULLS LAST, l.created_at DESC LIMIT 1 FOR UPDATE OF l`,
    [tenantId, contactId, pipelineId, exceptId])
  return rows[0] || null
}

/** A repeat request of a client whose deal is open: goes into that deal. */
async function appendRequest(db, tenantId, lead, input, authorId) {
  const { rows: [row] } = await db.query(
    `UPDATE crm_leads SET responsible_id = coalesce(responsible_id, $2), branch_id = coalesce(branch_id, $3), course_id = coalesce(course_id, $4),
       amount = CASE WHEN amount = 0 THEN $5 ELSE amount END,
       tags = (SELECT coalesce(array_agg(DISTINCT t), '{}') FROM unnest(tags || $6::text[]) t)
     WHERE id = $1 RETURNING *`,
    [lead.id, input.responsibleId || null, input.branchId || null, input.courseId || null, Number(input.amount) || 0, input.tags || []])
  await addActivity(db, tenantId, {
    leadId: lead.id, contactId: lead.contact_id, type: 'system', authorId,
    body: `Повторная заявка (${SOURCE_NAMES[input.source] || input.source || 'источник неизвестен'})${input.note ? `: ${input.note}` : ''}`,
    meta: { repeat: true, source: input.source || null, courseId: input.courseId || null, branchId: input.branchId || null, ...(input.custom?.utm && { utm: input.custom.utm }) },
  })
  return { ...row, existing: true }
}

/**
 * Create a lead. `contact` ({name, phone, telegramId…}) is matched against
 * existing contacts by phone, so a client writing again from another channel
 * doesn't become a second contact.
 *
 * With `dedupe` on, a contact with an open deal in this funnel gets no second
 * one: the request is added to it and that deal comes back with existing: true.
 * `scope` — whose request it is: people can't reach a colleague's client this way.
 */
export async function createLead(db, tenantId, input, authorId = null, { scope = SYSTEM_SCOPE, rules = null } = {}) {
  rules ||= await loadRules(db, tenantId)
  assertLeadPatch(scope, null, { responsibleId: input.responsibleId || undefined })
  await assertRefs(db, tenantId, { contactId: input.contactId, responsibleId: input.responsibleId })
  let contactId = input.contactId || null
  let isNew = false
  if (contactId) await assertContactVisible(db, tenantId, contactId, scope)
  if (!contactId && input.contact) {
    if (!scope.all) await assertNotTaken(db, tenantId, input.contact, scope)
    const found = await findOrCreateContact(db, tenantId, { source: input.source, ...input.contact }, authorId)
    contactId = found.contact.id
    isNew = found.created
  }

  let stage
  if (input.stageId) stage = await getStage(db, tenantId, input.stageId)
  else {
    const pipelineId = input.pipelineId || (await defaultPipeline(db, tenantId)).id
    stage = await entryStage(db, pipelineId)
  }
  if (input.pipelineId && input.pipelineId !== stage.pipeline_id) throw badRequest('Этап из другой воронки')
  assertManualStage(rules, stage)
  if (rules.dedupe.enabled && contactId && stage.kind === 'open') {
    await lock(db, `crm-deal:${contactId}:${stage.pipeline_id}`)
    const open = await openLead(db, tenantId, contactId, stage.pipeline_id)
    if (open) {
      await getLeadRow(db, tenantId, open.id, { scope }).catch(() => { throw takenError() })
      return appendRequest(db, tenantId, open, input, authorId)
    }
  }

  const title = input.title || input.contact?.name || 'Новая сделка'
  const custom = { ...(input.custom || {}) }
  if (input.fields) {
    const values = Object.fromEntries(Object.entries(await cleanFieldValues(db, tenantId, 'lead', input.fields)).filter(([, v]) => v !== null))
    custom.fields = { ...(custom.fields || {}), ...values }
  }
  const { rows: [lead] } = await db.query(
    `INSERT INTO crm_leads (tenant_id, title, contact_id, pipeline_id, stage_id, responsible_id, source,
                            branch_id, course_id, amount, tags, custom, created_by, closed_at, amo_id,
                            created_at, stage_changed_at, format, language, assigned_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
             CASE WHEN $14 THEN coalesce($16, now()) END, $15, coalesce($16, now()), coalesce($16, now()), $17, $18,
             CASE WHEN $6::text IS NOT NULL THEN now() END)
     RETURNING *`,
    [tenantId, title, contactId, stage.pipeline_id, stage.id, input.responsibleId || null, input.source || null,
     input.branchId || null, input.courseId || null, Number(input.amount) || 0, input.tags || [],
     custom, authorId, stage.kind !== 'open', input.amoId || null, input.createdAt || null, input.format || null, input.language || null]
  )
  // The funnel report counts entries into stages from these rows.
  await addActivity(db, tenantId, {
    leadId: lead.id, contactId, type: 'stage_change', authorId,
    meta: { from: null, to: stage.id }, createdAt: lead.created_at,
  })
  if (input.note) {
    await addActivity(db, tenantId, { leadId: lead.id, contactId, type: 'note', authorId, body: input.note })
  }
  if (isNew) await callsToLead(db, contactId, lead.id)
  return stage.kind === 'open' && !input.amoId ? newRequest(db, tenantId, lead, rules) : lead
}

/** The rules a new deal meets: the client's return, then who gets it. */
async function newRequest(db, tenantId, lead, rules) {
  const { rows: [p] } = await db.query('SELECT code FROM crm_pipelines WHERE id = $1', [lead.pipeline_id])
  if (p.code !== 'sales') return lead
  if (rules.return_leads.enabled) await cameBackAlone(db, tenantId, lead)
  if (rules.distribution.enabled && !lead.responsible_id) await distribute(db, tenantId, lead.id, rules)
  return rules.return_leads.enabled || rules.distribution.enabled ? getLeadRow(db, tenantId, lead.id) : lead
}

export const takenError = () => new HttpError(409, 'Клиент уже в работе у другого менеджера')

async function assertContactVisible(db, tenantId, id, scope) {
  if (scope.all) return
  const params = [String(id), tenantId]
  const { rows } = await db.query(`SELECT 1 FROM crm_contacts c WHERE c.id::text = $1 AND c.tenant_id = $2 AND ${scope.contact(params)}`, params)
  if (!rows[0]) throw badRequest('contactId: запись не найдена')
}

/** The phone belongs to a client this person doesn't see → taken. */
async function assertNotTaken(db, tenantId, contact, scope) {
  const phones = normalizePhones([...(contact.phones || []), contact.phone])
  if (!phones.length) return
  const params = [tenantId, phones]
  const { rows } = await db.query(
    `SELECT ${scope.contact(params)} AS visible FROM crm_contacts c
      WHERE c.tenant_id = $1 AND c.deleted_at IS NULL AND c.phones && $2::text[] ORDER BY c.created_at LIMIT 1`, params)
  if (rows[0] && !rows[0].visible) throw takenError()
}

// ─── Custom fields ───────────────────────────────────────────────────────

export const FIELD_TYPES = ['text', 'textarea', 'number', 'date', 'select', 'multiselect', 'checkbox', 'url']

export const mapField = (r) => ({
  id: r.id, entity: r.entity, key: r.key, label: r.label, type: r.type, options: r.options, sort: r.sort,
})

/**
 * Validate values for the school's custom fields ({ key: value }) and coerce
 * them to the field type. Empty values become null, which removes the value.
 */
export async function cleanFieldValues(db, tenantId, entity, values) {
  if (!values || typeof values !== 'object' || Array.isArray(values)) throw badRequest('fields: ожидается объект')
  const { rows } = await db.query('SELECT * FROM crm_fields WHERE tenant_id = $1 AND entity = $2', [tenantId, entity])
  const defs = Object.fromEntries(rows.map(r => [r.key, r]))
  const out = {}
  for (const [key, raw] of Object.entries(values)) {
    const def = defs[key]
    if (!def) throw badRequest(`Поле «${key}» не найдено`)
    const empty = raw === null || raw === undefined || raw === '' || (Array.isArray(raw) && !raw.length)
    if (empty) { out[key] = null; continue }
    let v
    switch (def.type) {
      case 'number':
        v = Number(String(raw).replace(/\s/g, '').replace(',', '.'))
        if (!Number.isFinite(v)) throw badRequest(`«${def.label}»: нужно число`)
        break
      case 'checkbox': v = raw === true || raw === 'true'; break
      case 'date':
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(raw))) throw badRequest(`«${def.label}»: дата YYYY-MM-DD`)
        v = String(raw)
        break
      case 'select':
        v = String(raw)
        if (def.options.length && !def.options.includes(v)) throw badRequest(`«${def.label}»: нет такого варианта`)
        break
      case 'multiselect':
        v = (Array.isArray(raw) ? raw : [raw]).map(String)
        if (def.options.length && v.some(x => !def.options.includes(x))) throw badRequest(`«${def.label}»: нет такого варианта`)
        break
      default:
        v = String(raw).trim().slice(0, 5000)
    }
    out[key] = v
  }
  return out
}

const LEAD_FIELDS = {
  title: 'title', responsibleId: 'responsible_id', source: 'source', branchId: 'branch_id',
  courseId: 'course_id', format: 'format', language: 'language', amount: 'amount', tags: 'tags', custom: 'custom', lossReason: 'loss_reason',
  contactId: 'contact_id', studentId: 'student_id', paymentId: 'payment_id', returnOn: 'return_on',
}

const FIELD_NAMES = { courseId: 'курс', branchId: 'филиал', format: 'формат', amount: 'сумму' }

/**
 * Update a lead; a stageId change is logged and maintains closed_at.
 * `user` (req.user) signs the action log; without it nothing is logged there
 * (bulk actions write one entry for all deals).
 */
export async function updateLead(db, tenantId, id, patch, authorId = null, { scope = SYSTEM_SCOPE, rules = null, user = null } = {}) {
  const lead = await getLeadRow(db, tenantId, id, { forUpdate: true, scope })
  assertLeadPatch(scope, lead, patch)
  rules ||= await loadRules(db, tenantId)
  if (patch.contactId) await assertContactVisible(db, tenantId, patch.contactId, scope)
  const auto = rules.auto_stages.enabled
  const postpay = rules.payment_plans.enabled && lead.sale_state?.kind === 'postpay'
  if (postpay && patch.stageId && patch.stageId !== lead.stage_id) throw badRequest(POSTPAY_MOVES)
  if (postpay && patch.studentId !== undefined && (patch.studentId || null) !== lead.student_id) {
    throw badRequest('Этап этой сделки определяют оплаты ученика — сменить ученика нельзя')
  }
  if (auto && lead.stage_by_system && patch.studentId !== undefined && (patch.studentId || null) !== lead.student_id) {
    throw badRequest('Этап этой сделки определяют оплаты ученика — сменить ученика нельзя')
  }
  await assertRefs(db, tenantId, {
    contactId: patch.contactId, responsibleId: patch.responsibleId,
    studentId: patch.studentId, paymentId: patch.paymentId,
  })
  const sets = []
  const params = [id]
  for (const [key, col] of Object.entries(LEAD_FIELDS)) {
    if (patch[key] === undefined || (key === 'custom' && patch.fields !== undefined)) continue
    if (key === 'lossReason' && patch.lossReasonId) continue // set below, together with its id
    params.push(key === 'amount' ? Number(patch[key]) || 0 : patch[key])
    sets.push(`${col} = $${params.length}`)
  }
  if (patch.lossReasonId) {
    const reason = await resolveReason(db, tenantId, patch.lossReasonId, patch.lossComment)
    patch = { ...patch, lossReason: reason.comment ? `${reason.name}: ${reason.comment}` : reason.name }
    params.push(reason.id, patch.lossReason)
    sets.push(`loss_reason_id = $${params.length - 1}`, `loss_reason = $${params.length}`)
  }
  // Custom field values merge into custom.fields; null removes a value.
  if (patch.fields !== undefined) {
    const values = await cleanFieldValues(db, tenantId, 'lead', patch.fields)
    params.push(patch.custom !== undefined ? patch.custom : null, values)
    const base = `coalesce($${params.length - 1}::jsonb, custom)`
    sets.push(`custom = jsonb_set(${base}, '{fields}', jsonb_strip_nulls(coalesce(${base}->'fields', '{}'::jsonb) || $${params.length}::jsonb))`)
  }

  let entered = null // the stage it moves to now
  if (patch.stageId && patch.stageId !== lead.stage_id) {
    const stage = entered = await getStage(db, tenantId, patch.stageId)
    assertManualStage(rules, stage)
    if (auto && lead.stage_by_system) {
      const { rows: [from] } = await db.query('SELECT kind FROM crm_stages WHERE id = $1', [lead.stage_id])
      if (from.kind === 'won') throw badRequest('Сделка закрыта оплатой. Чтобы вернуть её, отмените платёж в «Финансах»')
      if (stage.kind !== 'lost') throw badRequest('По сделке есть оплата — дальше её двигает система. Закрыть в отказ можно')
    }
    if (stage.pipeline_id !== lead.pipeline_id && stage.pipeline_code) {
      const { rows: [from] } = await db.query('SELECT code FROM crm_pipelines WHERE id = $1', [lead.pipeline_id])
      if (from.code) throw badRequest('Сделка не переезжает между воронками')
    }
    if (stage.kind === 'lost' && stage.pipeline_code === 'sales' && !patch.lossReasonId && !String(patch.lossReason || '').trim()) {
      throw badRequest('Укажите причину отказа')
    }
    if (rules.return_leads.enabled && stage.pipeline_code === 'return' && stage.code === 'postponed' && !patch.returnOn) {
      throw badRequest('Укажите дату, когда вернуться к клиенту')
    }
    if (rules.stage_fields.enabled) {
      const missing = missingStageFields(stage, stage.pipeline_code, { ...mapLead(lead), ...patch }, { seeMoney: !scope.hideMoney })
      if (missing.length) throw badRequest(`Для этапа «${stage.name}» заполните: ${missing.map(f => FIELD_NAMES[f]).join(', ')}`)
    }
    if (rules.dedupe.enabled && stage.kind === 'open' && lead.contact_id) {
      const { rows: [from] } = await db.query('SELECT kind FROM crm_stages WHERE id = $1', [lead.stage_id])
      if (from.kind !== 'open') {
        await lock(db, `crm-deal:${lead.contact_id}:${stage.pipeline_id}`)
        if (await openLead(db, tenantId, lead.contact_id, stage.pipeline_id, id)) throw badRequest('У клиента уже есть открытая сделка в этой воронке')
      }
    }
    sets.push('stage_by_system = false', 'sale_state = NULL')
    if (stage.kind !== 'lost' && lead.loss_reason_id && !patch.lossReasonId) sets.push('loss_reason_id = NULL')
    params.push(stage.id, stage.pipeline_id)
    sets.push(`stage_id = $${params.length - 1}`, `pipeline_id = $${params.length}`, 'stage_changed_at = now()',
      stage.kind === 'open' ? 'closed_at = NULL' : 'closed_at = coalesce(closed_at, now())')
    await addActivity(db, tenantId, {
      leadId: id, contactId: lead.contact_id, type: 'stage_change', authorId,
      meta: { from: lead.stage_id, to: stage.id },
    })
  }
  const reassigned = patch.responsibleId !== undefined && (patch.responsibleId || null) !== lead.responsible_id
  if (reassigned) sets.push(`assigned_at = ${patch.responsibleId ? 'now()' : 'NULL'}`)
  if (!sets.length) return getLeadRow(db, tenantId, id)
  const { rows: [row] } = await db.query(`UPDATE crm_leads SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params)
  if (user && patch.responsibleId !== undefined && row.responsible_id !== lead.responsible_id) {
    await audit(db, tenantId, user, {
      action: 'update', collection: 'crm_leads', documentId: id, description: `Сделка «${row.title}»: сменён ответственный`,
      before: { responsibleId: lead.responsible_id }, after: { responsibleId: row.responsible_id },
    })
  }
  if (reassigned) {
    await db.query(`INSERT INTO crm_lead_transfers (tenant_id, lead_id, from_id, to_id, kind) VALUES ($1, $2, $3, $4, 'manual')`,
      [tenantId, id, lead.responsible_id, row.responsible_id])
  }
  if (rules.return_leads.enabled && entered?.pipeline_code === 'return' && entered.code === 'won') await bringBack(db, tenantId, row, authorId)
  // Linked to a student, or paid from the deal: let the payments place it
  if (auto && row.student_id && (patch.studentId !== undefined || patch.paymentId !== undefined)) {
    await enqueue(db, tenantId, 'student.money', row.student_id)
  }
  // Another person collects now: what the system asked the first one for is theirs
  if (postpay && patch.responsibleId !== undefined && row.responsible_id !== lead.responsible_id) {
    await db.query('UPDATE crm_tasks SET assignee_id = $3 WHERE lead_id = $1 AND done_at IS NULL AND system_key IS NOT NULL AND assignee_id = $2',
      [id, lead.responsible_id, row.responsible_id])
    await enqueue(db, tenantId, 'student.money', row.student_id)
  }
  return row
}

export async function softDeleteLead(db, tenantId, id, { scope = SYSTEM_SCOPE, user = null } = {}) {
  const lead = await getLeadRow(db, tenantId, id, { forUpdate: true, scope })
  if (lead.sale_state?.kind === 'postpay' && lead.sale_state.rest > 0) {
    throw badRequest('Пока есть остаток, сделку «Контроля постоплат» удалить нельзя')
  }
  await db.query('UPDATE crm_leads SET deleted_at = now() WHERE id = $1', [id])
  if (user) await audit(db, tenantId, user, {
    action: 'delete', collection: 'crm_leads', documentId: id, description: `Удалена сделка «${lead.title}»`,
    before: { title: lead.title, stageId: lead.stage_id, responsibleId: lead.responsible_id, amount: lead.amount },
  })
}

// ─── Tasks ───────────────────────────────────────────────────────────────

export async function createTask(db, tenantId, input, authorId = null, { scope = SYSTEM_SCOPE } = {}) {
  if (!input.text) throw badRequest('Укажите текст задачи')
  const due = new Date(input.dueAt)
  if (Number.isNaN(due.getTime())) throw badRequest('Укажите срок задачи')
  await assertRefs(db, tenantId, { leadId: input.leadId, contactId: input.contactId, assigneeId: input.assigneeId })
  if (scope.readOnly && (input.leadId || input.contactId)) throw forbidden('Сделки доступны только для просмотра')
  let contactId = input.contactId || null
  if (contactId) await assertContactVisible(db, tenantId, contactId, scope)
  if (input.leadId) contactId = (await getLeadRow(db, tenantId, input.leadId, { scope })).contact_id || contactId
  const { rows: [t] } = await db.query(
    `INSERT INTO crm_tasks (tenant_id, lead_id, contact_id, assignee_id, text, due_at, done_at, result, amo_id, created_by, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, coalesce($11, now()))
     ON CONFLICT (tenant_id, amo_id) DO UPDATE SET text = EXCLUDED.text, due_at = EXCLUDED.due_at,
       done_at = EXCLUDED.done_at, result = EXCLUDED.result, assignee_id = EXCLUDED.assignee_id
     RETURNING *`,
    [tenantId, input.leadId || null, contactId, input.assigneeId || authorId, input.text, due,
     input.doneAt || null, input.result || null, input.amoId || null, authorId, input.createdAt || null]
  )
  return t
}

/**
 * `patch.next` ({ text, dueAt, assigneeId }) — the deal's next task, created
 * together with closing this one, so a deal is never left without a plan.
 */
export async function updateTask(db, tenantId, id, patch, authorId = null, { scope = SYSTEM_SCOPE, rules = null } = {}) {
  const visible = [id, tenantId]
  const { rows: [task] } = await db.query(
    `SELECT t.* FROM crm_tasks t WHERE t.id = $1 AND t.tenant_id = $2 AND ${scope.task(visible)} FOR UPDATE`, visible)
  if (!task) throw notFound('Задача не найдена')
  await assertRefs(db, tenantId, { assigneeId: patch.assigneeId })
  if (patch.done === true && !task.done_at) {
    if (patch.next) {
      await createTask(db, tenantId, {
        text: patch.next.text, dueAt: patch.next.dueAt, assigneeId: patch.next.assigneeId || task.assignee_id,
        leadId: task.lead_id, contactId: task.contact_id,
      }, authorId, { scope })
    } else if (rules?.next_task.enabled) {
      const check = [id] // someone else's deal is not mine to plan
      const { rows: [t] } = await db.query(`SELECT ${needsNext(scope.lead(check, 'nl'))} AS needs FROM crm_tasks t WHERE t.id = $1`, check)
      if (t.needs) throw badRequest('Поставьте следующую задачу или закройте сделку')
    }
  }
  const sets = []
  const params = [id]
  const set = (col, v) => { params.push(v); sets.push(`${col} = $${params.length}`) }
  if (patch.text !== undefined) set('text', patch.text)
  if (patch.assigneeId !== undefined) set('assignee_id', patch.assigneeId)
  if (patch.result !== undefined) set('result', patch.result)
  if (patch.dueAt !== undefined) {
    const due = new Date(patch.dueAt)
    if (Number.isNaN(due.getTime())) throw badRequest('Неверный срок')
    set('due_at', due)
  }
  if (patch.done === true && !task.done_at) {
    sets.push('done_at = now()')
    if (task.lead_id) {
      await addActivity(db, tenantId, {
        leadId: task.lead_id, contactId: task.contact_id, type: 'task', authorId,
        body: task.text, meta: { taskId: id, result: patch.result ?? task.result ?? null },
      })
    }
  } else if (patch.done === false) {
    sets.push('done_at = NULL')
  }
  if (!sets.length) return task
  const { rows: [row] } = await db.query(`UPDATE crm_tasks SET ${sets.join(', ')} WHERE id = $1 RETURNING *`, params)
  return row
}

/**
 * Ask for a client who is in work with someone else: a task for that manager,
 * or for the head of sales when the deal has none.
 */
export async function requestTransfer(db, tenantId, user, { phone, comment }, scope = SYSTEM_SCOPE) {
  const p = normalizePhone(phone)
  const { rows: [lead] } = p ? await db.query(
    `SELECT l.id, l.contact_id, l.responsible_id FROM crm_leads l
       JOIN crm_contacts c ON c.id = l.contact_id JOIN crm_stages s ON s.id = l.stage_id
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND c.deleted_at IS NULL AND c.phones @> ARRAY[$2]::text[]
      ORDER BY (s.kind = 'open') DESC, l.created_at DESC LIMIT 1`, [tenantId, p]) : { rows: [] }
  if (!lead) throw notFound('Клиент с таким телефоном не найден')
  const seen = await getLeadRow(db, tenantId, lead.id, { scope }).then(() => true, () => false)
  if (seen) throw badRequest('Эта сделка вам уже доступна')

  const { rows: [again] } = await db.query(
    'SELECT 1 FROM crm_tasks WHERE lead_id = $1 AND created_by = $2 AND done_at IS NULL LIMIT 1', [lead.id, user.employeeId])
  if (again) return
  const { rows: [to] } = await db.query(
    `SELECT id FROM employees WHERE tenant_id = $1 AND coalesce(status, 'active') = 'active' AND id <> $3
        AND coalesce(data->>'deleted', 'false') <> 'true' AND (id = $2 OR role IN ('rop', 'owner', 'admin'))
      ORDER BY (id = $2) DESC NULLS LAST, (role = 'rop' AND data->>'branch' = $4) DESC NULLS LAST, (role = 'rop') DESC, (role = 'owner') DESC LIMIT 1`,
    [tenantId, lead.responsible_id, user.employeeId, user.branch || null])
  if (!to) throw badRequest('Некому передать запрос: обратитесь к руководителю')
  await db.query(
    `INSERT INTO crm_tasks (tenant_id, lead_id, contact_id, assignee_id, text, due_at, created_by)
     VALUES ($1, $2, $3, $4, $5, now() + interval '4 hours', $6)`,
    [tenantId, lead.id, lead.contact_id, to.id,
     `${user.name || 'Сотрудник'} просит передать клиента${comment?.trim() ? `: ${comment.trim()}` : ''}`, user.employeeId])
}
