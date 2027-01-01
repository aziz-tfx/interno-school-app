// A month of the CRM in the shape of the amo reports (vercel/amo/performance-v2.js,
// response-times.js, calls.js), so the screens that read amoCRM — «amoCRM
// эффективность», «Отчёты», the manager cards of «Финансы» — can show either.
// What is counted differs from amo on purpose: definitions of 13.1.
//
// «Взято в работу», «Квалифицирован», «Условия» — deals that got to the stage
// (or past it) for the first time in this month; lessons — real bookings and
// visits; sales and revenue — payments, as in «Финансы».

import { within, dayOf, median } from './world.js'

const METRICS = ['leadsNew', 'leadsInWork', 'qualified', 'trialAssigned', 'trialAttended', 'termsAgreed', 'sales', 'revenue', 'salesMainWon', 'revenueMainWon', 'salesPostpayment', 'revenuePostpayment']
const STAGES = { leadsInWork: 'in_work', qualified: 'qualified', termsAgreed: 'terms' }
const zero = () => Object.fromEntries(METRICS.map(m => [m, 0]))

export async function performance(w, { month, today }) {
  const daysInMonth = Number(w.to.slice(8))
  const days = Array.from({ length: daysInMonth }, (_, i) => i + 1)
  const b = await w.basics()
  // the plans of the amo screen are kept by amo user: the same person keeps their plan
  const uidOf = (doc) => { const e = b.byDoc.get(doc); return e ? String(e.amoUserId || e.doc) : '0' }
  const byUser = {}
  const totals = { metrics: zero(), daily: Object.fromEntries(days.map(d => [d, zero()])) }
  const bucket = (doc) => {
    const e = b.byDoc.get(doc)
    const uid = uidOf(doc)
    return (byUser[uid] ??= {
      userId: uid, employeeId: e?.doc || null, userName: e?.name || 'Не назначен', email: e?.email || '',
      metrics: zero(), daily: Object.fromEntries(days.map(d => [d, zero()])),
    })
  }
  const add = (doc, date, metric, n = 1, { total = true } = {}) => {
    const day = Number(date.slice(8))
    const u = bucket(doc)
    u.metrics[metric] += n
    u.daily[day][metric] += n
    if (total) { totals.metrics[metric] += n; totals.daily[day][metric] += n }
  }

  const changed = (p) => `pl.code = 'sales' AND EXISTS (SELECT 1 FROM crm_activities xa WHERE xa.lead_id = l.id AND xa.type = 'stage_change' AND ${within('xa.created_at', p(w.from), p(w.to))})`
  const lessons = (p) => `pl.code = 'sales' AND (EXISTS (SELECT 1 FROM crm_activities xa WHERE xa.lead_id = l.id AND xa.type = 'stage_change' AND ${within('xa.created_at', p(w.from), p(w.to))})
    OR EXISTS (SELECT 1 FROM crm_lesson_bookings xk JOIN crm_open_lessons xo ON xo.id = xk.lesson_id WHERE xk.lead_id = l.id AND (${within('xk.created_at', p(w.from), p(w.to))} OR ${within('xo.starts_at', p(w.from), p(w.to))})))`
  const [requests, answers, pays, calls, touched, moves, when, { rows: stages }] = await Promise.all([
    w.requests(), w.answers(), w.payments(), w.scope.canCalls ? w.calls() : [], w.leads(lessons), w.moves(changed), w.lessons(lessons),
    w.db.query(`SELECT s.id, s.name, s.sort, s.kind, s.code FROM crm_stages s JOIN crm_pipelines p ON p.id = s.pipeline_id WHERE p.tenant_id = $1 AND p.code = 'sales' AND s.merged_into IS NULL ORDER BY s.sort`, [w.tenantId]),
  ])

  for (const l of requests) add(l.responsible_id, dayOf(l.created_at), 'leadsNew')
  const sortOf = Object.fromEntries(stages.filter(s => s.code).map(s => [s.code, s.sort]))
  const path = new Map()
  for (const m of moves) if (m.kind !== 'lost') path.set(m.lead_id, [...(path.get(m.lead_id) || []), m])
  for (const l of touched) {
    for (const [metric, code] of Object.entries(STAGES)) {
      const first = (path.get(l.id) || []).find(m => m.sort >= sortOf[code])
      if (first && w.inPeriod(dayOf(first.at))) add(l.responsible_id, dayOf(first.at), metric)
    }
    const { booked, came } = when.get(l.id) || {}
    // whoever came was booked, even when nobody wrote it down
    const assigned = booked && came ? (booked < came ? booked : came) : booked || came
    if (w.inPeriod(dayOf(assigned))) add(l.responsible_id, dayOf(assigned), 'trialAssigned')
    if (w.inPeriod(dayOf(came))) add(l.responsible_id, dayOf(came), 'trialAttended')
  }
  for (const x of pays) {
    const money = w.scope.hideMoney ? 0 : 1
    for (const { employee, amount } of x.people) {
      if (x.sale) for (const m of ['sales', 'salesMainWon']) add(employee?.doc, x.pay.date, m, 1, { total: false })
      for (const m of ['revenue', 'revenueMainWon']) add(employee?.doc, x.pay.date, m, amount * money, { total: false })
    }
    const day = Number(x.pay.date.slice(8))
    for (const t of [totals.metrics, totals.daily[day]]) { // a split payment is one sale of the team
      if (x.sale) { t.sales++; t.salesMainWon++ }
      t.revenue += x.amount * money
      t.revenueMainWon += x.amount * money
    }
  }

  // ─── The first answer ───
  const answer = (list, id, name) => {
    const min = list.filter(l => answers.has(l.id)).map(l => answers.get(l.id)).sort((x, y) => x - y)
    const n = list.length
    const within = (limit) => min.filter(m => m <= limit).length
    return {
      userId: id, userName: name, totalLeads: n, responded: min.length, noResponse: n - min.length,
      avgMinutes: min.length ? min.reduce((s, m) => s + m, 0) / min.length : null, medianMinutes: median(min), p90Minutes: min.length ? min[Math.ceil(min.length * 0.9) - 1] : null,
      within15: within(15), within30: within(30), within60: within(60),
      pctWithin15: n ? within(15) / n : null, pctWithin60: n ? within(60) / n : null, pctNoResponse: n ? (n - min.length) / n : null,
    }
  }
  const came = requests.filter(l => l.came)
  const answersByUser = {}
  for (const doc of new Set(came.map(l => l.responsible_id))) {
    const u = bucket(doc)
    answersByUser[u.userId] = answer(came.filter(l => l.responsible_id === doc), u.userId, u.userName)
  }

  // ─── Calls ───
  const callsByUser = {}
  const callTotals = { in: 0, out: 0, total: 0 }
  for (const k of calls) {
    const uid = uidOf(k.employee_id)
    const c = (callsByUser[uid] ??= { userId: uid, in: 0, out: 0, total: 0 })
    if (b.byDoc.has(k.employee_id)) { // a missed call is nobody's: no empty row «Не назначен»
      const day = bucket(k.employee_id).daily[Number(dayOf(k.started_at).slice(8))]
      day.calls = (day.calls || 0) + 1
    }
    for (const t of [c, callTotals]) { t[k.direction]++; t.total++ }
  }

  const [y, m] = month.split('-').map(Number)
  const workday = (d) => new Date(Date.UTC(y, m - 1, d)).getUTCDay() !== 0 // as on the amo screen: Mon–Sat
  const currentDay = today.startsWith(month) ? Number(today.slice(8)) : daysInMonth
  const sales = stages.find(s => s.code === 'won')
  return {
    source: 'crm',
    performance: {
      users: Object.values(byUser).map(u => ({ id: u.userId, name: u.userName, email: u.email })),
      pipeline: { id: 'sales', name: 'Первичная продажа' },
      stages: Object.fromEntries([['new_lead', 'new'], ['in_work', 'in_work'], ['qualified', 'qualified'], ['trial_assigned', 'lesson_booked'], ['trial_attended', 'lesson_visited'], ['terms_agreed', 'terms'], ['won', 'won'], ['lost', 'lost']]
        .map(([key, code]) => { const s = stages.find(x => x.code === code); return [key, s ? { id: s.id, name: s.name, sort: s.sort } : null] })),
      allStages: stages.map(s => ({ id: s.id, name: s.name, sort: s.sort, type: s === sales ? 1 : s.kind === 'lost' ? 2 : 0 })),
      byUser, totals,
      meta: {
        month, from: w.from, to: w.to, fetchedLeads: requests.length, daysInMonth, workingDaysTotal: days.filter(workday).length,
        workingDaysPassed: days.filter(d => d <= currentDay && workday(d)).length || 1, currentDay, fetchedAt: new Date().toISOString(), allPipelines: [], postpaymentPipelineIds: [],
      },
    },
    answers: { byUser: answersByUser, totals: answer(came, 0, 'Всего'), meta: { month, workingTime: true, fetchedLeads: came.length } },
    calls: { byUser: callsByUser, totals: callTotals, meta: { from: w.from, to: w.to } },
  }
}
