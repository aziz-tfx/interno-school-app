// amoCRM → CRM import. Re-runnable: every row is keyed by its amo id
// (amo_id / amo_key), so a second run updates instead of duplicating — run
// it once for the bulk, then again right before switching amo off to pick up
// what changed in between. With `since` only what changed after that moment
// is fetched: minutes instead of the hours a full pass over amo takes.
//
// What comes over:
//   users      → mapped to employees by employees.amoUserId, then by name
//   pipelines  → crm_pipelines / crm_stages (142 = won, 143 = lost, amo
//                «Неразобранное» (status type 1) = inbox)
//   contacts   → crm_contacts (phones normalised; linked to students by phone)
//   leads      → crm_leads with responsible, price, tags, loss reason
//   events     → stage_change history (lead_status_changed) for the funnel
//   notes      → timeline: notes, calls (with direction), system messages
//   tasks      → crm_tasks
// Not available through amo's public API: Instagram/Telegram chat history
// (it lives in amojo). The AI agent's conversations come over with the
// Firestore import (aiAgentConversations).

import { tx } from '../db.js'
import { adoptCalls, logAmoCall } from './calls.js'
import { erasedRefs } from './erase.js'
import { normalizePhones } from '../lib/phone.js'
import { loadRules } from './rules.js'
import { strictAnswer } from './touch.js'

const WON = 142
const LOST = 143
const PAGE = 250

const toDate = (unix) => (unix ? new Date(unix * 1000) : null)

/** Iterate an amo list endpoint page by page. */
async function* pages(amo, path, key, size = PAGE) {
  for (let page = 1; ; page++) {
    const sep = path.includes('?') ? '&' : '?'
    const data = await amo.get(`${path}${sep}limit=${size}&page=${page}`)
    const items = data?._embedded?.[key] || []
    if (items.length) yield items
    if (!data?._links?.next || items.length < size) return
  }
}

function customField(entity, code) {
  const f = (entity.custom_fields_values || []).find(x => x.field_code === code)
  return (f?.values || []).map(v => v.value).filter(Boolean)
}

/**
 * @param {object} p
 * @param {import('pg').Pool} p.pool
 * @param {string} p.tenantId
 * @param {{get: (path: string) => Promise<any>}} p.amo  amo REST client (see scripts/import-amo.js)
 * @param {string} [p.eventsSince]  ISO date; stage history before it is skipped
 * @param {Date} [p.since]  only contacts, leads, history, notes and tasks changed after it
 * @param {(msg: string) => void} [p.log]
 */
