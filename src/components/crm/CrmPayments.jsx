// «Доплаты» for the heads: the month's plan and what came in, debts by age,
// how each person collects, money by days, old debts without a schedule and
// what waits for a decision. Data: server/src/crm/plansReport.js.

import { useState } from 'react'
import { ChevronLeft, ChevronRight, CheckCircle2 } from 'lucide-react'
import { Link } from 'react-router-dom'
import { crm, formatSum, formatDay, formatPhone, dataName } from '../../backend/crm'
import { shortSum } from '../../utils/debts'
import { addMonths } from '../../utils/paymentPlan'
import { todayISO } from '../../utils/dates'
import { normalizePhone } from '../../utils/phone'
import { branchKey } from '../../utils/branchMatch'
import { currentLanguage, tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive } from './useLive'
import { useCrm, Spinner, Failed, Stale, CallButton, quietBtn, primaryBtn } from './common'
import { requestText } from './PlanBlock'
import { PlanDialog, DecisionDialog, RefundDialog } from './PlanDialogs'

const TABLES = ['payment_plans', 'payment_plan_requests', 'payments']
const TABS = ['month', 'no-schedule', 'requests']

export default function CrmPayments({ tab, month, branchId, onParams, onOpenLead }) {
  const { branches } = useCrm()
  const now = TABS.includes(tab) ? tab : 'month'
  // the numbers on the tabs need these lists anyway
  const waiting = useLive(crm.payRequests, 'requests', TABLES)
  const without = useLive(crm.noSchedule, 'no-schedule', TABLES, { delay: 1500 })
  const count = {
    requests: (waiting.data?.requests.length || 0) + (waiting.data?.refunds.length || 0),
    'no-schedule': without.data?.length || 0,
  }
  return (
    <div className="space-y-3" data-testid="crm-payments">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1 overflow-x-auto no-scrollbar">
          {TABS.map(id => (
            <Link key={id} to={id === 'month' ? '/crm/payments' : `/crm/payments/${id}`} replace aria-current={id === now ? 'page' : undefined}
              className={`shrink-0 px-3 py-2 text-sm rounded-xl whitespace-nowrap ${id === now ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'}`}>
              {t(`crm.dop.tab.${id}`)}{count[id] > 0 && <span className="ml-1.5 text-xs">{count[id]}</span>}
            </Link>
          ))}
        </div>
        {now === 'month' && (
          <div className="flex items-center gap-2 md:ml-auto">
            <MonthPicker value={month} onChange={(m) => onParams({ month: m })} />
            {branches.length > 1 && (
              <select value={branchId} aria-label={t('crm.field.branchId')} onChange={e => onParams({ branch: e.target.value })}
                className="h-9 min-w-0 bg-white/70 border border-slate-200 text-sm rounded-xl px-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500">
                <option value="">{t('crm.dop.all_branches')}</option>
                {branches.map(b => <option key={b.id} value={b.id}>{dataName(b.name)}</option>)}
              </select>
            )}
          </div>
        )}
      </div>
      {now === 'month' ? <Month month={month} branchId={branchId} onOpenLead={onOpenLead} />
        : now === 'requests' ? <Requests live={waiting} onOpenLead={onOpenLead} /> : <WithoutSchedule live={without} />}
    </div>
  )
}

