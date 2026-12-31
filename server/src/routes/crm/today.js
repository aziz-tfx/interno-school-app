// «Сегодня»: one queue of what to do now, most urgent first.
//
//   GET /api/crm/today?assigneeId=me (default) | all | <employee id>
//
//   missed   clients whose last call nobody picked up, returned or planned to
//   leads    requests nobody has answered yet and nobody has planned to
//   overdue, today   open tasks
//   idle     open deals without a task
//   lessons  open lessons today and tomorrow: whom to confirm (rule `lessons`)
//   returns  «Возврат лидов»: clients to come back to (rule `return_leads`)
//   team     per manager: open deals, no answer, no task, overdue (heads only)
//
// Each list is { total, items }. Nothing is stored: an item leaves the queue
// once it is dealt with. Unread messages join with their own stage of docs/ТЗ_CRM.md.

import { mapTask, needsNext, NOT_POSTPAY, NOT_RETURN } from '../../crm/service.js'
import { redactLead, redactContact, redactTask, CRM_MANAGER_ROLES } from '../../crm/access.js'
import { workHours } from '../../crm/rules.js'
import { lineState } from '../../crm/distribution.js'
import { crmGuards } from './guard.js'

const LIMIT = 50
const IDLE_LIMIT = 20
const NEW_LEAD_DAYS = 7 // older ones are not "new": they show up as deals without a task
const MISSED_DAYS = 3

const UNANSWERED = `l.first_response_at IS NULL AND ${NOT_POSTPAY('l')} AND ${NOT_RETURN('l')} AND l.created_by IS NULL AND l.created_at > now() - interval '${NEW_LEAD_DAYS} days'`
const NO_TASK = 'NOT EXISTS (SELECT 1 FROM crm_tasks xt WHERE xt.lead_id = l.id AND xt.done_at IS NULL)'
const DEAL = `l.id AS lead_id, l.title AS lead_title, l.source, l.course_id, l.branch_id, l.stage_id, l.responsible_id, l.student_id, l.sale_state,
  c.name AS contact_name, c.phones, c.instagram, c.telegram_username`
// Taking a free request also moves it from «Неразобранное» to «Новая заявка»
const TAKE_STAGE = `CASE WHEN s.code = 'inbox' THEN (SELECT n.id FROM crm_stages n WHERE n.pipeline_id = s.pipeline_id AND n.code = 'new') END`
// 23:59:59 of the school's day
const END_OF_DAY = `(((now() AT TIME ZONE 'Asia/Tashkent')::date + 1)::timestamp AT TIME ZONE 'Asia/Tashkent')`

