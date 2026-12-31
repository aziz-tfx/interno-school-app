// CRM reports in plain SQL — what api/amo/performance-v2.js and
// response-times.js approximate from amo's event stream today.
//
// Cohort = leads created in [from, to] (Tashkent dates). "Reached" a stage
// means the lead entered that stage or any later one (by sort), so a lead
// that jumped from «Новая заявка» straight to «Успешно» still counts as
// having passed the stages in between — the usual funnel convention.
//
// Response time only means something for leads that came in by themselves
// (landing, channels, amo import — created_by IS NULL). A deal a manager
// typed in after talking to the client would read as "answered in 0 min".

import { SYSTEM_SCOPE } from './access.js'
import { NOT_POSTPAY, NOT_RETURN } from './service.js'

const REQUEST = (l) => `${NOT_POSTPAY(l)} AND ${NOT_RETURN(l)}`
// Working minutes when the rule «Время ответа» counted them, else as the clock goes
const RESPONSE_MIN = 'coalesce(c.first_response_min, extract(epoch FROM c.first_response_at - c.created_at) / 60)'

const TZ = 'Asia/Tashkent'

// Sums are left out for roles that don't see money (crm/access.js)
const withoutMoney = (scope, row) => (scope.hideMoney && row
  ? Object.fromEntries(Object.entries(row).map(([k, v]) => [k, /Amount$/.test(k) ? null : v])) : row)

export async function funnelReport(db, tenantId, { pipelineId, from, to }, scope = SYSTEM_SCOPE) {
  const params = [tenantId, pipelineId, from, to]
  const seen = scope.lead(params)
  const cohort = `
    SELECT l.* FROM crm_leads l
     WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seen}
       AND l.created_at >= ($3::date)::timestamp AT TIME ZONE '${TZ}'
       AND l.created_at <  ($4::date + 1)::timestamp AT TIME ZONE '${TZ}'`

  const { rows: stages } = await db.query(`
    WITH cohort AS (${cohort}),
    reached AS (
      -- furthest non-lost stage each lead has ever been in
      SELECT c.id AS lead_id, max(s.sort) AS max_sort
        FROM cohort c
        JOIN crm_activities a ON a.lead_id = c.id AND a.type = 'stage_change'
        JOIN crm_stages raw ON raw.id = (a.meta->>'to')::uuid
        -- old stages folded into others by the mapping count as those
        JOIN crm_stages s ON s.id = coalesce(raw.merged_into, raw.id) AND s.kind <> 'lost' AND s.pipeline_id = $2
        JOIN crm_stages cur ON cur.id = c.stage_id
       -- a cancelled sale is not a sale the deal "once reached"
       WHERE s.kind <> 'won' OR cur.kind = 'won'
       GROUP BY c.id
    )
    SELECT s.id, s.name, s.color, s.kind, s.sort,
           CASE WHEN s.kind = 'lost'
                THEN (SELECT count(*) FROM cohort c WHERE c.stage_id = s.id)
                ELSE (SELECT count(*) FROM reached r WHERE r.max_sort >= s.sort) END::int AS reached,
           (SELECT count(*) FROM cohort c WHERE c.stage_id = s.id)::int AS now_in_stage
      FROM crm_stages s
     WHERE s.pipeline_id = $2 AND s.tenant_id = $1 AND s.merged_into IS NULL
     ORDER BY s.sort`, params)

  const { rows: [totals] } = await db.query(`
    WITH cohort AS (${cohort})
    SELECT count(*)::int AS created,
           count(*) FILTER (WHERE s.kind = 'won')::int AS won,
           count(*) FILTER (WHERE s.kind = 'lost')::int AS lost,
           coalesce(sum(c.amount) FILTER (WHERE s.kind = 'won'), 0) AS won_amount,
           round((avg(${RESPONSE_MIN})
             FILTER (WHERE c.created_by IS NULL AND ${REQUEST('c')}))::numeric, 1) AS avg_response_min,
           round((percentile_cont(0.5) WITHIN GROUP (
             ORDER BY ${RESPONSE_MIN})
             FILTER (WHERE c.created_by IS NULL AND ${REQUEST('c')}))::numeric, 1) AS median_response_min,
           count(*) FILTER (WHERE c.created_by IS NULL AND c.first_response_at IS NULL AND ${REQUEST('c')} AND s.kind = 'open')::int AS no_response
      FROM cohort c JOIN crm_stages s ON s.id = c.stage_id`, params)

  const { rows: byResponsible } = await db.query(`
    WITH cohort AS (${cohort})
    SELECT c.responsible_id,
           e.data->>'name' AS name,
           count(*)::int AS created,
           count(*) FILTER (WHERE s.kind = 'won')::int AS won,
           coalesce(sum(c.amount) FILTER (WHERE s.kind = 'won'), 0) AS won_amount,
           round((percentile_cont(0.5) WITHIN GROUP (
             ORDER BY ${RESPONSE_MIN})
             FILTER (WHERE c.created_by IS NULL AND ${REQUEST('c')}))::numeric, 1) AS median_response_min
      FROM cohort c
      JOIN crm_stages s ON s.id = c.stage_id
      LEFT JOIN employees e ON e.id = c.responsible_id
     GROUP BY c.responsible_id, e.data->>'name'
     ORDER BY won_amount DESC, created DESC`, params)

  const conv = (n) => (totals.created ? Math.round((n / totals.created) * 1000) / 10 : 0)
  return {
    period: { from, to },
    totals: { ...withoutMoney(scope, camel(totals)), conversion: conv(totals.won) },
    stages: stages.map(s => ({ ...camel(s), conversion: conv(s.reached) })),
    byResponsible: byResponsible.map(r => withoutMoney(scope, camel(r))),
  }
}

