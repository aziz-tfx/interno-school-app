// Schedule of the rest of a payment: how many parts, when and how much.
// Used in the payment form and in the CRM. The parts always add up to the
// rest — the parent checks it with partsProblem() before saving.

import { Plus, X, Check, AlertCircle } from 'lucide-react'
import { PLAN_MODES, MAX_PARTS, addMonths, fitParts, isDate, scheduleParts } from '../utils/paymentPlan'
import { formatSum } from '../backend/crm'
import { tr as t } from '../i18n'

const field = 'min-w-0 px-2.5 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

/**
 * @param value   { mode, parts } — see EMPTY_SCHEDULE
 * @param basis   { rest, monthly, from }: what is left, the price of a month, the day to count months from
 */
export default function PaymentSchedule({ value, onChange, basis }) {
  const parts = scheduleParts(value, basis)
  const total = parts.reduce((s, p) => s + (Number(p.amount) || 0), 0)
  const gap = basis.rest - total
  // any change by hand makes it «Свой»
  const edit = (list) => onChange({ mode: 'custom', parts: list })
  const set = (i, patch) => edit(parts.map((p, k) => (k === i ? { ...p, ...patch } : p)))
  const add = () => {
    const last = parts.at(-1)
    edit([...parts, { date: addMonths(isDate(last?.date) ? last.date : basis.from, 1), amount: Math.max(0, gap) }])
  }
  const remove = (i) => {
    const left = parts.filter((_, k) => k !== i)
    edit(left.length ? left.map((p, k) => (k === left.length - 1 ? { ...p, amount: (Number(p.amount) || 0) + (Number(parts[i].amount) || 0) } : p)) : left)
  }
  const pick = (mode) => onChange(mode === 'custom' ? { mode, parts } : { mode, parts: [] })

  return (
    <div className="space-y-2.5" data-testid="payment-schedule">
      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('plan.title')}>
        {PLAN_MODES.map(mode => (
          <button key={mode} type="button" aria-pressed={value.mode === mode} onClick={() => pick(mode)}
            className={`px-3 py-1.5 rounded-lg text-xs font-medium border ${value.mode === mode ? 'bg-blue-600 text-white border-transparent' : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
            {t(`plan.mode.${mode}`)}
          </button>
        ))}
      </div>
      <ol className="space-y-1.5">
        {parts.map((p, i) => (
          <li key={i} className="flex items-center gap-1.5">
            <span className="w-5 shrink-0 text-xs text-slate-500 text-right">{i + 1}.</span>
            <input type="date" className={`${field} flex-1`} aria-label={t('plan.part_date', { n: i + 1 })} value={p.date} onChange={e => set(i, { date: e.target.value })} />
            <input inputMode="numeric" className={`${field} flex-1 text-right font-medium`} aria-label={t('plan.part_sum', { n: i + 1 })}
              value={p.amount ? Number(p.amount).toLocaleString('ru-RU') : ''} onChange={e => set(i, { amount: Number(e.target.value.replace(/\D/g, '')) || 0 })} />
            <button type="button" onClick={() => remove(i)} disabled={parts.length < 2} aria-label={t('plan.part_remove', { n: i + 1 })}
              className="shrink-0 p-1.5 rounded-lg text-slate-400 hover:text-red-600 disabled:opacity-0"><X size={15} /></button>
          </li>
        ))}
      </ol>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 border-t border-slate-200 pt-2 text-xs">
        <p className={`flex items-center gap-1 font-medium ${gap ? 'text-red-600' : 'text-emerald-700'}`} role="status">
          {gap ? <AlertCircle size={14} className="shrink-0" /> : <Check size={14} className="shrink-0" />}
          {gap ? t(gap > 0 ? 'plan.total_less' : 'plan.total_more', { total: formatSum(total), sum: formatSum(Math.abs(gap)) }) : t('plan.total_ok', { total: formatSum(total) })}
        </p>
        {gap !== 0 && parts.length > 0 && <button type="button" onClick={() => edit(fitParts(parts, gap).parts)} className="text-blue-600 font-medium hover:underline">{t('plan.fit')}</button>}
        {parts.length < MAX_PARTS && <button type="button" onClick={add} className="ml-auto inline-flex items-center gap-1 text-blue-600 font-medium hover:underline"><Plus size={13} /> {t('plan.add')}</button>}
      </div>
    </div>
  )
}
