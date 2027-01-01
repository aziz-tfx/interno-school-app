// What the app needs to show "what's waiting for me" and the whole story of
// one client, without the browser loading the CRM to work it out.
//
//   GET /api/notifications
//       The CRM side of the notification centre (the bell): new leads nobody
//       answered yet, my overdue tasks, tasks other people gave me and — for
//       the school's admins — dialogs the AI agent handed to a human.
//       These are derived from current data, nothing is stored: an item
//       disappears by itself once it is dealt with (lead answered, task done).
//       What the automation rules did and tell this person about (a request
//       passed on, nobody on the line…) is stored in crm_notices.
//       Payments, signed contracts and attendance are added by the frontend
//       from the data it already has.
//
//   GET /api/crm/students/:studentId/history
//       The CRM history of a student for the client card: their contact(s),
//       deals and the timeline of calls, messages, notes and stage moves.
//       Contacts are matched by the link made at the sale (student_id) and by
//       phone, so a student whose deal was never linked still gets a history.

import { notFound } from '../lib/errors.js'
import { isAdmin, isStudent } from '../collections.js'
import { normalizePhone } from '../lib/phone.js'
import { mapContact, mapLead, mapActivity, ACTIVITIES } from '../crm/service.js'
import { CRM_LIVE_ROLES, crmContext, redactLead, redactContact, redactActivity } from '../crm/access.js'
import { NOT_POSTPAY, NOT_RETURN } from '../crm/service.js'
import { CHAT_WAITS } from './crm/today.js'

// How far back "new" goes. Older things belong to reports, not to a bell.
const NEW_LEAD_DAYS = 7
const NEW_TASK_DAYS = 3
const HANDOFF_DAYS = 3
const PER_KIND = 30
const NOTICE_DAYS = 3

