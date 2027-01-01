// «Аналитика» with the rule `analytics` on: the reports of section 13 of
// docs/ТЗ_CRM.md over the CRM's own data. The period, the filters and the
// report live in the address: /crm/analytics/<report>?period=&branch=&who=…

import { useState, useMemo, useCallback } from 'react'
import { Link, useLocation } from 'react-router-dom'
import { SlidersHorizontal } from 'lucide-react'
import { crm, SOURCES, sourceMeta, dataName } from '../../../backend/crm'
import { branchKey } from '../../../utils/branchMatch'
import { tr as t } from '../../../i18n'
import Modal from '../../Modal'
import { useLive } from '../useLive'
import { useCrm, NavTabs, Spinner, Failed, Stale, inputCls, primaryBtn, quietBtn } from '../common'
import { ListContext } from './ui'
import Details from './Details'
import Reconcile from './Reconcile'
import { Summary, Funnel, Managers, Sources, Losses, Payments, Returns, Calls, Ai } from './views'

const VIEWS = { summary: Summary, funnel: Funnel, managers: Managers, sources: Sources, losses: Losses, payments: Payments, returns: Returns, calls: Calls, ai: Ai }
const TABLES = {
  default: ['crm_leads', 'payments'], calls: ['crm_calls'], payments: ['payment_plans', 'payments'], ai: ['crm_conversations', 'crm_leads'],
  reconcile: ['crm_rules'], // not live: it reads a month of amoCRM
}
const FILTERS = ['who', 'branch', 'course', 'source']
const PERIODS = ['month', 'prev', '7', '30', 'custom']
const today = () => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 10)
const shift = (iso, days) => new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10)
const previousMonth = (iso) => shift(iso.slice(0, 8) + '01', -1).slice(0, 7)

/** Days of a period in the school's time (Tashkent). */
function rangeOf(period, from, to) {
  const now = today()
  if (period === 'prev') { const last = shift(now.slice(0, 8) + '01', -1); return [last.slice(0, 8) + '01', last] }
  if (period === '7' || period === '30') return [shift(now, 1 - Number(period)), now]
  if (period === 'custom' && from && to) return [from, to]
  return [now.slice(0, 8) + '01', now]
}
const selectCls = 'h-9 min-w-0 max-w-[180px] bg-white/70 border border-slate-200 text-sm rounded-xl px-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500'

export default function Reports({ tab, params, onParams, onOpenLead }) {
  const { data: access, error, reload } = useLive(crm.reports, 'reports', ['crm_rules'], { delay: 1000 })
  if (!access) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  const name = access.reports.includes(tab) ? tab : access.reports[0]
  return <Report key={name === 'reconcile' ? name : 'period'} name={name} access={access} params={params} onParams={onParams} onOpenLead={onOpenLead} />
}

const nothing = () => {}

function Report({ name, access, params, onParams, onOpenLead }) {
  const [list, setList] = useState(null)
  const period = PERIODS.includes(params.get('period')) ? params.get('period') : 'month'
  const [from, to] = rangeOf(period, params.get('from'), params.get('to'))
  const month = params.get('month') || previousMonth(today())
  const filters = Object.fromEntries(FILTERS.map(k => [k, params.get(k) || '']))
  const group = params.get('group') || '', funnel = params.get('funnel') || ''
  const check = name === 'reconcile'
  const text = JSON.stringify(check ? { month } : {
    from, to, responsibleId: filters.who, branchId: filters.branch, courseId: filters.course, source: filters.source,
    ...(name === 'losses' && { group }), ...(name === 'funnel' && { funnel }),
  })
  const query = useMemo(() => JSON.parse(text), [text])
  const key = `${name}${text}`
  const { data, error, reload } = useLive(
    () => crm.report(name, query).then(body => ({ name, key, body })), key, TABLES[name] || TABLES.default, { delay: 5000 })
  const open = useCallback((cell, title) => setList({ report: name, params: query, cell, title }), [name, query])

  // While another period loads, the old figures stay, dimmed and without lists;
  // if it fails, they go: they are not what the filters say
  const current = data?.key === key
  const ready = current || (data?.name === name && !error)
  const View = VIEWS[name]
  return (
    <ListContext.Provider value={current ? open : nothing}>
      <div className="space-y-3 rep" data-testid="crm-reports">
        <Tabs names={access.reports} now={name} />
        {check && (
          <input type="month" value={month} max={today().slice(0, 7)} aria-label={t('rep.rec.month')} onChange={e => e.target.value && onParams({ month: e.target.value })}
            className="h-9 bg-white/70 border border-slate-200 text-sm rounded-xl px-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500" />
        )}
        {!check && <Filters access={access} period={period} range={[from, to]} value={filters} onParams={onParams} />}
        {access.scope === 'own' && <p className="text-xs text-slate-500">{t('rep.mine')}</p>}
        {current && <Stale error={error} onRetry={reload} />}
        {!ready ? (error ? <Failed error={error} onRetry={reload} /> : <Spinner />) : (
          <div className={current ? '' : 'opacity-50 transition-opacity'} aria-busy={!current}>
            {check ? <Reconcile data={data.body} />
              : <View data={data.body} params={{ group, funnel }} onParams={onParams} />}
          </div>
        )}
      </div>
      {list && <Details query={list} hidden={!!params.get('lead')} onClose={() => setList(null)} onOpenLead={onOpenLead} />}
    </ListContext.Provider>
  )
}