export const thisMonth = () => todayISO().slice(0, 7)
// browsers have no Uzbek month names
const UZ_MONTHS = 'yanvar fevral mart aprel may iyun iyul avgust sentabr oktabr noyabr dekabr'.split(' ')
const monthName = (m) => (currentLanguage() === 'uz' ? `${UZ_MONTHS[m.slice(5) - 1]} ${m.slice(0, 4)}`
  : new Date(`${m}-15T12:00:00`).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' }).replace(' г.', ''))

function MonthPicker({ value, onChange }) {
  const go = (n) => onChange(addMonths(`${value}-01`, n).slice(0, 7))
  const btn = 'p-2 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-white/70'
  return (
    <div className="flex items-center">
      <button type="button" className={btn} aria-label={t('crm.prev')} onClick={() => go(-1)}><ChevronLeft size={17} /></button>
      <span className="text-sm font-medium text-slate-800 min-w-[116px] text-center" data-testid="month">{monthName(value)}</span>
      <button type="button" className={btn} aria-label={t('crm.next')} onClick={() => go(1)}><ChevronRight size={17} /></button>
    </div>
  )
}

const card = 'glass-card rounded-2xl p-4'
const h3 = 'text-sm font-semibold text-slate-900'

function Month({ month, branchId, onOpenLead }) {
  const { people, branches } = useCrm()
  // a branch may be stored under its document id or its short name
  const refs = branchId ? [...new Set([branchId, branchKey(branchId, branches)].filter(Boolean))].join(',') : ''
  const { data, error, loading, reload } = useLive(() => crm.payReport({ month, branchId: refs }), `${month}:${refs}`, TABLES, { delay: 2000 })
  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  const { total, ages, people: rows, terminated } = data
  const share = (r) => (r.plan > 0 ? Math.round(r.got / r.plan * 100) : null)
  const debt = ages.week.sum + ages.month.sum + ages.older.sum
  const tiles = [
    ['plan', total.plan, 'text-slate-900', null],
    ['got', total.got, 'text-emerald-700', share(total) !== null && t('crm.dop.of_plan', { n: share(total) })],
    ['overdue', total.overdue, 'text-red-600', null],
    ['expected', total.expected, 'text-slate-900', null],
  ]
  const empty = !total.plan && !debt && !total.money && !terminated.length
  return (
    <div className={`space-y-3 ${loading ? 'opacity-60' : ''}`}>
      <Stale error={error} onRetry={reload} />
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        {tiles.map(([k, sum, tone, hint]) => (
          <div key={k} className={card} data-tile={k}>
            <p className="text-xs text-slate-500">{t(`crm.dop.${k}`)}</p>
            <p className={`text-lg md:text-xl font-bold ${tone}`} title={formatSum(sum)}>{shortSum(sum)}</p>
            <p className="text-xs text-slate-500">{hint || t(`crm.dop.${k}_hint`)}</p>
          </div>
        ))}
      </div>
      {empty ? <p className={`${card} text-sm text-slate-500 text-center !py-10`}>{t('crm.dop.empty')}</p> : (
        <>
          <div className="grid lg:grid-cols-2 gap-3 items-start">
            <section className={card}>
              <h3 className={h3}>{t('crm.dop.ages')}</h3>
              <p className="text-xs text-slate-500 mb-3">{t('crm.dop.ages_hint')}</p>
              {debt === 0 ? <p className="text-sm text-slate-500">{t('crm.dop.no_overdue')}</p> : (
                <div className="space-y-2.5">
                  {['week', 'month', 'older'].map(k => (
                    <div key={k}>
                      <div className="flex justify-between gap-2 text-sm"><span className="text-slate-700">{t(`crm.dop.age.${k}`)} <span className="text-xs text-slate-500">· {t('crm.dop.students', { n: ages[k].students })}</span></span><span className="font-medium text-slate-900">{formatSum(ages[k].sum)}</span></div>
                      <div className="h-1.5 mt-1 rounded-full bg-slate-200 overflow-hidden"><div className={`h-full rounded-full ${k === 'week' ? 'bg-amber-500' : k === 'month' ? 'bg-orange-500' : 'bg-red-600'}`} style={{ width: `${ages[k].sum / debt * 100}%` }} /></div>
                    </div>
                  ))}
                </div>
              )}
            </section>
            <section className={card}>
              <h3 className={h3}>{t('crm.dop.calendar')}</h3>
              <p className="text-xs text-slate-500 mb-3">{t('crm.dop.calendar_hint')}</p>
              <Calendar month={month} today={data.today} days={data.days} />
            </section>
          </div>
          {rows.length > 0 && (
            <section className="glass-card rounded-2xl overflow-x-auto">
              <h3 className={`${h3} px-4 pt-3`}>{t('crm.dop.people')}</h3>
              <table className="table-cards w-full text-sm">
                <thead><tr className="text-xs text-slate-500">
                  <th className="px-4 py-2 font-medium text-left">{t('crm.field.responsible')}</th>
                  {['plan', 'got', 'share', 'overdue', 'broken'].map(k => <th key={k} className="px-4 py-2 font-medium text-right">{t(`crm.dop.col.${k}`)}</th>)}
                </tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {rows.map(r => (
                    <tr key={r.ownerId || 'none'}>
                      <td data-card="title" className="px-4 py-2 text-slate-800">{people[r.ownerId]?.name || t('crm.nobody')}</td>
                      <td className="px-4 py-2 text-right whitespace-nowrap">{formatSum(r.plan)}</td>
                      <td className="px-4 py-2 text-right whitespace-nowrap">{formatSum(r.got)}</td>
                      <td className="px-4 py-2 text-right font-medium">{share(r) === null ? '—' : `${share(r)} %`}</td>
                      <td className={`px-4 py-2 text-right whitespace-nowrap ${r.overdue ? 'text-red-600' : 'text-slate-500'}`}>{formatSum(r.overdue)}</td>
                      <td className={`px-4 py-2 text-right ${r.broken ? 'text-red-600 font-medium' : 'text-slate-500'}`}>{r.broken}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>
          )}
          <p className="text-xs text-slate-500 px-1">{t('crm.dop.money', { sum: formatSum(total.money) })}</p>
          {terminated.length > 0 && (
            <section className={card}>
              <h3 className={h3}>{t('crm.dop.terminated')} · {terminated.length}</h3>
              <ul className="divide-y divide-slate-100 mt-1">
                {terminated.map(r => (
                  <li key={r.studentId} className="py-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5 text-sm">
                    <span className="text-xs text-slate-500">{formatDay(r.on, true)}</span>
                    <Name row={r} onOpenLead={onOpenLead} />
                    <span className="flex-1 min-w-[140px] text-slate-600">{r.reason}</span>
                    <span className="text-xs text-slate-500">{t('crm.dop.written_off', { sum: formatSum(r.debt) })}{r.refund > 0 && ` · ${t('crm.dop.refund', { sum: formatSum(r.refund) })}`}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>
      )}
    </div>
  )
}

const Name = ({ row, onOpenLead }) => (row.leadId
  ? <button type="button" onClick={() => onOpenLead(row.leadId)} className="font-medium text-slate-900 hover:text-blue-700 hover:underline text-left">{row.name || t('crm.no_name')}</button>
  : <span className="font-medium text-slate-900">{row.name || t('crm.no_name')}</span>)

/** What is due each day of the month and whether it has come in. */
function Calendar({ month, today, days }) {
  const by = new Map(days.map(d => [d.date, d]))
  const first = new Date(`${month}-01T12:00:00`)
  const length = new Date(first.getFullYear(), first.getMonth() + 1, 0).getDate()
  const lead = (first.getDay() + 6) % 7
  return (
    <div className="grid grid-cols-7 gap-1" data-testid="pay-calendar">
      {t('crm.dop.weekdays').split(' ').map(w => <span key={w} className="text-[11px] text-slate-500 text-center">{w}</span>)}
      {Array.from({ length: lead }, (_, i) => <span key={`x${i}`} />)}
      {Array.from({ length }, (_, i) => {
        const date = `${month}-${String(i + 1).padStart(2, '0')}`
        const d = by.get(date)
        const rest = d ? d.plan - d.got : 0
        const tone = !d ? 'bg-slate-50 text-slate-400' : !rest ? 'bg-emerald-100 text-emerald-700' : date < today ? 'bg-red-100 text-red-700' : 'bg-blue-50 text-blue-700'
        return (
          <div key={date} title={d ? t('crm.dop.day', { date: formatDay(date), plan: formatSum(d.plan), got: formatSum(d.got) }) : formatDay(date)}
            className={`min-w-0 rounded-lg px-0.5 py-1 text-center ${tone} ${date === today ? 'ring-2 ring-blue-500' : ''}`}>
            <span className="block text-[11px] leading-4">{i + 1}</span>
            <span className="block text-[10px] leading-3 font-semibold truncate">{d ? shortSum(d.plan).replace(/\s.*/, '') : '\u00a0'}</span>
          </div>
        )
      })}
    </div>
  )
}

function WithoutSchedule({ live }) {
  const { can, branchName } = useCrm()
  const [row, setRow] = useState(null)
  const { data, error, reload } = live
  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  return (
    <div className="space-y-3">
      <Stale error={error} onRetry={reload} />
      {data.length === 0 ? <Done text={t('crm.dop.all_scheduled')} /> : (
        <>
          <p className="text-sm text-slate-600 px-1">{t('crm.dop.without_text', { n: data.length, sum: formatSum(data.reduce((s, r) => s + r.debt, 0)) })}</p>
          <ul className="glass-card rounded-2xl divide-y divide-slate-100">
            {data.map(r => {
              const phone = normalizePhone(r.phone)
              return (
                <li key={r.studentId} className="px-4 py-2.5 flex flex-col md:flex-row md:items-center gap-2 md:gap-4">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-medium text-slate-900">{r.name || t('crm.no_name')}{r.frozen && <span className="ml-2 text-xs font-normal text-slate-500">{t('crm.pay.frozen')}</span>}</p>
                    <p className="text-xs text-slate-500">{[r.course, branchName(r.branch), formatPhone(phone), r.lastPayment && t('crm.dop.last_payment', { date: formatDay(r.lastPayment) })].filter(Boolean).join(' · ')}</p>
                  </div>
                  <p className="text-sm text-slate-900 md:text-right"><b>{formatSum(r.debt)}</b> <span className="text-xs text-slate-500">{t('crm.dop.of', { sum: formatSum(r.total) })}</span></p>
                  <div className="flex gap-1.5">
                    <CallButton contact={{ phones: phone ? [phone] : [] }} />
                    {can.write && <button type="button" onClick={() => setRow(r)} className={`${primaryBtn} !px-3 !text-xs max-md:flex-1`}>{t('crm.pay.make_plan')}</button>}
                  </div>
                </li>
              )
            })}
          </ul>
        </>
      )}
      {row && (
        <PlanDialog name={row.name} rest={row.debt} total={row.total} onClose={() => setRow(null)}
          onSave={async (b) => { await crm.savePlan(row.studentId, b); setRow(null); toast(t('crm.pay.plan_saved'), 'success'); reload() }} />
      )}
    </div>
  )
}

const Done = ({ text }) => (
  <div className="glass-card rounded-2xl p-10 text-center"><CheckCircle2 size={30} className="mx-auto text-emerald-500 mb-2" /><p className="text-sm font-medium text-slate-700">{text}</p></div>
)

function Requests({ live, onOpenLead }) {
  const { people, branchName } = useCrm()
  const [dialog, setDialog] = useState(null) // { request, approve } | { refund }
  const { data, error, reload } = live
  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  const done = (message) => { setDialog(null); toast(message, 'success'); reload() }
  return (
    <div className="space-y-3">
      <Stale error={error} onRetry={reload} />
      {data.requests.length + data.refunds.length === 0 && <Done text={t('crm.dop.no_requests')} />}
      {data.requests.map(r => (
        <article key={r.id} className={`${card} space-y-2`} data-request={r.type}>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
            <Name row={r} onOpenLead={onOpenLead} />
            <span className="text-xs text-slate-500">{[r.course, branchName(r.branch)].filter(Boolean).join(' · ')}</span>
          </div>
          <p className="text-sm font-medium text-slate-800 first-letter:uppercase">{requestText(r)}</p>
          <p className="text-sm text-slate-600">{t('crm.pay.reason')}: {r.reason}{r.payload.comment && ` · ${r.payload.comment}`}{r.payload.lastLesson && ` · ${t('crm.pay.last_lesson')}: ${formatDay(r.payload.lastLesson)}`}</p>
          <p className="text-xs text-slate-500">
            {t('crm.pay.paid_rest', { paid: formatSum(r.paid), rest: formatSum(r.rest) })} · {people[r.createdBy]?.name || '—'}, {formatDay(r.createdAt, true)}
          </p>
          {data.canDecide && (
            <div className="flex gap-2">
              <button type="button" className={primaryBtn} onClick={() => setDialog({ request: r, approve: true })}>{t('crm.pay.approve_do')}</button>
              <button type="button" className={quietBtn} onClick={() => setDialog({ request: r, approve: false })}>{t('crm.pay.reject_do')}</button>
            </div>
          )}
        </article>
      ))}
      {data.refunds.length > 0 && (
        <section className={card}>
          <h3 className={h3}>{t('crm.dop.refunds')} · {data.refunds.length}</h3>
          <ul className="divide-y divide-slate-100">
            {data.refunds.map(r => (
              <li key={r.studentId} className="py-2.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm">
                <span className="flex-1 min-w-[180px]"><Name row={r} onOpenLead={onOpenLead} /> <span className="block text-xs text-slate-500">{[r.course, r.reason, formatDay(r.on)].filter(Boolean).join(' · ')}</span></span>
                <b className="text-slate-900">{formatSum(r.refund)}</b>
                {data.canRefund && <button type="button" className={`${primaryBtn} !py-1.5`} onClick={() => setDialog({ refund: r })}>{t('crm.pay.refund_do')}</button>}
              </li>
            ))}
          </ul>
        </section>
      )}
      {dialog?.request && (
        <DecisionDialog {...dialog} text={requestText(dialog.request)} onClose={() => setDialog(null)}
          onSave={async (b) => { await crm.decideRequest(dialog.request.id, b); done(t(dialog.approve ? 'crm.pay.approved' : 'crm.pay.rejected')) }} />
      )}
      {dialog?.refund && (
        <RefundDialog row={dialog.refund} onClose={() => setDialog(null)}
          onSave={async (b) => { await crm.payAction(dialog.refund.studentId, 'refund', b); done(t('crm.pay.refunded')) }} />
      )}
    </div>
  )
}

/** The trial run before the switch is turned on (settings → «Правила»): nothing has been written yet. */
export function TransferReport({ data: d }) {
  const line = (label, value, hint) => (
    <div className="flex items-baseline justify-between gap-3 py-1.5 text-sm"><span className="text-slate-600">{label}{hint && <span className="block text-xs text-slate-500">{hint}</span>}</span><b className="text-slate-900 text-right">{value}</b></div>
  )
  const people = (n, sum) => `${t('crm.dop.students', { n })} · ${formatSum(sum)}`
  return (
    <div className="space-y-3" data-testid="transfer-report">
      <div className="divide-y divide-slate-100">
        {line(t('crm.tr.before'), formatSum(d.before), t('crm.tr.before_hint'))}
        {line(t('crm.tr.after'), formatSum(d.after))}
        {line(t('crm.tr.difference'), formatSum(d.difference), d.difference ? t('crm.tr.difference_hint') : t('crm.tr.same'))}
        {line(t('crm.tr.scheduled'), people(d.scheduled.count, d.scheduled.sum), t('crm.tr.scheduled_hint'))}
        {line(t('crm.tr.no_schedule'), people(d.noSchedule.count, d.noSchedule.sum), t('crm.tr.no_schedule_hint'))}
        {line(t('crm.tr.deals'), d.deals)}
        {line(t('crm.tr.debtors'), `${d.debtorsNow} → ${d.debtorsAfter}`, t('crm.tr.debtors_hint'))}
        {line(t('crm.tr.overdue'), d.states.overdue + d.states.overdue_long, t('crm.tr.overdue_hint', { n: d.states.overdue_long }))}
      </div>
      {d.differences.length > 0 && <Names title={t('crm.tr.differences')} rows={d.differences} extra={(r) => t(`crm.tr.reason.${r.reason}`)} />}
      {d.noSchedule.items.length > 0 && <Names title={t('crm.tr.no_schedule_list')} rows={d.noSchedule.items} extra={(r) => r.course} />}
    </div>
  )
}

const Names = ({ title, rows, extra }) => (
  <details className="text-sm">
    <summary className="cursor-pointer text-blue-600 font-medium">{title} · {rows.length}</summary>
    <ul className="mt-2 max-h-56 overflow-y-auto divide-y divide-slate-100">
      {rows.map(r => <li key={r.studentId} className="py-1.5 flex justify-between gap-3"><span className="min-w-0 text-slate-800">{r.name} <span className="text-xs text-slate-500">{extra(r)}</span></span><span className="whitespace-nowrap text-slate-700">{formatSum(r.debt)}</span></li>)}
    </ul>
  </details>
)