export async function importFromAmo({ pool, tenantId, amo, eventsSince, since, log = () => {} }) {
  const stats = { users: 0, mappedUsers: 0, pipelines: 0, stages: 0, contacts: 0, leads: 0, events: 0, notes: 0, tasks: 0 }
  const sinceTs = since ? Math.floor(since.getTime() / 1000) : null
  const changed = (path, field = 'updated_at') =>
    sinceTs ? `${path}${path.includes('?') ? '&' : '?'}filter[${field}][from]=${sinceTs}` : path
  // a line every `every` rows, so long silent stages still show progress
  const progress = (label, n, every) => { if (n % every === 0) log(`${label}: ${n}`) }

  // ─── Users → employees ────────────────────────────────────────────────
  const { rows: emps } = await pool.query(
    `SELECT id, amo_user_id, lower(btrim(data->>'name')) AS name, lower(btrim(data->>'amoUserName')) AS amo_name
       FROM employees WHERE tenant_id = $1`, [tenantId]
  )
  const userMap = new Map() // amo user id → employee id
  const userNames = new Map()
  for await (const users of pages(amo, '/api/v4/users', 'users')) {
    for (const u of users) {
      stats.users++
      userNames.set(u.id, u.name)
      const name = String(u.name || '').trim().toLowerCase()
      const emp = emps.find(e => Number(e.amo_user_id) === u.id)
        || emps.find(e => name && (e.amo_name === name || e.name === name))
      if (emp) { userMap.set(u.id, emp.id); stats.mappedUsers++ }
    }
  }
  const employeeFor = (amoUserId) => userMap.get(amoUserId) || null
  log(`users: ${stats.users}, matched to employees: ${stats.mappedUsers}`)

  // ─── Pipelines & stages ───────────────────────────────────────────────
  const stageMap = new Map() // `${pipelineAmoId}:${statusId}` → { id, kind }
  const pipeMap = new Map()  // pipeline amo id → pipeline uuid
  const { rows: [mapped] } = await pool.query('SELECT 1 FROM crm_pipelines WHERE tenant_id = $1 AND code IS NOT NULL LIMIT 1', [tenantId])
  const data = await amo.get('/api/v4/leads/pipelines')
  for (const p of data?._embedded?.pipelines || []) {
    const { rows: [pipe] } = await pool.query(
      `INSERT INTO crm_pipelines (tenant_id, name, sort, is_default, amo_id) VALUES ($1, $2, $3, false, $4)
       ON CONFLICT (tenant_id, amo_id) DO UPDATE SET
         -- funnels already mapped to ours (code) are the school's now
         name = CASE WHEN crm_pipelines.code IS NULL THEN EXCLUDED.name ELSE crm_pipelines.name END,
         sort = CASE WHEN crm_pipelines.code IS NULL THEN EXCLUDED.sort ELSE crm_pipelines.sort END
       RETURNING id, code`, [tenantId, p.name, p.sort || 0, p.id]
    )
    pipeMap.set(p.id, pipe.id)
    stats.pipelines++
    if (p.is_main && !mapped) {
      // two statements: a single UPDATE could hit the one-default unique index mid-way
      await pool.query('UPDATE crm_pipelines SET is_default = false WHERE tenant_id = $1 AND id <> $2', [tenantId, pipe.id])
      await pool.query('UPDATE crm_pipelines SET is_default = true WHERE id = $1', [pipe.id])
    }
    for (const s of p._embedded?.statuses || []) {
      const kind = s.id === WON ? 'won' : s.id === LOST ? 'lost' : 'open'
      // in a mapped funnel only our own «Неразобранное» receives new requests
      const isInbox = !pipe.code && kind === 'open' && (s.type === 1 || /неразобран/i.test(s.name || ''))
      const { rows: [st] } = await pool.query(
        `INSERT INTO crm_stages (tenant_id, pipeline_id, name, color, sort, kind, is_inbox, amo_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (pipeline_id, amo_id) DO UPDATE SET
           name = CASE WHEN $9 THEN crm_stages.name ELSE EXCLUDED.name END, color = CASE WHEN $9 THEN crm_stages.color ELSE EXCLUDED.color END,
           sort = CASE WHEN $9 THEN crm_stages.sort ELSE EXCLUDED.sort END, kind = CASE WHEN $9 THEN crm_stages.kind ELSE EXCLUDED.kind END,
           is_inbox = CASE WHEN $9 THEN crm_stages.is_inbox ELSE EXCLUDED.is_inbox END
         -- a stage folded into another by the mapping brings its deals there
         RETURNING coalesce(merged_into, id) AS id, kind`, [tenantId, pipe.id, s.name, s.color || null, s.sort || 0, kind, isInbox, s.id, !!pipe.code]
      )
      stageMap.set(`${p.id}:${s.id}`, st)
      stats.stages++
    }
  }
  log(`pipelines: ${stats.pipelines}, stages: ${stats.stages}`)

  // ─── Contacts ─────────────────────────────────────────────────────────
  // Rows imported earlier are known up front: notes and tasks of a lead
  // that didn't change since the last run still find their lead/contact.
  // Erased on the person's request (erase.js): never imported again
  const [erasedContacts, erasedLeads] = [await erasedRefs(pool, 'amo_contact', tenantId), await erasedRefs(pool, 'amo_lead', tenantId)]
  const contactMap = new Map() // amo contact id → uuid
  const leadMap = new Map()    // amo lead id → { id, contactId, created, stageId }
  for (const r of (await pool.query('SELECT amo_id, id FROM crm_contacts WHERE tenant_id = $1 AND amo_id IS NOT NULL', [tenantId])).rows) {
    contactMap.set(Number(r.amo_id), r.id)
  }
  for (const r of (await pool.query(
    'SELECT amo_id, id, contact_id, created_at, stage_id FROM crm_leads WHERE tenant_id = $1 AND amo_id IS NOT NULL', [tenantId]
  )).rows) {
    leadMap.set(Number(r.amo_id), { id: r.id, contactId: r.contact_id, created: r.created_at, stageId: r.stage_id })
  }
  if (sinceTs) log(`changes since ${since.toISOString()}; already imported: ${leadMap.size} leads, ${contactMap.size} contacts`)

  for await (const batch of pages(amo, changed('/api/v4/contacts'), 'contacts')) {
    for (const c of batch) {
      if (erasedContacts.has(String(c.id))) continue
      const phones = normalizePhones(customField(c, 'PHONE'))
      const email = customField(c, 'EMAIL')[0] || null
      const { rows: [row] } = await pool.query(
        `INSERT INTO crm_contacts (tenant_id, name, phones, email, responsible_id, source, amo_id, created_at)
         VALUES ($1, $2, $3, $4, $5, 'amo', $6, $7)
         ON CONFLICT (tenant_id, amo_id) DO UPDATE SET name = EXCLUDED.name, phones = EXCLUDED.phones,
           email = EXCLUDED.email, responsible_id = EXCLUDED.responsible_id
         RETURNING id`,
        [tenantId, c.name || '', phones, email, employeeFor(c.responsible_user_id), c.id, toDate(c.created_at) || new Date()]
      )
      contactMap.set(c.id, row.id)
      stats.contacts++
    }
    log(`contacts: ${stats.contacts}`)
  }

  // Link contacts to existing students by phone (last 9 digits — student
  // phones in the ERP are stored in all sorts of formats).
  await pool.query(
    `UPDATE crm_contacts c SET student_id = s.id
       FROM students s
      WHERE c.tenant_id = $1 AND s.tenant_id = $1 AND c.student_id IS NULL
        AND length(s.phone_digits) >= 9
        AND EXISTS (SELECT 1 FROM unnest(c.phones) p WHERE right(p, 9) = right(s.phone_digits, 9))`,
    [tenantId]
  )

  // ─── Leads ────────────────────────────────────────────────────────────
  const touched = new Set() // amo ids of leads imported in this run
  for await (const batch of pages(amo, changed('/api/v4/leads?with=contacts,loss_reason'), 'leads')) {
    for (const l of batch) {
      const stage = stageMap.get(`${l.pipeline_id}:${l.status_id}`)
      if (!stage) continue // lead in a deleted pipeline/status
      const main = (l._embedded?.contacts || []).find(c => c.is_main) || l._embedded?.contacts?.[0]
      if (erasedLeads.has(String(l.id)) || erasedContacts.has(String(main?.id))) continue
      const tags = (l._embedded?.tags || []).map(t => t.name).filter(Boolean)
      const lossReason = l._embedded?.loss_reason?.[0]?.name || null
      const responsible = employeeFor(l.responsible_user_id)
      const custom = responsible ? {} : { amoResponsible: userNames.get(l.responsible_user_id) || null }
      const created = toDate(l.created_at) || new Date()
      const { rows: [row] } = await pool.query(
        `INSERT INTO crm_leads (tenant_id, title, contact_id, pipeline_id, stage_id, responsible_id, source,
                                amount, tags, custom, loss_reason, created_at, stage_changed_at, closed_at, amo_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'amo', $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (tenant_id, amo_id) DO UPDATE SET title = EXCLUDED.title, contact_id = EXCLUDED.contact_id,
           -- a deal placed by its payments (crm/sales.js) stays where they put it
           pipeline_id = CASE WHEN crm_leads.stage_by_system THEN crm_leads.pipeline_id ELSE EXCLUDED.pipeline_id END,
           stage_id = CASE WHEN crm_leads.stage_by_system THEN crm_leads.stage_id ELSE EXCLUDED.stage_id END,
           responsible_id = EXCLUDED.responsible_id,
           amount = EXCLUDED.amount, tags = EXCLUDED.tags, custom = crm_leads.custom || EXCLUDED.custom,
           loss_reason = EXCLUDED.loss_reason, stage_changed_at = CASE WHEN crm_leads.stage_by_system THEN crm_leads.stage_changed_at ELSE EXCLUDED.stage_changed_at END,
           closed_at = CASE WHEN crm_leads.stage_by_system THEN crm_leads.closed_at ELSE EXCLUDED.closed_at END
         RETURNING id`,
        [tenantId, l.name || '', main ? contactMap.get(main.id) || null : null, pipeMap.get(l.pipeline_id), stage.id,
         responsible, Number(l.price) || 0, tags, custom, lossReason, created, toDate(l.updated_at) || created,
         stage.kind === 'open' ? null : (toDate(l.closed_at) || toDate(l.updated_at) || created), l.id]
      )
      leadMap.set(l.id, { id: row.id, contactId: main ? contactMap.get(main.id) || null : null, created, stageId: stage.id })
      touched.add(l.id)
      stats.leads++
    }
    log(`leads: ${stats.leads}`)
  }

  // ─── Stage history (funnel) ───────────────────────────────────────────
  const history = new Map() // amo lead id → [{ id, at, before, after }]
  const eventsFrom = sinceTs || (eventsSince ? Math.floor(Date.parse(eventsSince) / 1000) : null)
  const eventsPath = '/api/v4/events?filter[type]=lead_status_changed' + (eventsFrom ? `&filter[created_at][from]=${eventsFrom}` : '')
  let eventsRead = 0
  for await (const batch of pages(amo, eventsPath, 'events', 100)) { // events API caps limit at 100
    eventsRead += batch.length
    progress('stage history read', eventsRead, 10_000)
    for (const e of batch) {
      if (!leadMap.has(e.entity_id)) continue
      const stageOf = (v) => {
        const s = v?.[0]?.lead_status
        return s ? stageMap.get(`${s.pipeline_id}:${s.id}`) : null
      }
      const list = history.get(e.entity_id) || []
      list.push({ id: e.id, at: toDate(e.created_at), before: stageOf(e.value_before), after: stageOf(e.value_after), author: employeeFor(e.created_by) })
      history.set(e.entity_id, list)
    }
  }
  for (const amoId of new Set([...touched, ...history.keys()])) {
    const lead = leadMap.get(amoId)
    const events = (history.get(amoId) || []).sort((a, b) => a.at - b.at)
    // Entry into the first stage: where the earliest change started from,
    // or the current stage if the lead never moved. On a `since` run only for
    // leads created since — older ones got theirs from the earlier history.
    const first = events[0]?.before?.id || (events.length ? null : lead.stageId)
    if (first && (!since || lead.created >= since)) {
      await upsertStageChange(pool, tenantId, lead, `created:${amoId}`, null, first, lead.created, null)
    }
    for (const ev of events) {
      if (!ev.after) continue
      await upsertStageChange(pool, tenantId, lead, `event:${ev.id}`, ev.before?.id || null, ev.after.id, ev.at, ev.author)
      stats.events++
    }
  }
  log(`stage changes: ${stats.events}`)

  // ─── Notes & calls ────────────────────────────────────────────────────
  const NOTE_TYPES = {
    common: { type: 'note', direction: 'out' },
    call_in: { type: 'call', direction: 'in' },
    call_out: { type: 'call', direction: 'out' },
    sms_in: { type: 'message', direction: 'in', channel: 'sms' },
    sms_out: { type: 'message', direction: 'out', channel: 'sms' },
  }
  for (const entity of ['leads', 'contacts']) {
    for await (const batch of pages(amo, changed(`/api/v4/${entity}/notes`), 'notes')) {
      for (const n of batch) {
        const lead = entity === 'leads' ? leadMap.get(n.entity_id) : null
        const contactId = entity === 'contacts' ? contactMap.get(n.entity_id) : lead?.contactId
        if (!lead && !contactId) continue
        const kind = NOTE_TYPES[n.note_type] || { type: 'system', direction: null }
        const p = n.params || {}
        const body = p.text || (kind.type === 'call'
          ? [p.phone, p.duration ? `${p.duration} сек` : null, p.call_result].filter(Boolean).join(' · ')
          : null) || n.note_type
        const meta = kind.type === 'call'
          ? { phone: p.phone || null, duration: p.duration ?? null, link: p.link || null, result: p.call_result || null }
          : { amoNoteType: n.note_type }
        const key = `${entity}-note:${n.id}`, at = toDate(n.created_at) || new Date()
        const { rows: [a] } = await pool.query(
          `INSERT INTO crm_activities (tenant_id, lead_id, contact_id, type, direction, channel, author_id, body, meta, amo_key, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (tenant_id, amo_key) DO UPDATE SET body = EXCLUDED.body, meta = EXCLUDED.meta RETURNING id`,
          [tenantId, lead?.id || null, contactId || null, kind.type, kind.direction, kind.channel || null,
           employeeFor(n.created_by), body, meta, key, at]
        )
        if (kind.type === 'call') {
          await logAmoCall(pool, tenantId, {
            key, direction: kind.direction, phone: p.phone, talkSec: p.duration, link: p.link, employeeId: employeeFor(n.created_by),
            contactId: contactId || null, leadId: lead?.id || null, at, activityId: a.id,
          })
        }
        progress('notes & calls', ++stats.notes, 10_000)
      }
    }
  }
  log(`notes & calls: ${stats.notes}`)
  await tx(pool, db => adoptCalls(db, tenantId)) // calls of numbers that came over just now

  // ─── Tasks ────────────────────────────────────────────────────────────
  for await (const batch of pages(amo, changed('/api/v4/tasks'), 'tasks')) {
    for (const t of batch) {
      if ((t.entity_type === 'contacts' ? erasedContacts : erasedLeads).has(String(t.entity_id))) continue
      const lead = t.entity_type === 'leads' ? leadMap.get(t.entity_id) : null
      const contactId = t.entity_type === 'contacts' ? contactMap.get(t.entity_id) || null : lead?.contactId || null
      const due = toDate(t.complete_till) || new Date()
      await pool.query(
        `INSERT INTO crm_tasks (tenant_id, lead_id, contact_id, assignee_id, text, due_at, done_at, result, amo_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (tenant_id, amo_id) DO UPDATE SET text = EXCLUDED.text, due_at = EXCLUDED.due_at,
           done_at = EXCLUDED.done_at, result = EXCLUDED.result, assignee_id = EXCLUDED.assignee_id`,
        [tenantId, lead?.id || null, contactId, employeeFor(t.responsible_user_id), t.text || 'Задача', due,
         t.is_completed ? (toDate(t.updated_at) || due) : null, t.result?.text || null, t.id, toDate(t.created_at) || new Date()]
      )
      progress('tasks', ++stats.tasks, 10_000)
    }
  }
  log(`tasks: ${stats.tasks}`)

  // ─── Derived fields: response time and last activity ──────────────────
  await pool.query(
    `UPDATE crm_leads l SET
       first_response_at = a.first_out,
       last_activity_at = a.last_any
       FROM (SELECT lead_id,
                    min(created_at) FILTER (WHERE direction = 'out' AND author_id IS NOT NULL
                                              AND type = ANY($2::text[])) AS first_out,
                    max(created_at) AS last_any
               FROM crm_activities WHERE tenant_id = $1 AND lead_id IS NOT NULL GROUP BY lead_id) a
      WHERE l.id = a.lead_id AND l.tenant_id = $1 AND l.amo_id IS NOT NULL`,
    [tenantId, strictAnswer(await loadRules(pool, tenantId)) ? ['call', 'message'] : ['call', 'message', 'note']]
  )

  return stats
}

async function upsertStageChange(pool, tenantId, lead, key, from, to, at, author) {
  await pool.query(
    `INSERT INTO crm_activities (tenant_id, lead_id, contact_id, type, author_id, meta, amo_key, created_at)
     VALUES ($1, $2, $3, 'stage_change', $4, $5, $6, $7)
     ON CONFLICT (tenant_id, amo_key) DO UPDATE SET meta = EXCLUDED.meta, created_at = EXCLUDED.created_at`,
    [tenantId, lead.id, lead.contactId, author, { from, to }, key, at || lead.created]
  )
}
