// «Проверить»: amoCRM against the CRM before the school moves over
// (docs/ТЗ_CRM.md, 16.2). Reads both, changes neither. Returns
//   result  figures: totals, open deals by stage and by manager, loss reasons,
//           payments, how many differences of each kind
//   items   the differences themselves, one row each (crm_transfer_items)

import { studentDebt, paidTotal } from '../../../shared/paymentPlan.js'
import { normalizePhones } from '../../lib/phone.js'
import { erasedRefs } from '../erase.js'
import { listReasons } from '../lossReasons.js'
import { reasonByText } from '../returns.js'
import { loadRules } from '../rules.js'
import { POSTPAY_NAME } from '../stages.js'
import { amoEmployees, amoField, matchUsers, pages } from './amoReader.js'
import { lastImportAt, modeOf, pilotCheck } from './mode.js'

const WON = 142
const LOST = 143
const PER_KIND = 5000 // rows kept of one kind; the true number is in result.counts
const MINUTE = 60_000

// The order in which they are worth looking at; the page and the file follow it
export const KINDS = [
  'user_unknown',                                                   // amo user without an employee
  'lead_missing', 'lead_stage', 'lead_owner', 'lead_gone', 'lead_deleted', 'lead_no_phone',
  'contact_missing', 'task_missing', 'task_differs', 'task_closed',
  'pay_no_student', 'pay_several', 'pay_no_debt', 'pay_sum', 'pay_no_deal',
]

