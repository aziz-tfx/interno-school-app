// Doubles that came with the years of amoCRM: contacts with one phone and
// several open deals of one contact in one funnel. They are put together
// before the school works in the CRM; only then can the database refuse a
// second open deal (docs/ТЗ_CRM.md, 14.3).
//
// Nothing is lost by folding a deal: notes, calls, tasks, files, chats and
// bookings move to the main one, the folded deal is hidden and points to it
// (merged_into). Its way through the stages stays with it, or the funnel would
// count one client twice.

import { badRequest, notFound } from '../../lib/errors.js'
import { addActivity, mergeContacts } from '../service.js'

// A deal that holds money is never folded into another
const MONEY = `(l.sale_state IS NOT NULL OR l.payment_id IS NOT NULL OR EXISTS (SELECT 1 FROM payment_plans pp WHERE pp.lead_id = l.id))`

/** [{ contactId, name, pipeline, byHand, deals: [the main one first] }] */
export async function leadDoubles(db, tenantId, { leadIds = null } = {}) {
  const { rows } = await db.query(
    `SELECT l.id, l.title, l.amount, l.created_at, l.last_activity_at, l.responsible_id, l.student_id, l.amo_id, l.contact_id, l.pipeline_id,
            s.name AS stage, p.name AS pipeline, c.name AS contact, ${MONEY} AS money,
            (SELECT count(*)::int FROM crm_tasks t WHERE t.lead_id = l.id AND t.done_at IS NULL) AS tasks
       FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id JOIN crm_contacts c ON c.id = l.contact_id
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND s.kind = 'open'
        AND EXISTS (SELECT 1 FROM crm_leads x JOIN crm_stages xs ON xs.id = x.stage_id
                     WHERE x.contact_id = l.contact_id AND x.pipeline_id = l.pipeline_id AND x.id <> l.id AND x.deleted_at IS NULL AND xs.kind = 'open')
        AND ($2::uuid[] IS NULL OR l.contact_id IN (SELECT contact_id FROM crm_leads WHERE tenant_id = $1 AND id = ANY($2::uuid[])))
      -- the main one: with money, then the furthest stage, then the latest work
      ORDER BY l.contact_id, l.pipeline_id, ${MONEY} DESC, s.sort DESC, coalesce(l.last_activity_at, l.created_at) DESC, l.created_at`, [tenantId, leadIds])
  const groups = new Map()
  for (const r of rows) {
    const key = `${r.contact_id}:${r.pipeline_id}`
    if (!groups.has(key)) groups.set(key, { contactId: r.contact_id, name: r.contact, pipeline: r.pipeline, deals: [] })
    groups.get(key).deals.push({
      id: r.id, title: r.title, stage: r.stage, amount: Number(r.amount) || 0, createdAt: r.created_at, lastActivityAt: r.last_activity_at,
      responsibleId: r.responsible_id, studentId: r.student_id, amoId: r.amo_id, money: r.money, tasks: r.tasks,
    })
  }
  return [...groups.values()].map(g => ({
    ...g,
    // two deals with money, or two different students of one parent: only a person can tell
    byHand: g.deals.filter(d => d.money).length > 1 || new Set(g.deals.map(d => d.studentId).filter(Boolean)).size > 1,
  }))
}

const digitsless = (name) => String(name || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}]+/gu, ' ').trim()

/**
 * Contacts with one phone. `same` — the same name too (or none), so they can
 * be put together at once; the others are for a person: a mother and a son
 * may leave one number.
 */
export async function contactDoubles(db, tenantId) {
  const { rows } = await db.query(
    `SELECT ph AS phone, json_agg(json_build_object('id', c.id, 'name', c.name, 'studentId', c.student_id, 'telegram', c.telegram_id, 'instagram', c.instagram)
              ORDER BY c.student_id IS NULL, c.created_at) AS contacts
       FROM crm_contacts c, unnest(c.phones) ph
      WHERE c.tenant_id = $1 AND c.deleted_at IS NULL AND length(ph) >= 9
      GROUP BY ph HAVING count(*) > 1 ORDER BY ph`, [tenantId])
  return rows.map(({ phone, contacts }) => {
    const names = new Set(contacts.map(c => digitsless(c.name)).filter(Boolean))
    const one = (key) => new Set(contacts.map(c => c[key]).filter(Boolean)).size <= 1
    return { phone, contacts, same: names.size <= 1 && one('studentId') && one('telegram') && one('instagram') }
  })
}

const AT_ONCE = 500 // groups in one request: a few seconds