function Tabs({ names, now }) {
  const { search } = useLocation()
  const keep = new URLSearchParams(search)
  for (const k of ['lead', 'contact', 'group', 'funnel', 'month']) keep.delete(k)
  const tail = keep.size ? `?${keep}` : ''
  return (
    <NavTabs role="navigation" aria-label={t('crm.nav.analytics')}>
      {names.map(id => (
        <Link key={id} to={`/crm/analytics/${id}${tail}`} replace aria-current={id === now ? 'page' : undefined}
          className={`shrink-0 px-3 py-2 text-sm rounded-xl whitespace-nowrap ${id === now ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'}`}>
          {t(`rep.tab.${id}`)}
        </Link>
      ))}
    </NavTabs>
  )
}

function Filters({ access, period, range, value, onParams }) {
  const { staff, branches, courses } = useCrm()
  const [open, setOpen] = useState(false)
  const branchList = [...new Map(branches.map(b => [branchKey(b.id, branches), b])).values()]
  const count = FILTERS.filter(k => value[k]).length
  const lists = {
    // a manager sees only their own, a head — their own branch
    who: access.scope !== 'own' && [...staff.map(e => [e._docId, e.name]), ['none', t('rep.nobody')]],
    branch: access.scope === 'all' && branchList.length > 1 && branchList.map(b => [b.id, dataName(b.name)]),
    course: courses.length > 1 && courses.map(c => [c.id, c.name]),
    source: SOURCES.filter(s => s !== 'return').map(s => [s, sourceMeta(s).label]),
  }
  const select = (k, cls) => lists[k] && (
    <select key={k} value={value[k]} aria-label={t(`rep.filter.${k}`)} onChange={e => onParams({ [k]: e.target.value })} className={cls}>
      <option value="">{t(`rep.filter.all_${k}`)}</option>
      {lists[k].map(([id, text]) => <option key={id} value={id}>{text}</option>)}
    </select>
  )
  const setPeriod = (id) => onParams({ period: id === 'month' ? '' : id, from: id === 'custom' ? range[0] : '', to: id === 'custom' ? range[1] : '' })
  const setDay = (k) => (e) => {
    if (!e.target.value) return
    const next = { from: range[0], to: range[1], [k]: e.target.value }
    if (next.from > next.to) next[k === 'from' ? 'to' : 'from'] = e.target.value
    onParams({ period: 'custom', ...next })
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <select value={period} aria-label={t('rep.period')} onChange={e => setPeriod(e.target.value)} className={`${selectCls} max-md:flex-1`}>
        {PERIODS.map(id => <option key={id} value={id}>{t(`rep.period.${id}`)}</option>)}
      </select>
      {period === 'custom' && (
        <span className="flex items-center gap-1.5 max-md:order-last max-md:w-full">
          <input type="date" value={range[0]} max={today()} aria-label={t('crm.filter.from')} onChange={setDay('from')} className={`${selectCls} max-md:flex-1`} />
          <span className="text-slate-500">—</span>
          <input type="date" value={range[1]} aria-label={t('crm.filter.to')} onChange={setDay('to')} className={`${selectCls} max-md:flex-1`} />
        </span>
      )}
      <span className="hidden md:contents">{FILTERS.map(k => select(k, selectCls))}</span>
      <button type="button" onClick={() => setOpen(true)}
        className={`md:hidden h-9 flex items-center gap-1.5 px-3 rounded-xl text-sm border ${count ? 'bg-blue-50 text-blue-700 border-blue-200' : 'bg-white/70 border-slate-200 text-slate-700'}`}>
        <SlidersHorizontal size={15} /> {t('rep.filter.open')}{count > 0 && <b>{count}</b>}
      </button>
      {count > 0 && <button type="button" onClick={() => onParams(Object.fromEntries(FILTERS.map(k => [k, ''])))} className="hidden md:block text-sm text-slate-500 hover:text-slate-800 px-1">{t('rep.filter.reset')}</button>}
      {open && (
        <Modal isOpen onClose={() => setOpen(false)} title={t('rep.filter.open')} closeOnEscape>
          <div className="crm space-y-3">
            {FILTERS.filter(k => lists[k]).map(k => <label key={k} className="block text-xs text-slate-500">{t(`rep.filter.${k}`)}<span className="block mt-1">{select(k, inputCls)}</span></label>)}
            <div className="flex gap-2 pt-1">
              <button type="button" onClick={() => onParams(Object.fromEntries(FILTERS.map(k => [k, ''])))} className={`${quietBtn} flex-1`}>{t('rep.filter.reset')}</button>
              <button type="button" onClick={() => setOpen(false)} className={`${primaryBtn} flex-1`}>{t('rep.filter.done')}</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  )
}
