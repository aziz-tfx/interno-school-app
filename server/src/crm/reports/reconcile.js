// «Сверка»: the same figures of one month from amoCRM, the CRM and «Финансы»,
// and why they differ. Every deal and payment that makes a difference lands in
// exactly one reason, so start + reasons = result, and each reason opens the
// list. So does each figure, as `<figure>@<amo|crm|finance>`; only the answer
// time and the calls of amo come without one. Nothing here writes.
//
//   «Финансы»  payments: counted sales and all the money that came in
//   CRM        deals of funnel 1 closed as «Успешно» in the month, by the price
//              of the deal. The reports of the CRM themselves show the figures
//              of «Финансы»
//   amoCRM     deals as amo has them; its days end at 05:00 Tashkent time

import { amoDealFacts } from '../../vercel/amo/performance-v2.js'
import { median, within } from './world.js'
import { callItem } from './index.js'

const AMO_WON = 142 // the same in every funnel of amo

const ratio = (part, whole) => (whole ? Math.round((part / whole) * 1000) / 10 : null)
const sum = (list, f) => list.reduce((s, x) => s + f(x), 0)

/** Collects reasons: { metric, side, code, count, sum } with their cells. */
function reasons(cells) {
  const found = new Map()
  return {
    /** sign: +1 — the result has it and the start doesn't, −1 — the other way round. */
    add(metric, side, code, sign, item, amount = 0) {
      const cell = `${metric}:${side}:${code}`
      const r = found.get(cell) || { metric, side, code, count: 0, sum: 0, cell }
      r.count += sign
      r.sum += amount
      found.set(cell, r)
      cells.add(cell, { ...item, amount: amount || item.amount || null })
    },
    list: () => [...found.values()].sort((a, b) => Math.abs(b.count) - Math.abs(a.count) || Math.abs(b.sum) - Math.abs(a.sum)),
  }
}

/**
 * @param w         world of the whole month, seen by the owner
 * @param amoMonth  () => the deals of amo (loadAmoMonth); null — amoCRM isn't connected
 * @param others    () => { answers, calls } — the other amo reports of the month
 */