function camel(row) {
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k.replace(/_([a-z])/g, (_, c) => c.toUpperCase()), v]))
}

/**
 * The rest of the sales reports for a period (Tashkent dates):
 *   now       — open deals, overdue tasks, inbound leads nobody answered, new today
 *   daily     — new leads, sales and losses per day
 *   sources   — leads, sales, conversion and revenue per source (cohort = created in period)
 *   lossReasons — deals lost in the period, by reason
 *   activity  — per employee: calls (in/out, talk time), notes, tasks done, stage moves, sales
 */
export async function insightsReport(db, tenantId, { pipelineId, from, to }, scope = SYSTEM_SCOPE) {
  const params = [tenantId, pipelineId, from, to]
  const seen = scope.lead(params)
  const nowParams = [tenantId, pipelineId]
  const seenNow = scope.lead(nowParams)
  const taskNow = scope.task(nowParams)
  const actParams = [tenantId, pipelineId, from, to]
  // someone who sees part of the deals gets the activity on those deals and their own
  const seenActivity = scope.all ? 'true' : `(EXISTS (SELECT 1 FROM crm_leads l WHERE l.id = a.lead_id AND ${scope.lead(actParams)}) OR a.author_id = ${actParams.push(scope.me) && `$${actParams.length}`})`
  const inRange = (col) => `${col} >= ($3::date)::timestamp AT TIME ZONE '${TZ}' AND ${col} < ($4::date + 1)::timestamp AT TIME ZONE '${TZ}'`

  const [now, daily, sources, lossReasons, activity] = await Promise.all([
    db.query(`
      SELECT
        (SELECT count(*) FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
          WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seenNow} AND s.kind = 'open')::int AS open_leads,
        (SELECT coalesce(sum(l.amount), 0) FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
          WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seenNow} AND s.kind = 'open') AS open_amount,
        (SELECT count(*) FROM crm_tasks t WHERE t.tenant_id = $1 AND t.done_at IS NULL AND t.due_at < now() AND ${taskNow})::int AS overdue_tasks,
        (SELECT count(*) FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
          WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seenNow} AND s.kind = 'open'
            AND l.created_by IS NULL AND l.first_response_at IS NULL AND ${REQUEST('l')})::int AS unanswered,
        (SELECT count(*) FROM crm_leads l
          WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seenNow}
            AND l.created_at >= (now() AT TIME ZONE '${TZ}')::date::timestamp AT TIME ZONE '${TZ}')::int AS new_today`,
      nowParams),
    db.query(`
      WITH days AS (SELECT g::date AS d FROM generate_series($3::date, $4::date, interval '1 day') g),
      created AS (
        SELECT (l.created_at AT TIME ZONE '${TZ}')::date AS d, count(*)::int AS n
          FROM crm_leads l
         WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seen} AND ${inRange('l.created_at')}
         GROUP BY 1),
      closed AS (
        SELECT (l.closed_at AT TIME ZONE '${TZ}')::date AS d,
               count(*) FILTER (WHERE s.kind = 'won')::int AS won,
               count(*) FILTER (WHERE s.kind = 'lost')::int AS lost
          FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
         WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seen} AND ${inRange('l.closed_at')}
         GROUP BY 1)
      SELECT to_char(days.d, 'YYYY-MM-DD') AS date, coalesce(created.n, 0) AS created,
             coalesce(closed.won, 0) AS won, coalesce(closed.lost, 0) AS lost
        FROM days LEFT JOIN created USING (d) LEFT JOIN closed USING (d)
       ORDER BY days.d`, params),
    db.query(`
      SELECT coalesce(l.source, '') AS source, count(*)::int AS created,
             count(*) FILTER (WHERE s.kind = 'won')::int AS won,
             count(*) FILTER (WHERE s.kind = 'lost')::int AS lost,
             coalesce(sum(l.amount) FILTER (WHERE s.kind = 'won'), 0) AS won_amount
        FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
       WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seen} AND ${inRange('l.created_at')}
       GROUP BY 1 ORDER BY created DESC`, params),
    db.query(`
      SELECT coalesce(nullif(btrim(l.loss_reason), ''), 'Без причины') AS reason, count(*)::int AS count
        FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id
       WHERE l.tenant_id = $1 AND l.pipeline_id = $2 AND l.deleted_at IS NULL AND ${seen} AND s.kind = 'lost' AND ${inRange('l.closed_at')}
       GROUP BY 1 ORDER BY count DESC LIMIT 20`, params),
    db.query(`
      -- a sale set by the system belongs to the manager of the deal
      WITH acts AS (
        SELECT a.*, coalesce(a.meta->>'system', 'false') = 'true' AS by_system,
               CASE WHEN a.meta->>'system' = 'true' AND a.type = 'stage_change'
                    THEN (SELECT l.responsible_id FROM crm_leads l WHERE l.id = a.lead_id) ELSE a.author_id END AS employee_id
          FROM crm_activities a
         WHERE a.tenant_id = $1 AND ${inRange('a.created_at')} AND ${seenActivity}
           -- this pipeline's deals (contact-only rows, e.g. a merge, count everywhere)
           AND (a.lead_id IS NULL OR EXISTS (SELECT 1 FROM crm_leads l WHERE l.id = a.lead_id AND l.pipeline_id = $2))
      )
      SELECT a.employee_id, e.data->>'name' AS name,
             count(*) FILTER (WHERE a.type = 'call' AND a.direction = 'out')::int AS calls_out,
             count(*) FILTER (WHERE a.type = 'call' AND a.direction = 'in')::int AS calls_in,
             coalesce(sum(safe_numeric(a.meta->>'duration')) FILTER (WHERE a.type = 'call'), 0)::int AS talk_sec,
             count(*) FILTER (WHERE a.type = 'note')::int AS notes,
             count(*) FILTER (WHERE a.type = 'task')::int AS tasks_done,
             count(*) FILTER (WHERE a.type = 'stage_change' AND NOT a.by_system AND a.meta->>'from' IS NOT NULL)::int AS stage_moves,
             count(DISTINCT a.lead_id) FILTER (WHERE a.type = 'stage_change' AND st.kind = 'won'
               AND (NOT a.by_system OR cur.kind = 'won'))::int AS wins
        FROM acts a
        LEFT JOIN employees e ON e.id = a.employee_id
        LEFT JOIN crm_leads al ON al.id = a.lead_id
        LEFT JOIN crm_stages cur ON cur.id = al.stage_id
        LEFT JOIN crm_stages st ON a.type = 'stage_change' AND st.id = (a.meta->>'to')::uuid
       WHERE a.employee_id IS NOT NULL
       GROUP BY a.employee_id, e.data->>'name'
       ORDER BY wins DESC, calls_out DESC`, actParams),
  ])

  // overdue tasks per person, next to their activity
  const lateParams = [tenantId]
  const { rows: overdue } = await db.query(
    `SELECT t.assignee_id, count(*)::int AS n FROM crm_tasks t
      WHERE t.tenant_id = $1 AND t.done_at IS NULL AND t.due_at < now() AND t.assignee_id IS NOT NULL AND ${scope.task(lateParams)}
      GROUP BY t.assignee_id`, lateParams)
  const overdueBy = Object.fromEntries(overdue.map(r => [r.assignee_id, r.n]))
  const conv = (won, created) => (created ? Math.round((won / created) * 1000) / 10 : 0)

  return {
    period: { from, to },
    now: withoutMoney(scope, camel(now.rows[0])),
    daily: daily.rows,
    sources: sources.rows.map(r => ({ ...withoutMoney(scope, camel(r)), conversion: conv(r.won, r.created) })),
    lossReasons: lossReasons.rows,
    activity: activity.rows.map(r => ({ ...camel(r), overdueTasks: overdueBy[r.employee_id] || 0 })),
  }
}