export default async function workdayRoutes(app, { pool }) {
  const auth = { preHandler: [app.authenticate] }
  const T = (req) => req.user.tenantId
  const me = (req) => req.user.employeeId

  app.get('/api/notifications', auth, async (req) => {
    if (isStudent(req.user)) return { items: [] }
    const items = []
    const tenantId = T(req)

    // 403 here only means "no CRM part in this person's bell"
    const crm = CRM_LIVE_ROLES.has(req.user.role) ? await crmContext(pool, req.user).catch((err) => {
      if (err.statusCode === 403) return null
      throw err
    }) : null
    if (crm) {
      const { scope } = crm
      const newLead = [tenantId, me(req), NEW_LEAD_DAYS]
      const late = [tenantId, me(req)]
      const given = [tenantId, me(req), NEW_TASK_DAYS]
      const told = [tenantId, me(req), NOTICE_DAYS]
      const chatParams = [tenantId, me(req), NOTICE_DAYS]
      const [leads, overdue, assigned, notices, chats] = await Promise.all([
        // Came in and nobody has reacted: mine, or not assigned to anyone yet.
        // A deal I created myself is not news to me.
        pool.query(`
          SELECT l.id, l.title, l.source, l.created_at, l.responsible_id, c.name AS contact_name
            FROM crm_leads l
            JOIN crm_stages s ON s.id = l.stage_id
            LEFT JOIN crm_contacts c ON c.id = l.contact_id
           WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND s.kind = 'open'
             AND l.first_response_at IS NULL AND ${NOT_POSTPAY('l')} AND ${NOT_RETURN('l')}
             AND l.created_at > now() - make_interval(days => $3)
             AND l.created_by IS DISTINCT FROM $2
             AND (l.responsible_id = $2 OR l.responsible_id IS NULL)
             AND ${scope.lead(newLead)}
           ORDER BY l.created_at DESC LIMIT ${PER_KIND}`, newLead),
        pool.query(`
          SELECT t.id, t.text, t.due_at, t.lead_id, l.title AS lead_title, ${scope.lead(late)} AS seen
            FROM crm_tasks t LEFT JOIN crm_leads l ON l.id = t.lead_id
           WHERE t.tenant_id = $1 AND t.assignee_id = $2 AND t.done_at IS NULL AND t.due_at < now()
             AND (l.id IS NULL OR l.deleted_at IS NULL)
           ORDER BY t.due_at DESC LIMIT ${PER_KIND}`, late),
        pool.query(`
          SELECT t.id, t.text, t.due_at, t.created_at, t.created_by, t.lead_id, l.title AS lead_title, ${scope.lead(given)} AS seen
            FROM crm_tasks t LEFT JOIN crm_leads l ON l.id = t.lead_id
           WHERE t.tenant_id = $1 AND t.assignee_id = $2 AND t.done_at IS NULL AND t.due_at >= now()
             AND t.created_by IS NOT NULL AND t.created_by <> $2
             AND t.created_at > now() - make_interval(days => $3)
             AND (l.id IS NULL OR l.deleted_at IS NULL)
           ORDER BY t.created_at DESC LIMIT ${PER_KIND}`, given),
        pool.query(`
          SELECT n.*, ${scope.lead(told)} AS seen FROM crm_notices n LEFT JOIN crm_leads l ON l.id = n.lead_id
           WHERE n.tenant_id = $1 AND n.employee_id = $2 AND n.created_at > now() - make_interval(days => $3) AND l.deleted_at IS NULL
           ORDER BY n.created_at DESC LIMIT ${PER_KIND}`, told),
        // A client waits in a chat: mine, or nobody's; a new request is told about above
        !crm.rules.chats.enabled || !scope.canChat ? { rows: [] } : pool.query(`
          SELECT v.id, v.waiting_since, v.handoff_reason, h.type, coalesce(nullif(c.name, ''), v.name) AS name
            FROM crm_conversations v JOIN crm_channels h ON h.id = v.channel_id JOIN crm_contacts c ON c.id = v.contact_id
            LEFT JOIN crm_leads l ON l.id = v.lead_id AND l.deleted_at IS NULL
           WHERE v.tenant_id = $1 AND ${CHAT_WAITS} AND v.waiting_since > now() - make_interval(days => $3)
             AND coalesce(CASE WHEN l.id IS NULL THEN c.responsible_id ELSE l.responsible_id END, $2) = $2
             AND NOT (l.id IS NOT NULL AND l.first_response_at IS NULL AND l.created_by IS NULL AND v.handoff_reason IS NULL)
             AND ${scope.chat(chatParams)}
           ORDER BY v.waiting_since DESC LIMIT ${PER_KIND}`, chatParams),
      ])
      // A task may be mine while its deal is a colleague's
      const dealOf = (r) => (r.seen ? { leadId: r.lead_id, leadTitle: redactLead(scope, { title: r.lead_title }).title } : { leadId: null, leadTitle: null })
      for (const r of leads.rows) {
        items.push({
          id: `lead_new:${r.id}`, type: 'lead_new', at: r.created_at,
          leadId: r.id, title: redactLead(scope, { title: r.contact_name || r.title || '' }).title, source: r.source,
          unassigned: !r.responsible_id,
        })
      }
      for (const r of chats.rows) {
        items.push({ id: `chat_waiting:${r.id}:${r.waiting_since.getTime()}`, type: 'chat_waiting', at: r.waiting_since, chatId: r.id, title: redactLead(scope, { title: r.name }).title, channel: r.type, reason: r.handoff_reason })
      }
      for (const r of notices.rows) {
        items.push({ id: `notice:${r.id}`, type: r.type, at: r.created_at, leadId: r.seen ? r.lead_id : null, ...r.data, ...(r.data.title && { title: redactLead(scope, { title: r.data.title }).title }) })
      }
      for (const r of overdue.rows) {
        items.push({
          id: `task_overdue:${r.id}`, type: 'task_overdue', at: r.due_at,
          taskId: r.id, ...dealOf(r), title: r.text,
        })
      }
      for (const r of assigned.rows) {
        items.push({
          id: `task_new:${r.id}`, type: 'task_new', at: r.created_at,
          taskId: r.id, ...dealOf(r), title: r.text,
          dueAt: r.due_at, authorId: r.created_by,
        })
      }
    }

    // The agent stopped answering and waits for a person. Only the fields the
    // bell shows are read — the document also holds the whole conversation.
    if (isAdmin(req.user)) {
      const since = new Date(Date.now() - HANDOFF_DAYS * 86400_000).toISOString()
      const { rows } = await pool.query(`
        SELECT id, data->>'handoffReason' AS reason, data->>'updatedAt' AS updated_at,
               data->>'contactName' AS contact_name, data->>'channel' AS channel
          FROM ai_agent_conversations
         WHERE tenant_id = $1 AND data->>'paused' = 'true' AND data->>'handoffReason' IS NOT NULL
           AND data->>'updatedAt' > $2
         ORDER BY data->>'updatedAt' DESC LIMIT ${PER_KIND}`, [tenantId, since])
      for (const r of rows) {
        items.push({
          id: `ai_handoff:${r.id}`, type: 'ai_handoff', at: r.updated_at,
          title: r.contact_name || '', reason: r.reason, channel: r.channel,
        })
      }
    }

    return { items }
  })

  app.get('/api/crm/students/:studentId/history', {
    preHandler: [app.authenticate, async (req) => {
      // to everyone outside the CRM this page doesn't exist
      req.crm = await crmContext(pool, req.user).catch((err) => { throw err.statusCode === 403 ? notFound() : err })
    }],
  }, async (req) => {
    const tenantId = T(req)
    const { rows: [student] } = await pool.query(
      'SELECT id, phone_digits FROM students WHERE id = $1 AND tenant_id = $2',
      [String(req.params.studentId), tenantId]
    )
    if (!student) throw notFound('Ученик не найден')

    // Too short to be a phone number → would match half the contacts
    const phone = student.phone_digits?.length >= 9 ? normalizePhone(student.phone_digits) : ''
    const { scope } = req.crm
    const cParams = [tenantId, student.id, phone]
    const { rows: contacts } = await pool.query(`
      SELECT c.* FROM crm_contacts c
       WHERE c.tenant_id = $1 AND c.deleted_at IS NULL
         AND (c.student_id = $2 OR ($3 <> '' AND c.phones @> ARRAY[$3]::text[]))
         AND ${scope.contact(cParams)}
       ORDER BY (c.student_id = $2) DESC NULLS LAST, c.created_at
       LIMIT 5`, cParams)
    const contactIds = contacts.map(c => c.id)

    // Deals of those contacts, plus deals linked to the student directly
    const lParams = [tenantId, student.id, contactIds]
    const { rows: leads } = await pool.query(`
      SELECT l.*, s.name AS stage_name, s.kind AS stage_kind, s.color AS stage_color
        FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
       WHERE l.tenant_id = $1 AND l.deleted_at IS NULL
         AND (l.student_id = $2 OR l.contact_id = ANY($3::uuid[]))
         AND ${scope.lead(lParams)}
       ORDER BY l.created_at DESC LIMIT 50`, lParams)
    const leadIds = leads.map(l => l.id)

    const limit = Math.min(Number(req.query.limit) || 200, 500)
    const aParams = [tenantId, contactIds, leadIds]
    const seen = scope.all ? '' : `AND (a.lead_id IS NULL OR ${scope.lead(aParams)})`
    const { rows: activities } = (contactIds.length || leadIds.length)
      ? await pool.query(`
          SELECT ${ACTIVITIES.fields}, l.title AS lead_title
            FROM ${ACTIVITIES.from} LEFT JOIN crm_leads l ON l.id = a.lead_id
           WHERE a.tenant_id = $1 AND (a.contact_id = ANY($2::uuid[]) OR a.lead_id = ANY($3::uuid[])) ${seen}
           ORDER BY a.created_at DESC LIMIT ${limit}`, aParams)
      : { rows: [] }

    return {
      contacts: contacts.map(c => redactContact(scope, mapContact(c))),
      leads: leads.map(l => ({
        ...redactLead(scope, mapLead(l)), stage: { name: l.stage_name, kind: l.stage_kind, color: l.stage_color },
      })),
      activities: activities.map(a => redactActivity(scope, { ...mapActivity(a), leadTitle: a.lead_title })),
    }
  })
}