export async function reconcile(w, cells, { month, amoMonth, others }) {
  const why = reasons(cells)
  const [requests, pays, { saleOf, dealOf, buyers }, answers, calls, won] = await Promise.all([
    w.requests(), w.payments(), w.links(), w.answers(), w.calls(),
    w.leads(p => `pl.code = 'sales' AND s.kind = 'won' AND ${within('l.closed_at', p(w.from), p(w.to))}`),
  ])
  const { rows: amounts } = await w.db.query('SELECT id, amount FROM crm_leads WHERE id = ANY($1::uuid[])', [won.map(l => l.id)])
  const priceOf = new Map(amounts.map(r => [r.id, Number(r.amount) || 0]))
  const studentOf = new Map([...dealOf].map(([student, l]) => [l.id, student]))
  const sales = pays.filter(x => x.sale)
  const extra = pays.filter(x => !x.sale)
  const payment = (x) => ({ lead: x.lead?.id || null, studentId: x.pay.studentId, pay: x.pay.id, at: x.pay.date, amount: x.amount, sale: x.sale })

  const finance = { sales: sales.length, revenue: sum(pays, x => x.amount) }
  const crm = { requests: requests.length, sales: won.length, revenue: sum(won, l => priceOf.get(l.id)) }

  /** From a list of closed deals to the sales and the money of «Финансы». */
  const towardsFinance = (side, deals) => {
    const matched = new Set()
    for (const d of deals) { // { id of the CRM deal, price, item, postpay }
      const sale = d.id && saleOf.get(d.id)
      const pair = sale && w.inPeriod(sale.date) && !matched.has(sale.id) ? sales.find(x => x.pay.id === sale.id) : null
      if (pair && !d.postpay) {
        matched.add(sale.id)
        if (pair.amount !== d.price) why.add('revenue', side, 'price', 0, d.item, pair.amount - d.price)
        continue
      }
      const code = d.postpay ? 'postpay' : !d.id ? 'not_loaded' : sale ? 'other_month' : buyers.has(d.id) ? 'repeat' : d.student || studentOf.has(d.id) ? 'not_counted' : 'no_student'
      why.add('sales', side, code, -1, d.item)
      if (d.price) why.add('revenue', side, code, -1, d.item, -d.price)
    }
    for (const x of sales) {
      if (matched.has(x.pay.id)) continue
      const code = !x.lead ? 'no_deal' : side === 'amo' && !x.lead.amo_id ? 'crm_only' : 'not_won'
      why.add('sales', side, code, 1, payment(x))
      why.add('revenue', side, code, 1, payment(x), x.amount)
    }
    for (const x of extra) why.add('revenue', side, 'extra', 1, payment(x), x.amount)
  }
  towardsFinance('crm', won.map(l => ({
    id: l.id, price: priceOf.get(l.id), student: l.student_id, item: { lead: l.id, at: l.closed_at, amount: priceOf.get(l.id) },
  })))

  const deal = (l) => ({ lead: l.id, at: l.created_at })
  for (const l of requests) {
    cells.add('requests@crm', deal(l))
    if (l.came && answers.has(l.id)) cells.add('answerMin@crm', { ...deal(l), min: answers.get(l.id) })
  }
  for (const l of won) for (const metric of ['sales', 'revenue']) cells.add(`${metric}@crm`, { lead: l.id, at: l.closed_at, amount: priceOf.get(l.id) })
  for (const x of pays) cells.add('revenue@finance', payment(x))
  for (const x of sales) for (const key of ['sales@finance', 'eventConversion@crm']) cells.add(key, payment(x))
  for (const k of calls) cells.add(k.direction === 'in' ? 'callsIn@crm' : 'callsOut@crm', callItem(k))

  const answerMin = median(requests.filter(l => l.came && answers.has(l.id)).map(l => answers.get(l.id)))
  const out = { in: calls.filter(k => k.direction === 'in').length, out: calls.filter(k => k.direction === 'out').length }
  const result = {
    month, amoError: null, amoScreen: null,
    figures: {
      requests: { amo: null, crm: crm.requests, finance: null },
      sales: { amo: null, crm: crm.sales, finance: finance.sales },
      revenue: { amo: null, crm: crm.revenue, finance: finance.revenue },
      eventConversion: { amo: null, crm: ratio(finance.sales, crm.requests), finance: null },
      answerMin: { amo: null, crm: answerMin, finance: null },
      callsIn: { amo: null, crm: out.in, finance: null },
      callsOut: { amo: null, crm: out.out, finance: null },
    },
    // in the revenue of «Финансы» although the payment was cancelled
    cancelled: { count: pays.filter(x => x.pay.cancelled).length, sum: sum(pays.filter(x => x.pay.cancelled), x => x.amount) },
  }
  for (const x of pays) if (x.pay.cancelled) cells.add('cancelled', payment(x))

  if (amoMonth) {
    try {
      const loaded = await amoMonth()
      const deals = loaded.leads.map((l) => {
        const f = amoDealFacts(l, loaded)
        return { ...l, ...f, sold: !!f.closedDay && (f.postpay ? f.won || l.status_id === AMO_WON : l.status_id === AMO_WON), price: Number(l.price) || 0 }
      })
      const { rows } = await w.db.query(
        `SELECT l.id, l.amo_id, l.deleted_at, l.created_at, l.student_id, l.loss_reason, l.loss_reason_id, s.kind, p.code AS funnel, coalesce(pp.code = 'return', false) AS back
           FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
           LEFT JOIN crm_leads par ON par.id = l.parent_lead_id LEFT JOIN crm_pipelines pp ON pp.id = par.pipeline_id
          WHERE l.tenant_id = $1 AND l.amo_id = ANY($2::bigint[])`, [w.tenantId, deals.map(d => d.id)])
      const byAmo = new Map(rows.map(r => [Number(r.amo_id), r]))
      const b = await w.basics()
      const item = (d, at) => {
        const row = byAmo.get(d.id)
        return { lead: row && !row.deleted_at ? row.id : null, amoId: d.id, amoName: d.name || `#${d.id}`, at: new Date(at * 1000), amount: d.price || null }
      }

      // new requests: amo → CRM
      const fresh = deals.filter(d => d.createdDay && !d.postpay)
      const counted = new Set(requests.map(l => l.id))
      const matched = new Set()
      for (const d of fresh) {
        const row = byAmo.get(d.id)
        if (row && counted.has(row.id)) { matched.add(row.id); continue }
        const code = !row ? 'not_loaded' : row.deleted_at ? 'deleted' : row.funnel === 'return' || row.back ? 'return' : row.funnel !== 'sales' ? 'other_funnel'
          : w.isSpam(b, row) ? 'spam' : 'other_day'
        why.add('requests', 'amo', code, -1, item(d, d.created_at))
      }
      for (const l of requests) if (!matched.has(l.id)) why.add('requests', 'amo', l.amo_id ? 'not_in_amo' : 'crm_only', 1, { lead: l.id, at: l.created_at })

      const sold = deals.filter(d => d.sold)
      for (const d of fresh) cells.add('requests@amo', item(d, d.created_at))
      for (const d of sold) for (const metric of ['sales', 'revenue', 'eventConversion']) cells.add(`${metric}@amo`, item(d, d.closed_at))
      towardsFinance('amo', sold.map((d) => {
        const row = byAmo.get(d.id)
        return { id: row && !row.deleted_at ? row.id : null, price: d.price, student: row?.student_id, postpay: d.postpay, item: item(d, d.closed_at) }
      }))
      result.figures.requests.amo = fresh.length
      result.figures.sales.amo = sold.length
      result.figures.revenue.amo = sum(sold, d => d.price)
      result.figures.eventConversion.amo = ratio(sold.length, fresh.length)
      // the amo screen takes for «won» the stages amo marks with type 1; say so when that isn't the same
      const screen = deals.filter(d => d.closedDay && d.won)
      if (screen.length !== sold.length || sum(screen, d => d.price) !== result.figures.revenue.amo) result.amoScreen = { sales: screen.length, revenue: sum(screen, d => d.price) }
      const more = await others()
      result.figures.answerMin.amo = more.answers?.totals?.medianMinutes ?? null
      result.figures.callsIn.amo = more.calls?.totals?.in ?? null
      result.figures.callsOut.amo = more.calls?.totals?.out ?? null
    } catch (err) {
      result.amoError = err.status === 401 ? 'token' : 'unavailable'
    }
  } else result.amoError = 'off'

  result.reasons = why.list().filter(r => !(result.amoError && r.side === 'amo'))
  return result
}

/** The month as the last whole one before today. */
export function lastMonth(today) {
  const [y, m] = today.split('-').map(Number)
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`
}