const tail = (phone) => String(phone || '').slice(-9)
const day = (at) => (at ? new Date(new Date(at).getTime() + 5 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : '')
const unix = (s) => (s ? s * 1000 : 0)

export async function checkTransfer({ pool, tenantId, amo, onProgress = () => {} }) {
  const rules = await loadRules(pool, tenantId)
  const mode = modeOf(rules)
  const isPilot = await pilotCheck(pool, tenantId, mode)
  const since = await lastImportAt(pool, tenantId)

  // ─── amoCRM: only what is compared, the rest is thrown away at once ───
  const users = []
  for await (const batch of pages(amo, '/api/v4/users', 'users')) users.push(...batch.map(u => ({ id: u.id, name: u.name || '' })))
  const userName = new Map(users.map(u => [u.id, u.name]))
  const userMap = matchUsers(users, await amoEmployees(pool, tenantId))

  const amoStages = new Map() // `${pipeline}:${status}` → { stage, pipeline }
  const amoPipelines = (await amo.get('/api/v4/leads/pipelines'))?._embedded?.pipelines || []
  for (const p of amoPipelines) for (const s of p._embedded?.statuses || []) amoStages.set(`${p.id}:${s.id}`, { stage: s.name, pipeline: p.name })

  const amoContacts = new Map()
  for await (const batch of pages(amo, '/api/v4/contacts', 'contacts')) {
    for (const c of batch) amoContacts.set(c.id, { name: c.name || '', phones: normalizePhones(amoField(c, 'PHONE')) })
    onProgress('contacts', amoContacts.size)
  }
  const amoLeads = new Map()
  for await (const batch of pages(amo, '/api/v4/leads?with=contacts,loss_reason', 'leads')) {
    for (const l of batch) {
      const main = (l._embedded?.contacts || []).find(c => c.is_main) || l._embedded?.contacts?.[0]
      amoLeads.set(l.id, {
        id: l.id, name: l.name || '', key: `${l.pipeline_id}:${l.status_id}`, pipeline: l.pipeline_id, open: l.status_id !== WON && l.status_id !== LOST, lost: l.status_id === LOST,
        user: l.responsible_user_id, price: Number(l.price) || 0, contact: main?.id || null, updated: unix(l.updated_at), reason: l._embedded?.loss_reason?.[0]?.name || null,
      })
    }
    onProgress('leads', amoLeads.size)
  }
  const amoTasks = new Map() // open ones
  for await (const batch of pages(amo, '/api/v4/tasks?filter[is_completed]=0', 'tasks')) {
    for (const t of batch) {
      if (t.is_completed) continue
      amoTasks.set(t.id, { id: t.id, text: t.text || '', due: unix(t.complete_till), user: t.responsible_user_id, lead: t.entity_type === 'leads' ? t.entity_id : null, contact: t.entity_type === 'contacts' ? t.entity_id : null })
    }
    onProgress('tasks', amoTasks.size)
  }
  onProgress('compare', 0)

  // ─── The CRM ──────────────────────────────────────────────────────────
  const q = async (sql, params = []) => (await pool.query(sql, [tenantId, ...params])).rows
  const [stages, employees, leads, contacts, tasks, goneContacts, goneLeads, students, payments, reasons, moves] = [
    await q(`SELECT s.id, coalesce(s.merged_into, s.id) AS final, s.amo_id, s.name, s.kind, s.sort, s.pipeline_id, p.amo_id AS pipeline_amo, p.name AS pipeline, p.code, p.sort AS pipeline_sort
               FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id WHERE s.tenant_id = $1`),
    await q(`SELECT id, data->>'name' AS name, data->>'branch' AS branch FROM employees WHERE tenant_id = $1`),
    await q(`SELECT l.id, l.amo_id, l.title, l.contact_id, l.stage_id, l.stage_by_system, l.stage_changed_at, l.responsible_id, l.deleted_at, l.merged_into, l.branch_id,
                    l.custom->>'amoCopyId' AS copy_id, s.kind = 'open' AS open, c.name AS contact, c.phones
               FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id LEFT JOIN crm_contacts c ON c.id = l.contact_id WHERE l.tenant_id = $1`),
    await q('SELECT id, amo_id, deleted_at, merged_into FROM crm_contacts WHERE tenant_id = $1'),
    await q('SELECT id, amo_id, done_at, due_at, assignee_id, text, lead_id FROM crm_tasks WHERE tenant_id = $1'),
    await erasedRefs(pool, 'amo_contact', tenantId), await erasedRefs(pool, 'amo_lead', tenantId),
    await q(`SELECT id, data, phone_digits, status FROM students WHERE tenant_id = $1`),
    await q(`SELECT student_id, amount, coalesce(data->>'cancelled', 'false') = 'true' AS cancelled FROM payments WHERE tenant_id = $1 AND type = 'income' AND student_id IS NOT NULL`),
    await listReasons(pool, tenantId),
    // moved here by a person or a rule, not by the import, since the last transfer
    await q(`SELECT lead_id, max(created_at) AS at FROM crm_activities WHERE tenant_id = $1 AND type = 'stage_change' AND amo_key IS NULL AND created_at > $2 GROUP BY 1`, [since || new Date(0)]),
  ]
  const stageById = new Map(stages.map(s => [s.id, s]))
  const stageByAmo = new Map(stages.filter(s => s.amo_id !== null && s.pipeline_amo !== null).map(s => [`${s.pipeline_amo}:${s.amo_id}`, stageById.get(s.final) || s]))
  const employee = new Map(employees.map(e => [e.id, e]))
  const leadByAmo = new Map()
  for (const l of leads) { if (l.amo_id !== null) leadByAmo.set(l.amo_id, l); else if (l.copy_id) leadByAmo.set(Number(l.copy_id), l) }
  const leadById = new Map(leads.map(l => [l.id, l]))
  const contactByAmo = new Map(contacts.filter(c => c.amo_id !== null).map(c => [c.amo_id, c]))
  const taskByAmo = new Map(tasks.filter(t => t.amo_id !== null).map(t => [t.amo_id, t]))
  const movedHere = new Set(moves.map(m => m.lead_id))
  const pilot = (l) => isPilot(l.branch_id, employee.get(l.responsible_id)?.branch)
  const person = (id) => employee.get(id)?.name || '—'

  const counts = Object.fromEntries(KINDS.map(k => [k, 0]))
  const items = []
  const add = (kind, item) => { if (++counts[kind] <= PER_KIND) items.push({ kind, ...item }) }
  const amoStageName = (key) => { const s = amoStages.get(key); return s ? `${s.pipeline} · ${s.stage}` : '—' }
  const crmStageName = (id) => { const s = stageById.get(id); return s ? `${s.pipeline} · ${s.name}` : '—' }

  // ─── Deals ────────────────────────────────────────────────────────────
  const openOfUser = new Map()
  let amoOpen = 0
  let kept = 0
  for (const a of amoLeads.values()) {
    if (goneLeads.has(String(a.id)) || goneContacts.has(String(a.contact))) continue // erased on the person's request
    if (a.open) { amoOpen++; openOfUser.set(a.user, (openOfUser.get(a.user) || 0) + 1) }
    const who = amoContacts.get(a.contact)
    const base = { name: who?.name || a.name, amoLead: a.id, amoContact: a.contact }
    if (a.open && !who?.phones.length) add('lead_no_phone', { ...base, leadId: leadByAmo.get(a.id)?.id, inAmo: amoStageName(a.key) })
    const own = leadByAmo.get(a.id)
    if (!own) { if (amoStages.has(a.key)) add('lead_missing', { ...base, inAmo: amoStageName(a.key) }); continue }
    const l = own.merged_into ? leadById.get(own.merged_into) : own
    if (!l || own.merged_into) { kept++; continue } // folded into another deal: that one is compared
    const both = { ...base, leadId: l.id, contactId: l.contact_id }
    if (l.deleted_at) { if (a.open) add('lead_deleted', { ...both, inAmo: amoStageName(a.key) }); continue }
    if (pilot(l) || l.amo_id === null) { kept++; continue } // worked on here, amo is behind on purpose
    const stage = stageByAmo.get(a.key)
    if (stage && l.stage_id !== stage.id && !l.stage_by_system) {
      add('lead_stage', { ...both, inAmo: amoStageName(a.key), inCrm: crmStageName(l.stage_id), side: movedHere.has(l.id) ? 'crm' : 'amo' })
    }
    const owner = userMap.get(a.user)
    if (a.open && owner && l.responsible_id !== owner) add('lead_owner', { ...both, inAmo: userName.get(a.user), inCrm: l.responsible_id ? person(l.responsible_id) : '—' })
  }
  for (const l of leads) {
    if (l.amo_id === null || l.deleted_at || amoLeads.has(l.amo_id) || pilot(l)) continue
    add('lead_gone', { name: l.contact || l.title, amoLead: l.amo_id, leadId: l.id, contactId: l.contact_id, inCrm: crmStageName(l.stage_id) })
  }
  for (const u of users) {
    if (!userMap.has(u.id) && openOfUser.get(u.id)) add('user_unknown', { name: u.name, inAmo: String(openOfUser.get(u.id)) })
  }

  // ─── Contacts ─────────────────────────────────────────────────────────
  let amoContactsAlive = 0
  for (const [id, c] of amoContacts) {
    if (goneContacts.has(String(id))) continue
    amoContactsAlive++
    if (!contactByAmo.has(id)) add('contact_missing', { name: c.name, amoContact: id, inAmo: c.phones.map(p => `+${p}`).join(', ') })
  }

  // ─── Tasks still to be done ───────────────────────────────────────────
  for (const t of amoTasks.values()) {
    if (goneLeads.has(String(t.lead)) || goneContacts.has(String(t.contact))) continue
    const deal = t.lead ? amoLeads.get(t.lead) : null
    const mine = t.lead ? leadByAmo.get(t.lead) : null
    if (mine && (mine.merged_into || pilot(mine))) continue
    const base = { name: amoContacts.get(t.contact || deal?.contact)?.name || deal?.name || '', amoLead: t.lead, amoContact: t.contact || deal?.contact, leadId: mine?.id, inAmo: `${t.text || 'Задача'} · ${day(t.due)} · ${userName.get(t.user) || '—'}` }
    const own = taskByAmo.get(t.id)
    if (!own) { add('task_missing', base); continue }
    const owner = userMap.get(t.user)
    if (own.done_at || Math.abs(new Date(own.due_at) - t.due) > MINUTE || (owner && own.assignee_id !== owner)) {
      add('task_differs', { ...base, side: own.done_at ? 'done' : null, inCrm: own.done_at ? null : `${own.text} · ${day(own.due_at)} · ${own.assignee_id ? person(own.assignee_id) : '—'}` })
    }
  }
  for (const t of tasks) {
    if (t.amo_id === null || t.done_at || amoTasks.has(t.amo_id)) continue
    const l = leadById.get(t.lead_id)
    if (l && (pilot(l) || l.deleted_at)) continue
    add('task_closed', { name: l?.contact || l?.title || '', amoLead: l?.amo_id, leadId: l?.id, contactId: l?.contact_id, inCrm: `${t.text} · ${day(t.due_at)} · ${t.assignee_id ? person(t.assignee_id) : '—'}` })
  }

  // ─── «Контроль постоплат»: amo's deals against the payments ────────────
  const paidBy = new Map()
  for (const p of payments) paidBy.set(p.student_id, [...(paidBy.get(p.student_id) || []), { type: 'income', amount: Number(p.amount) || 0, cancelled: p.cancelled }])
  const debtors = new Map() // student id → { name, debt }
  const byPhone = new Map()
  for (const s of students) {
    const paid = paidTotal(paidBy.get(s.id))
    const debt = Math.round(studentDebt(s.data, paid))
    const row = { id: s.id, name: s.data.name || '', debt, active: s.status !== 'archived' }
    // without a payment there was no sale: nothing to collect
    if (debt > 0 && paid > 0 && row.active) debtors.set(s.id, row)
    const t = tail(s.phone_digits)
    if (t.length === 9) byPhone.set(t, [...(byPhone.get(t) || []), row])
  }
  const coded = stages.some(s => s.code === 'postpay' && s.pipeline_amo !== null)
  const postpay = new Set(amoPipelines.filter(p => (coded ? stages.some(s => s.code === 'postpay' && s.pipeline_amo === p.id) : POSTPAY_NAME.test(p.name || ''))).map(p => p.id))
  const pay = { deals: 0, sumAmo: 0, sumPayments: [...debtors.values()].reduce((n, s) => n + s.debt, 0), debtors: debtors.size, matched: 0 }
  const covered = new Set()
  const money = (n) => Number(n).toLocaleString('ru-RU').replace(/[\u00a0\u202f]/g, ' ')
  for (const a of amoLeads.values()) {
    if (!postpay.has(a.pipeline) || !a.open || goneLeads.has(String(a.id)) || goneContacts.has(String(a.contact))) continue
    pay.deals++
    pay.sumAmo += a.price
    const who = amoContacts.get(a.contact)
    const own = leadByAmo.get(a.id)
    const base = { name: who?.name || a.name, amoLead: a.id, amoContact: a.contact, leadId: own?.merged_into || own?.id, contactId: own?.contact_id, inAmo: `${amoStages.get(a.key)?.stage || '—'} · ${money(a.price)}` }
    const found = [...new Map((who?.phones || []).flatMap(p => byPhone.get(tail(p)) || []).map(s => [s.id, s])).values()]
    const owing = found.filter(s => debtors.has(s.id))
    for (const s of owing) covered.add(s.id)
    if (!found.length) { add('pay_no_student', base); continue }
    if (owing.length > 1) { add('pay_several', { ...base, studentId: owing[0].id, inCrm: owing.map(s => `${s.name}: ${money(s.debt)}`).join('; ') }); continue }
    if (!owing.length) { add('pay_no_debt', { ...base, studentId: found[0].id, inCrm: found.map(s => s.name).join(', ') }); continue }
    if (a.price && a.price !== owing[0].debt) add('pay_sum', { ...base, studentId: owing[0].id, inCrm: `${owing[0].name}: ${money(owing[0].debt)}` })
    else pay.matched++
  }
  for (const s of debtors.values()) if (!covered.has(s.id)) add('pay_no_deal', { name: s.name, studentId: s.id, inCrm: money(s.debt) })

  // ─── Figures side by side ─────────────────────────────────────────────
  // Only what amo knows about: deals born in the CRM have nothing to be compared with
  const living = leads.filter(l => !l.deleted_at)
  const alive = living.filter(l => l.amo_id !== null || l.copy_id)
  const byStage = new Map()
  const stageRow = (key, name, pipeline, sort) => { if (!byStage.has(key)) byStage.set(key, { stage: name, pipeline, sort, amo: 0, crm: 0 }); return byStage.get(key) }
  const byManager = new Map()
  const managerRow = (key, name) => { if (!byManager.has(key)) byManager.set(key, { name, amo: 0, crm: 0 }); return byManager.get(key) }
  for (const a of amoLeads.values()) {
    if (!a.open || goneLeads.has(String(a.id)) || goneContacts.has(String(a.contact))) continue
    const s = stageByAmo.get(a.key)
    const raw = amoStages.get(a.key)
    stageRow(s?.id || a.key, s?.name || raw?.stage || '—', s?.pipeline || raw?.pipeline || '—', s ? [s.pipeline_sort, s.sort] : [1e6, 0]).amo++
    const owner = userMap.get(a.user)
    managerRow(owner || `amo:${a.user}`, owner ? person(owner) : userName.get(a.user) || '—').amo++
  }
  for (const l of alive) {
    if (!l.open) continue
    const s = stageById.get(l.stage_id)
    stageRow(s.id, s.name, s.pipeline, [s.pipeline_sort, s.sort]).crm++
    managerRow(l.responsible_id || 'none', l.responsible_id ? person(l.responsible_id) : null).crm++
  }
  const lost = new Map()
  for (const a of amoLeads.values()) if (a.lost) lost.set(a.reason, (lost.get(a.reason) || 0) + 1)

  return {
    items,
    result: {
      mode: mode.mode, counts, kept, lastImport: since,
      totals: {
        leads: [[...amoLeads.keys()].filter(id => !goneLeads.has(String(id))).length, alive.length],
        open: [amoOpen, alive.filter(l => l.open).length],
        contacts: [amoContactsAlive, contacts.filter(c => !c.deleted_at && c.amo_id !== null).length],
        tasks: [amoTasks.size, tasks.filter(t => !t.done_at && t.amo_id !== null).length],
      },
      onlyCrm: living.length - alive.length,
      stages: [...byStage.values()].sort((a, b) => a.sort[0] - b.sort[0] || a.sort[1] - b.sort[1]).map(({ sort, ...r }) => r),
      managers: [...byManager.values()].sort((a, b) => b.amo - a.amo || b.crm - a.crm),
      reasons: [...lost].map(([name, n]) => ({ name, n, ours: name ? reasonByText(name, reasons)?.nameRu || null : null })).sort((a, b) => b.n - a.n),
      postpay: { found: postpay.size > 0, ...pay },
    },
  }
}
