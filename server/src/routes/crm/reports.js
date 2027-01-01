// «Аналитика» (docs/ТЗ_CRM.md, section 13): reports of the CRM's own data.
//
//   GET /api/crm/reports                       which of them this person opens
//   GET /api/crm/reports/:report               ?from=&to=&branchId=&responsibleId=&courseId=&source=
//                                              funnel: &funnel=sales|postpay|return; losses: &group=manager|course|branch
//   GET /api/crm/reports/:report/items         …&cell=&offset= — the list behind a number
//   GET /api/crm/reports/performance?month=    the month in the shape of the amo reports
//   GET /api/crm/reports/reconcile?month=      amo, CRM and «Финансы» side by side (owner)
//   GET /api/crm/reports/reconcile/items       ?month=&cell=&offset=
//
// All need the rule `analytics`. Whose figures a person sees depends on the
// role alone (crm/access.js, reportScope): a manager — only their own.

import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { reportScope } from '../../crm/access.js'
import { createWorld } from '../../crm/reports/world.js'
import { Cells, REPORTS, reportsFor } from '../../crm/reports/index.js'
import { details } from '../../crm/reports/details.js'
import { reconcile, lastMonth } from '../../crm/reports/reconcile.js'
import { performance } from '../../crm/reports/performance.js'
import { tashkentDay } from '../../crm/plans.js'
import { resolveAmo } from '../../vercel/_lib/tenantConfig.js'
import { loadAmoMonth } from '../../vercel/amo/performance-v2.js'
import amoCalls from '../../vercel/amo/calls.js'
import amoResponseTimes from '../../vercel/amo/response-times.js'
import { invokeVercel } from '../vercel.js'
import { crmGuards } from './guard.js'

const PAGE = 50
const AMO_KEEP_MS = 10 * 60_000
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/
const text = { type: 'string', maxLength: 200 }
const query = {
  schema: {
    querystring: {
      type: 'object',
      properties: Object.fromEntries(['from', 'to', 'branchId', 'responsibleId', 'courseId', 'source', 'funnel', 'group', 'month', 'cell'].map(k => [k, text]).concat([['offset', { type: 'integer', minimum: 0, default: 0 }]])),
    },
  },
}

export default async function crmReportRoutes(app, { pool, amoLive }) {
  const { crm, owner } = crmGuards(app, pool)
  const on = async (req) => {
    if (!req.crm.rules.analytics.enabled) throw badRequest('Отчёты CRM выключены')
    req.reports = await reportScope(pool, req.user)
  }
  const see = { preHandler: [...crm.preHandler, on], ...query }
  const head = { preHandler: [...owner.preHandler, on], ...query }
  const world = (req, q) => createWorld(pool, { tenantId: req.user.tenantId, user: req.user, scope: req.reports, rules: req.crm.rules, q })

  const page = async (req, w, cells) => {
    const items = cells.items(String(req.query.cell || ''))
    // the deal opens by the rights of the CRM, and money is hidden as in the reports
    const scope = { ...req.crm.scope, hideMoney: req.reports.hideMoney || req.crm.scope.hideMoney, hidePhones: req.reports.hidePhones || req.crm.scope.hidePhones }
    return { total: items.length, items: await details(w, items, { scope, limit: PAGE, offset: req.query.offset }) }
  }

  app.get('/api/crm/reports', see, async (req) => ({ reports: [...reportsFor(req.reports), ...(['owner', 'admin'].includes(req.user.role) ? ['reconcile'] : [])], scope: req.reports.kind, money: !req.reports.hideMoney }))

  const month = (req) => {
    const m = req.query.month || lastMonth(tashkentDay())
    if (!MONTH.test(m)) throw badRequest('month: YYYY-MM')
    const [y, n] = m.split('-').map(Number)
    return { month: m, from: `${m}-01`, to: `${m}-${String(new Date(Date.UTC(y, n, 0)).getUTCDate()).padStart(2, '0')}` }
  }

  app.get('/api/crm/reports/performance', see, async (req) => {
    if (!reportsFor(req.reports).includes('managers')) throw forbidden('Этот отчёт недоступен')
    const { month: m, from, to } = month(req)
    return performance(world(req, { from, to, branchId: req.query.branchId }), { month: m, today: tashkentDay() })
  })

  // «Сверка» is read click by click (every reason opens a list), and a month of
  // deals is many requests to amoCRM: the last one asked for is kept a while.
  const amoMonths = new Map() // school → { key, at, promise }
  const amoMonth = (amo, m) => {
    const key = `${amo.subdomain}|${m}`
    const hit = amoMonths.get(amo.tenantId)
    if (hit?.key === key && Date.now() - hit.at < AMO_KEEP_MS) return hit.promise
    const entry = { key, at: Date.now(), promise: loadAmoMonth(amo, m) }
    amoMonths.set(amo.tenantId, entry)
    entry.promise.catch(() => { if (amoMonths.get(amo.tenantId) === entry) amoMonths.delete(amo.tenantId) })
    return entry.promise
  }

  async function check(req) {
    const { tenantId } = req.user
    const { month: m, from, to } = month(req)
    const w = world(req, { from, to })
    const cells = new Cells()
    const found = await resolveAmo({ query: { tenantId }, headers: {} })
    const amo = found.subdomain && found.accessToken && found.enabled !== false ? found : null
    const report = async (handler, path, q) => {
      const out = await amoLive.get(tenantId, path, q, () => invokeVercel(handler, { method: 'GET', url: '', query: q, headers: {}, user: req.user }, tenantId), o => o.sent && o.status === 200 && o.body?.success !== false)
      return out.status === 200 && out.body?.success !== false ? out.body : null
    }
    const data = await reconcile(w, cells, {
      month: m,
      amoMonth: amo && (() => amoMonth(amo, m)),
      others: async () => {
        const [answers, calls] = await Promise.all([report(amoResponseTimes, 'response-times', { month: m }), report(amoCalls, 'calls', { from, to })].map(p => p.catch(() => null)))
        return { answers, calls }
      },
    })
    return { w, cells, data }
  }
  app.get('/api/crm/reports/reconcile', head, async (req) => (await check(req)).data)
  app.get('/api/crm/reports/reconcile/items', head, async (req) => {
    const { w, cells } = await check(req)
    return page(req, w, cells)
  })

  async function run(req) {
    const name = req.params.report
    if (!Object.hasOwn(REPORTS, name)) throw notFound('Отчёт не найден')
    if (!reportsFor(req.reports).includes(name)) throw forbidden('Этот отчёт недоступен')
    const w = world(req, req.query)
    const cells = new Cells()
    return { w, cells, data: await REPORTS[name](w, cells) }
  }
  app.get('/api/crm/reports/:report', see, async (req) => (await run(req)).data)
  app.get('/api/crm/reports/:report/items', see, async (req) => {
    const { w, cells } = await run(req)
    return page(req, w, cells)
  })
}