/** Puts together the groups of `same` contacts: { folded: cards, left: groups for the next request }. */
export async function mergeSameContacts(db, tenantId, authorId) {
  const groups = (await contactDoubles(db, tenantId)).filter(g => g.same)
  let folded = 0
  const gone = new Set()
  for (const g of groups.slice(0, AT_ONCE)) {
    const [main, ...rest] = g.contacts.map(c => c.id).filter(id => !gone.has(id))
    if (!main || !rest.length) continue
    await mergeContacts(db, tenantId, main, rest, authorId)
    for (const id of rest) gone.add(id)
    folded += rest.length
  }
  return { folded, left: Math.max(0, groups.length - AT_ONCE) }
}

/** The same for open deals: every group a person needn't decide on. */
export async function mergeAllLeads(db, tenantId, authorId) {
  const groups = (await leadDoubles(db, tenantId)).filter(g => !g.byHand)
  let folded = 0
  for (const { deals: [main, ...rest] } of groups.slice(0, AT_ONCE)) folded += await mergeLeads(db, tenantId, main.id, rest.map(d => d.id), authorId)
  return { folded, left: Math.max(0, groups.length - AT_ONCE) }
}

/** Folds the deals `ids` into `id`, inside the caller's transaction. */
export async function mergeLeads(db, tenantId, id, ids, authorId = null) {
  const { rows } = await db.query(
    `SELECT l.*, s.kind, ${MONEY} AS money FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
      WHERE l.tenant_id = $1 AND l.id = ANY($2::uuid[]) AND l.deleted_at IS NULL ORDER BY l.id FOR UPDATE OF l`, [tenantId, [id, ...ids]])
  const target = rows.find(l => l.id === id)
  const sources = ids.map(x => rows.find(l => l.id === x)).filter(Boolean)
  if (!target || !ids.length || sources.length !== ids.length || ids.includes(id)) throw notFound('Сделка не найдена')
  for (const s of sources) {
    if (!s.contact_id || s.contact_id !== target.contact_id || s.pipeline_id !== target.pipeline_id || s.kind !== 'open' || target.kind !== 'open') {
      throw badRequest('Объединить можно только открытые сделки одного клиента в одной воронке')
    }
    if (s.money) throw badRequest(`У сделки «${s.title}» есть оплата или график — она должна остаться главной`)
    if (s.student_id && target.student_id && s.student_id !== target.student_id) throw badRequest('Сделки привязаны к разным ученикам')
  }
  const move = (table, where = '') => db.query(`UPDATE ${table} SET lead_id = $1 WHERE lead_id = ANY($2::uuid[]) ${where}`, [id, ids])
  await move('crm_activities', `AND type <> 'stage_change'`)
  for (const table of ['crm_tasks', 'crm_files', 'crm_calls', 'crm_conversations', 'crm_notices']) await move(table)
  // booked on the same lesson from both deals: one booking is enough
  for (const source of ids) {
    await db.query(
      `UPDATE crm_lesson_bookings b SET lead_id = $1 WHERE b.lead_id = $2 AND (b.status IN ('moved', 'cancelled')
          OR NOT EXISTS (SELECT 1 FROM crm_lesson_bookings x WHERE x.lesson_id = b.lesson_id AND x.lead_id = $1 AND x.status NOT IN ('moved', 'cancelled')))`, [id, source])
    await db.query(`UPDATE crm_lesson_bookings SET status = 'cancelled' WHERE lead_id = $1 AND status NOT IN ('moved', 'cancelled')`, [source])
  }
  await db.query('UPDATE crm_leads SET parent_lead_id = $1 WHERE parent_lead_id = ANY($2::uuid[]) AND id <> $1', [id, ids])

  const first = (key) => target[key] ?? sources.find(s => s[key])?.[key] ?? null
  const fields = Object.assign({}, ...sources.map(s => s.custom?.fields || {}), target.custom?.fields || {})
  const latest = [target, ...sources].map(l => l.last_activity_at).filter(Boolean).sort((a, b) => b - a)[0] || null
  await db.query(
    `UPDATE crm_leads SET responsible_id = $2, branch_id = $3, course_id = $4, student_id = $5, amount = $6, tags = $7, last_activity_at = $8,
        custom = CASE WHEN $9::jsonb = '{}' THEN custom ELSE jsonb_set(custom, '{fields}', $9::jsonb) END WHERE id = $1`,
    [id, first('responsible_id'), first('branch_id'), first('course_id'), first('student_id'),
     Number(target.amount) || Math.max(0, ...sources.map(s => Number(s.amount) || 0)),
     [...new Set([...target.tags, ...sources.flatMap(s => s.tags)])], latest, fields])
  await db.query('UPDATE crm_leads SET deleted_at = coalesce(deleted_at, now()), merged_into = $1 WHERE id = ANY($2::uuid[]) OR merged_into = ANY($2::uuid[])', [id, ids])
  await addActivity(db, tenantId, {
    leadId: id, contactId: target.contact_id, type: 'system', authorId, body: `Объединены сделки: ${sources.map(s => s.title || '—').join(', ')}`, meta: { mergedLeads: ids },
  })
  return sources.length
}
