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
import { amoEmployees, amoField as customField, matchUsers, pages } from './transfer/amoReader.js'
import { modeOf, pilotCheck } from './transfer/mode.js'

const WON = 142
const LOST = 143
const TWIN_MS = 15 * 60_000 // a request saved here and sent on to amo gets there within minutes

const toDate = (unix) => (unix ? new Date(unix * 1000) : null)

/**
 * @param {object} p
 * @param {import('pg').Pool} p.pool
 * @param {string} p.tenantId
 * @param {{get: (path: string) => Promise<any>}} p.amo  amo REST client (see scripts/import-amo.js)
 * @param {string} [p.eventsSince]  ISO date; stage history before it is skipped
 * @param {Date} [p.since]  only contacts, leads, history, notes and tasks changed after it
 * @param {(msg: string) => void} [p.log]
 * @param {(phase: string, n: number) => void} [p.onProgress]
 */
export async function importFromAmo({ pool, tenantId, amo, eventsSince, since, log = () => {}, onProgress = () => {} }) {
  const stats = { users: 0, mappedUsers: 0, pipelines: 0, stages: 0, contacts: 0, newContacts: 0, leads: 0, newLeads: 0, kept: 0, events: 0, notes: 0, tasks: 0 }
  const rules = await loadRules(pool, tenantId)
  const sinceTs = since ? Math.floor(since.getTime() / 1000) : null
  const changed = (path, field = 'updated_at') =>
    sinceTs ? `${path}${path.includes('?') ? '&' : '?'}filter[${field}][from]=${sinceTs}` : path
  // a line every `every` rows, so long silent stages still show progress
  const progress = (label, n, every) => { if (n % every === 0) log(`${label}: ${n}`) }

  // ─── Users → employees ────────────────────────────────────────────────
  const users = []
  for await (const batch of pages(amo, '/api/v4/users', 'users')) users.push(...batch)
  const userNames = new Map(users.map(u => [u.id, u.name]))
  const userMap = matchUsers(users, await amoEmployees(pool, tenantId)) // amo user id → employee id
  stats.users = users.length
  stats.mappedUsers = userMap.size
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
  const leadMap = new Map()    // amo lead id → { id, contactId, created, stageId, kept }
  // A card folded into another stays folded (merged_into), and a card that took
  // others in, or belongs to a pilot branch, is the CRM's: amo only adds to it.
  const folded = new Set()     // amo ids of contacts folded into another
  const ours = new Set()       // uuids of contacts amo doesn't overwrite
  const isPilot = await pilotCheck(pool, tenantId, modeOf(rules))
  for (const r of (await pool.query(
    `SELECT c.amo_id, coalesce(c.merged_into, c.id) AS id, c.merged_into IS NOT NULL AS folded,
            EXISTS (SELECT 1 FROM crm_contacts x WHERE x.merged_into = c.id) AS took
       FROM crm_contacts c WHERE c.tenant_id = $1 AND c.amo_id IS NOT NULL`, [tenantId])).rows) {
    contactMap.set(Number(r.amo_id), r.id)
    if (r.folded) folded.add(Number(r.amo_id))
    if (r.took) ours.add(r.id)
  }
  const copies = new Map()     // amo lead id → our deal that was sent there (routes/public.js)
  const requests = new Map()   // contact uuid → our deals amo doesn't know
  for (const r of (await pool.query(
    `SELECT l.amo_id, l.custom->>'amoCopyId' AS copy_id, l.assigned_at, coalesce(m.id, l.id) AS id, coalesce(m.contact_id, l.contact_id) AS contact_id,
            l.created_at, coalesce(m.stage_id, l.stage_id) AS stage_id, l.merged_into IS NOT NULL AS folded, l.deleted_at, l.branch_id, e.data->>'branch' AS manager_branch
       FROM crm_leads l LEFT JOIN crm_leads m ON m.id = l.merged_into LEFT JOIN employees e ON e.id = l.responsible_id
      WHERE l.tenant_id = $1`, [tenantId])).rows) {
    const pilot = isPilot(r.branch_id, r.manager_branch)
    const lead = { id: r.id, contactId: r.contact_id, created: r.created_at, stageId: r.stage_id, kept: r.folded || pilot }
    if (pilot && r.contact_id) ours.add(r.contact_id)
    if (r.amo_id !== null) { leadMap.set(Number(r.amo_id), lead); continue }
    if (r.copy_id) copies.set(Number(r.copy_id), { ...lead, worked: !!r.assigned_at })
    else if (r.contact_id && !r.deleted_at) requests.set(r.contact_id, [...(requests.get(r.contact_id) || []), { ...lead, worked: !!r.assigned_at }])
  }
  if (sinceTs) log(`changes since ${since.toISOString()}; already imported: ${leadMap.size} leads, ${contactMap.size} contacts`)

  for await (const batch of pages(amo, changed('/api/v4/contacts'), 'contacts')) {
    for (const c of batch) {
      if (erasedContacts.has(String(c.id))) continue
      const phones = normalizePhones(customField(c, 'PHONE'))
      const email = customField(c, 'EMAIL')[0] || null
      stats.contacts++
      if (folded.has(c.id)) { // only a number the main card doesn't have yet
        await pool.query(
          `UPDATE crm_contacts SET phones = phones || ARRAY(SELECT p FROM unnest($2::text[]) p WHERE NOT p = ANY(phones))
            WHERE id = $1 AND deleted_at IS NULL AND NOT phones @> $2::text[]`, [contactMap.get(c.id), phones])
        continue
      }
      if (!contactMap.has(c.id) && phones.length) {
        // the person is here already, from a request or a chat: the same card, not a second one
        const { rows: [known] } = await pool.query(
          `UPDATE crm_contacts SET amo_id = $3 WHERE id = (
             SELECT id FROM crm_contacts WHERE tenant_id = $1 AND amo_id IS NULL AND deleted_at IS NULL AND phones && $2::text[] ORDER BY created_at LIMIT 1)
           RETURNING id`, [tenantId, phones, c.id])
        if (known) { contactMap.set(c.id, known.id); ours.add(known.id) }
      }
      // unchanged rows are left alone: nothing to tell the open screens
      const { rows: [row] } = await pool.query(
        `INSERT INTO crm_contacts AS k (tenant_id, name, phones, email, responsible_id, source, amo_id, created_at)
         VALUES ($1, $2, $3, $4, $5, 'amo', $6, $7)
         ON CONFLICT (tenant_id, amo_id) DO UPDATE SET
           name = CASE WHEN $8 AND k.name <> '' THEN k.name ELSE EXCLUDED.name END,
           phones = CASE WHEN $8 THEN k.phones || ARRAY(SELECT p FROM unnest(EXCLUDED.phones) p WHERE NOT p = ANY(k.phones)) ELSE EXCLUDED.phones END,
           email = CASE WHEN $8 THEN coalesce(k.email, EXCLUDED.email) ELSE EXCLUDED.email END,
           responsible_id = CASE WHEN $8 THEN coalesce(k.responsible_id, EXCLUDED.responsible_id) ELSE coalesce(EXCLUDED.responsible_id, k.responsible_id) END
          WHERE ROW(k.name, k.phones, k.email) IS DISTINCT FROM ROW(EXCLUDED.name, EXCLUDED.phones, EXCLUDED.email)
             OR (EXCLUDED.responsible_id IS NOT NULL AND k.responsible_id IS DISTINCT FROM EXCLUDED.responsible_id)
         RETURNING id, xmax = 0 AS fresh`,
        [tenantId, c.name || '', phones, email, employeeFor(c.responsible_user_id), c.id, toDate(c.created_at) || new Date(), ours.has(contactMap.get(c.id))]
      )
      if (row) contactMap.set(c.id, row.id)
      if (row?.fresh) stats.newContacts++
    }
    log(`contacts: ${stats.contacts}`)
    onProgress('contacts', stats.contacts)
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
      if (leadMap.get(l.id)?.kept) { stats.kept++; continue }
      const main = (l._embedded?.contacts || []).find(c => c.is_main) || l._embedded?.contacts?.[0]
      if (erasedLeads.has(String(l.id)) || erasedContacts.has(String(main?.id))) continue
      const tags = (l._embedded?.tags || []).map(t => t.name).filter(Boolean)
      const lossReason = l._embedded?.loss_reason?.[0]?.name || null
      const responsible = employeeFor(l.responsible_user_id)
      const custom = responsible ? {} : { amoResponsible: userNames.get(l.responsible_user_id) || null }
      const created = toDate(l.created_at) || new Date()
      const contactId = main ? contactMap.get(main.id) || null : null
      if (!leadMap.has(l.id)) {
        // the same request, saved here and sent to amo: one deal. Somebody already has it here → it stays as it is here
        const sent = copies.get(l.id) || (requests.get(contactId) || []).find(r => !r.taken && Math.abs(r.created - created) <= TWIN_MS)
        if (sent) {
          sent.taken = true
          leadMap.set(l.id, { ...sent, kept: sent.kept || sent.worked })
          if (sent.kept || sent.worked) { stats.kept++; continue }
          await pool.query('UPDATE crm_leads SET amo_id = $2 WHERE id = $1', [sent.id, l.id])
        }
      }
      const { rows: [row] } = await pool.query(
        `INSERT INTO crm_leads AS k (tenant_id, title, contact_id, pipeline_id, stage_id, responsible_id, source,
                                amount, tags, custom, loss_reason, created_at, stage_changed_at, closed_at, amo_id)
         VALUES ($1, $2, $3, $4, $5, $6, 'amo', $7, $8, $9, $10, $11, $12, $13, $14)
         ON CONFLICT (tenant_id, amo_id) DO UPDATE SET title = EXCLUDED.title, contact_id = coalesce(EXCLUDED.contact_id, k.contact_id),
           -- a deal placed by its payments (crm/sales.js) stays where they put it
           pipeline_id = CASE WHEN k.stage_by_system THEN k.pipeline_id ELSE EXCLUDED.pipeline_id END,
           stage_id = CASE WHEN k.stage_by_system THEN k.stage_id ELSE EXCLUDED.stage_id END,
           stage_changed_at = CASE WHEN k.stage_by_system OR k.stage_id = EXCLUDED.stage_id THEN k.stage_changed_at ELSE EXCLUDED.stage_changed_at END,
           closed_at = CASE WHEN k.stage_by_system THEN k.closed_at ELSE EXCLUDED.closed_at END,
           -- amo's manager still has no employee here: whoever was given the deal in the CRM keeps it
           responsible_id = CASE WHEN EXCLUDED.responsible_id IS NULL AND k.custom->>'amoResponsible' IS NOT DISTINCT FROM EXCLUDED.custom->>'amoResponsible'
                                 THEN k.responsible_id ELSE EXCLUDED.responsible_id END,
           amount = EXCLUDED.amount, tags = EXCLUDED.tags, custom = k.custom || EXCLUDED.custom, loss_reason = EXCLUDED.loss_reason
          WHERE ROW(k.title, k.amount, k.tags, k.loss_reason) IS DISTINCT FROM ROW(EXCLUDED.title, EXCLUDED.amount, EXCLUDED.tags, EXCLUDED.loss_reason)
             OR (EXCLUDED.contact_id IS NOT NULL AND k.contact_id IS DISTINCT FROM EXCLUDED.contact_id)
             OR (NOT k.stage_by_system AND ROW(k.pipeline_id, k.stage_id, k.closed_at) IS DISTINCT FROM ROW(EXCLUDED.pipeline_id, EXCLUDED.stage_id, EXCLUDED.closed_at))
             OR (EXCLUDED.responsible_id IS NOT NULL AND k.responsible_id IS DISTINCT FROM EXCLUDED.responsible_id)
             OR NOT k.custom @> EXCLUDED.custom
         RETURNING id, xmax = 0 AS fresh`,
        [tenantId, l.name || '', contactId, pipeMap.get(l.pipeline_id), stage.id,
         responsible, Number(l.price) || 0, tags, custom, lossReason, created, toDate(l.updated_at) || created,
         stage.kind === 'open' ? null : (toDate(l.closed_at) || toDate(l.updated_at) || created), l.id]
      )
      if (row?.fresh) stats.newLeads++
      leadMap.set(l.id, { id: row?.id || leadMap.get(l.id).id, contactId, created, stageId: stage.id })
      touched.add(l.id)
      stats.leads++
    }
    log(`leads: ${stats.leads}`)
    onProgress('leads', stats.leads)
  }

  // ─── Tasks ────────────────────────────────────────────────────────────
  for await (const batch of pages(amo, changed('/api/v4/tasks'), 'tasks')) {
    for (const t of batch) {
      if ((t.entity_type === 'contacts' ? erasedContacts : erasedLeads).has(String(t.entity_id))) continue
      const lead = t.entity_type === 'leads' ? leadMap.get(t.entity_id) : null
      if (lead?.kept) continue // worked on here
      const contactId = t.entity_type === 'contacts' ? contactMap.get(t.entity_id) || null : lead?.contactId || null
      const due = toDate(t.complete_till) || new Date()
      await pool.query(
        `INSERT INTO crm_tasks (tenant_id, lead_id, contact_id, assignee_id, text, due_at, done_at, result, amo_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
         ON CONFLICT (tenant_id, amo_id) DO UPDATE SET text = EXCLUDED.text, due_at = EXCLUDED.due_at,
           done_at = EXCLUDED.done_at, result = EXCLUDED.result, assignee_id = coalesce(EXCLUDED.assignee_id, crm_tasks.assignee_id)
          WHERE ROW(crm_tasks.text, crm_tasks.due_at, crm_tasks.done_at, crm_tasks.result) IS DISTINCT FROM ROW(EXCLUDED.text, EXCLUDED.due_at, EXCLUDED.done_at, EXCLUDED.result)
             OR (EXCLUDED.assignee_id IS NOT NULL AND crm_tasks.assignee_id IS DISTINCT FROM EXCLUDED.assignee_id)`,
        [tenantId, lead?.id || null, contactId, employeeFor(t.responsible_user_id), t.text || 'Задача', due,
         t.is_completed ? (toDate(t.updated_at) || due) : null, t.result?.text || null, t.id, toDate(t.created_at) || new Date()]
      )
      progress('tasks', ++stats.tasks, 10_000)
    }
    onProgress('tasks', stats.tasks)
  }
  log(`tasks: ${stats.tasks}`)

  // ─── Stage history (funnel) ───────────────────────────────────────────
  const history = new Map() // amo lead id → [{ id, at, before, after }]
  const eventsFrom = sinceTs || (eventsSince ? Math.floor(Date.parse(eventsSince) / 1000) : null)
  const eventsPath = '/api/v4/events?filter[type]=lead_status_changed' + (eventsFrom ? `&filter[created_at][from]=${eventsFrom}` : '')
  let eventsRead = 0
  for await (const batch of pages(amo, eventsPath, 'events', 100)) { // events API caps limit at 100
    eventsRead += batch.length
    progress('stage history read', eventsRead, 10_000)
    onProgress('history', eventsRead)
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
    if (lead.kept) continue // its way through the stages is the CRM's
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
      onProgress('notes', stats.notes)
    }
  }
  log(`notes & calls: ${stats.notes}`)
  await tx(pool, db => adoptCalls(db, tenantId)) // calls of numbers that came over just now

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
      WHERE l.id = a.lead_id AND l.tenant_id = $1 AND l.amo_id IS NOT NULL
        AND ROW(l.first_response_at, l.last_activity_at) IS DISTINCT FROM ROW(a.first_out, a.last_any)`,
    [tenantId, strictAnswer(rules) ? ['call', 'message'] : ['call', 'message', 'note']]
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