export default async function crmTodayRoutes(app, { pool }) {
  const { crm } = crmGuards(app, pool)

  app.get('/api/crm/today', crm, async (req) => {
    const { scope, rules } = req.crm
    const tenantId = req.user.tenantId
    const who = String(req.query.assigneeId || 'me')
    const person = who === 'me' ? req.user.employeeId : who === 'all' ? null : who

    /** Runs a query limited to this person's deals (or free ones, with `free`). */
    const query = async (sql, { free = false, limit = LIMIT } = {}) => {
      const params = [tenantId]
      const bind = (v) => { params.push(v); return `$${params.length}` }
      const owner = person ? `(l.responsible_id = ${bind(person)}${free ? ' OR l.responsible_id IS NULL' : ''})` : 'true'
      const { rows } = await pool.query(sql({ bind, owner, seen: scope.lead(params), params, limit }), params)
      return { total: Number(rows[0]?.total || 0), rows }
    }
    const deal = (r) => redactLead(scope, {
      id: r.lead_id, title: r.lead_title, source: r.source, courseId: r.course_id, branchId: r.branch_id,
      stageId: r.stage_id, responsibleId: r.responsible_id, studentId: r.student_id, saleState: r.sale_state,
      contact: redactContact(scope, { name: r.contact_name || '', phones: r.phones || [], instagram: r.instagram, telegramUsername: r.telegram_username }),
    })

    const missedSql = ({ owner, seen, limit }) => `
      WITH last AS (
        SELECT DISTINCT ON (a.lead_id) a.lead_id, a.direction, a.meta, a.created_at FROM crm_activities a
         WHERE a.tenant_id = $1 AND a.type = 'call' AND a.lead_id IS NOT NULL AND a.created_at > now() - interval '${MISSED_DAYS} days'
         ORDER BY a.lead_id, a.created_at DESC)
      SELECT ${DEAL}, last.created_at AS at, count(*) OVER () AS total
        FROM last JOIN crm_leads l ON l.id = last.lead_id JOIN crm_stages s ON s.id = l.stage_id
        LEFT JOIN crm_contacts c ON c.id = l.contact_id
       WHERE last.direction = 'in' AND last.meta->>'answered' = 'false' AND l.deleted_at IS NULL AND s.kind = 'open'
         AND NOT EXISTS (SELECT 1 FROM crm_tasks xt WHERE xt.lead_id = l.id AND xt.created_at > last.created_at)
         AND ${owner} AND ${seen}
       ORDER BY last.created_at DESC LIMIT ${limit}`

    const leadsSql = ({ owner, seen, limit }) => `
      SELECT ${DEAL}, ${TAKE_STAGE} AS take_stage, l.created_at AS at, count(*) OVER () AS total
        FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id LEFT JOIN crm_contacts c ON c.id = l.contact_id
       WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND s.kind = 'open' AND ${UNANSWERED} AND ${NO_TASK} AND ${owner} AND ${seen}
       ORDER BY l.created_at DESC LIMIT ${limit}`

    const idleSql = ({ owner, seen, limit }) => `
      SELECT ${DEAL}, coalesce(l.last_activity_at, l.created_at) AS at, count(*) OVER () AS total
        FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id LEFT JOIN crm_contacts c ON c.id = l.contact_id
       WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND s.kind = 'open' AND ${NO_TASK} AND NOT (${UNANSWERED}) AND ${NOT_POSTPAY('l')} AND ${NOT_RETURN('l')}
         AND ${owner} AND ${seen}
       ORDER BY coalesce(l.last_activity_at, l.created_at) DESC LIMIT ${limit}`

    // Postponed ones wait for their day; a planned call is among the tasks
    const returnsSql = ({ owner, seen, limit }) => `
      SELECT ${DEAL}, l.created_at AS at, o.loss_reason, o.closed_at AS refused_at, r.code AS reason_code, count(*) OVER () AS total
        FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id JOIN crm_leads o ON o.id = l.parent_lead_id
        LEFT JOIN crm_loss_reasons r ON r.id = o.loss_reason_id LEFT JOIN crm_contacts c ON c.id = l.contact_id
       WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND p.code = 'return' AND s.code IN ('to_return', 'in_work', 'contacted') AND ${NO_TASK}
         -- one attempt a day is enough
         AND NOT EXISTS (SELECT 1 FROM crm_activities a WHERE a.lead_id = l.id AND a.direction = 'out' AND a.type IN ('call', 'message')
                          AND a.created_at >= ${END_OF_DAY} - interval '1 day')
         AND ${owner} AND ${seen}
       ORDER BY (s.code = 'contacted') DESC, l.created_at DESC LIMIT ${limit}`

    const lessonsSql = ({ owner, seen, limit }) => `
      SELECT ${DEAL}, b.id AS booking_id, b.status, x.starts_at AS at, x.branch_id AS lesson_branch, x.course_id AS lesson_course, count(*) OVER () AS total
        FROM crm_lesson_bookings b JOIN crm_open_lessons x ON x.id = b.lesson_id JOIN crm_leads l ON l.id = b.lead_id LEFT JOIN crm_contacts c ON c.id = l.contact_id
       WHERE b.tenant_id = $1 AND l.deleted_at IS NULL AND x.cancelled_at IS NULL AND ${owner} AND ${seen}
         AND ((b.status = 'booked' AND x.starts_at > now() AND x.starts_at < ${END_OF_DAY} + interval '1 day')
           OR (b.status IN ('booked', 'confirmed') AND x.starts_at <= now() AND x.starts_at > now() - interval '3 days'))
       ORDER BY x.starts_at LIMIT ${limit}`

    const tasks = async (due) => {
      const params = [tenantId]
      let mine = scope.task(params)
      if (person) { params.push(person); mine += ` AND t.assignee_id = $${params.length}` }
      const seen = scope.lead(params)
      const { rows } = await pool.query(`
        SELECT t.*, ${needsNext(scope.lead(params, 'nl'))} AS needs_next, ${DEAL}, t.lead_id AS task_lead, count(*) OVER () AS total
          FROM crm_tasks t LEFT JOIN crm_leads l ON l.id = t.lead_id AND l.deleted_at IS NULL AND ${seen}
          LEFT JOIN crm_contacts c ON c.id = l.contact_id
         WHERE t.tenant_id = $1 AND t.done_at IS NULL AND ${due} AND ${mine}
           AND NOT EXISTS (SELECT 1 FROM crm_leads xd WHERE xd.id = t.lead_id AND xd.deleted_at IS NOT NULL)
         ORDER BY t.due_at LIMIT ${LIMIT}`, params)
      return {
        total: Number(rows[0]?.total || 0),
        // a task may be mine while its deal is a colleague's: then without the deal
        items: rows.map(r => ({ ...redactTask(scope, mapTask(r)), leadId: r.lead_id, lead: r.lead_id ? deal(r) : null })),
      }
    }

    const canSeeTeam = CRM_MANAGER_ROLES.has(req.user.role)
    const [missed, leads, overdue, today, idle, team, lessons, returns, line] = await Promise.all([
      query(missedSql, { free: true }),
      query(leadsSql, { free: true }),
      tasks('t.due_at < now()'),
      tasks(`t.due_at >= now() AND t.due_at < ${END_OF_DAY}`),
      query(idleSql, { limit: IDLE_LIMIT }),
      canSeeTeam ? teamSummary(pool, tenantId, scope) : null,
      rules.lessons.enabled ? query(lessonsSql) : null,
      rules.return_leads.enabled ? query(returnsSql, { free: true }) : null,
      canSeeTeam && rules.distribution.enabled ? lineState(pool, tenantId, rules) : null,
    ])
    const list = ({ total, rows }) => ({ total, items: rows.map(r => ({ at: r.at, lead: deal(r), ...(r.take_stage && { takeStageId: r.take_stage }) })) })
    return {
      canWrite: !scope.readOnly, nextTaskRequired: rules.next_task.enabled,
      missed: list(missed), leads: list(leads), overdue, today, idle: list(idle), team,
      ...(rules.response_time.enabled && { answerNorm: { minutes: rules.response_time.params.minutes, hours: workHours(rules) } }),
      ...(lessons && { lessons: { total: lessons.total, items: lessons.rows.map(r => ({ bookingId: r.booking_id, status: r.status, at: r.at, branchId: r.lesson_branch, courseId: r.lesson_course, lead: deal(r) })) } }),
      ...(returns && { returns: { total: returns.total, items: returns.rows.map(r => ({ at: r.at, reason: r.loss_reason, reasonCode: r.reason_code, refusedAt: r.refused_at, lead: deal(r) })) } }),
      ...(line && { line: line.filter(p => p.takesPart).map(p => ({ id: p.id, online: p.online, since: p.since })) }),
    }
  })
}

/** Open deals by manager; responsibleId null — nobody's. */
async function teamSummary(pool, tenantId, scope) {
  const params = [tenantId]
  const seen = scope.lead(params)
  const { rows } = await pool.query(`
    SELECT l.responsible_id AS id, count(*)::int AS open,
           (count(*) FILTER (WHERE ${UNANSWERED}))::int AS unanswered,
           (count(*) FILTER (WHERE ${NO_TASK} AND ${NOT_POSTPAY('l')} AND ${NOT_RETURN('l')}))::int AS no_task,
           (count(*) FILTER (WHERE EXISTS (SELECT 1 FROM crm_tasks o WHERE o.lead_id = l.id AND o.done_at IS NULL AND o.due_at < now())))::int AS overdue
      FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
     WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND s.kind = 'open' AND ${seen}
     GROUP BY 1 ORDER BY 5 DESC, 4 DESC, 2 DESC`, params)
  return rows.map(r => ({ responsibleId: r.id, open: r.open, unanswered: r.unanswered, noTask: r.no_task, overdue: r.overdue }))
}
