// Deal filters shared by the board and the list. They live in the address
// (see filtersFrom / filtersTo), so a filtered screen survives a refresh, the
// back button and being sent to a colleague. `toQuery` turns them into the
// API's parameters (server/src/crm/leadQuery.js).

import { useState, useEffect } from 'react'
import { Search, SlidersHorizontal, X, ChevronDown, Columns3, Rows3 } from 'lucide-react'
import { SOURCES, sourceMeta, dataName } from '../../backend/crm'
import { branchKey } from '../../utils/branchMatch'
import { tr as t } from '../../i18n'
import Modal from '../Modal'
import { useCrm, inputCls, primaryBtn } from './common'

const TEXT = ['q', 'who', 'branch', 'source', 'status', 'period', 'from', 'to', 'tasks']

/** Address → filters: every key is a string, `tags` a list. */
export const filtersFrom = (params) => ({
  ...Object.fromEntries(TEXT.map(k => [k, params.get(k) || ''])),
  tags: (params.get('tags') || '').split(',').filter(Boolean),
})
/** Writes the filters into `params` (URLSearchParams); empty ones are removed. */
export function filtersTo(params, f) {
  for (const k of [...TEXT, 'tags']) {
    const v = String(f[k] || '') // a list joins with commas
    if (v) params.set(k, v)
    else params.delete(k)
  }
  return params
}

const PERIODS = ['today', 'yesterday', '7d', '30d', 'month', 'custom']
// Dates are school days in Tashkent (UTC+5), like the server's filters.
const tashkentDay = (offsetDays = 0) =>
  new Date(Date.now() + 5 * 3600_000 + offsetDays * 86400_000).toISOString().slice(0, 10)

function periodRange(f) {
  switch (f.period) {
    case 'today': return [tashkentDay(), tashkentDay()]
    case 'yesterday': return [tashkentDay(-1), tashkentDay(-1)]
    case '7d': return [tashkentDay(-6), tashkentDay()]
    case '30d': return [tashkentDay(-29), tashkentDay()]
    case 'month': return [tashkentDay().slice(0, 8) + '01', tashkentDay()]
    case 'custom': return [f.from, f.to]
    default: return ['', '']
  }
}

/** Filters → API query params. */
export function toQuery(f, { me, branches }) {
  const [createdFrom, createdTo] = periodRange(f)
  return {
    q: f.q.trim(),
    responsibleId: f.who === 'me' ? me : f.who,
    // one branch can be written as a slug or as a document id
    branchId: f.branch && [f.branch, ...branches.filter(b => branchKey(b.id, branches) === f.branch).map(b => b.id)].filter((v, i, a) => a.indexOf(v) === i).join(','),
    source: f.source, status: f.status, tags: f.tags.join(','),
    createdFrom, createdTo, tasks: f.tasks,
  }
}

const MORE = ['source', 'status', 'period', 'tasks']
const moreCount = (f) => MORE.filter(k => f[k]).length + (f.tags.length ? 1 : 0)
const selectCls = 'h-9 bg-white/70 border border-slate-200 text-sm rounded-xl px-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500'

export default function CrmFilters({ value, onChange, view, onView }) {
  const { staff, branches } = useCrm()
  const [q, setQ] = useState(value.q)
  const [open, setOpen] = useState(false)
  const set = (patch) => onChange({ ...value, ...patch })

  // Search is debounced; the rest applies at once
  useEffect(() => { setQ(value.q) }, [value.q])
  useEffect(() => {
    if (q === value.q) return
    const timer = setTimeout(() => onChange({ ...value, q }, true), 300)
    return () => clearTimeout(timer)
  }, [q]) // eslint-disable-line react-hooks/exhaustive-deps

  const branchList = [...new Map(branches.map(b => [branchKey(b.id, branches), b.name])).entries()]
  const count = moreCount(value)
  const phoneCount = count + (value.who ? 1 : 0) + (value.branch ? 1 : 0)
  const any = phoneCount > 0 || !!value.q

  const who = (cls) => (
    <select value={value.who} aria-label={t('crm.filter.who')} onChange={e => set({ who: e.target.value })} className={cls}>
      <option value="">{t('crm.filter.who_all')}</option>
      <option value="me">{t('crm.filter.who_me')}</option>
      <option value="none">{t('crm.filter.who_none')}</option>
      {staff.map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
    </select>
  )
  const branch = (cls) => branchList.length > 1 && (
    <select value={value.branch} aria-label={t('crm.filter.branch')} onChange={e => set({ branch: e.target.value })} className={cls}>
      <option value="">{t('crm.filter.branch_all')}</option>
      {branchList.map(([key, name]) => <option key={key} value={key}>{dataName(name)}</option>)}
    </select>
  )

  return (
    <div className="flex items-center gap-2">
      <div className="relative flex-1 min-w-0 md:max-w-xs">
        <Search size={16} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
        <input type="search" value={q} onChange={e => setQ(e.target.value)} placeholder={t('crm.filter.search')} aria-label={t('crm.filter.search')}
          className="w-full h-9 pl-8 pr-2 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
      </div>
      <span className="hidden md:contents">
        {who(`${selectCls} max-w-[170px]`)}
        {branch(`${selectCls} max-w-[150px]`)}
      </span>
      <button type="button" onClick={() => setOpen(true)} aria-label={t('crm.filter.more')}
        className={`h-9 shrink-0 flex items-center gap-1.5 px-3 rounded-xl text-sm border ${count ? 'bg-blue-50 text-blue-700 border-blue-200' : 'bg-white/70 border-slate-200 text-slate-700'}`}>
        <SlidersHorizontal size={15} /> <span className="hidden md:inline">{t('crm.filter.more')}</span>
        {count > 0 && <span className="hidden md:inline">({count})</span>}
        {phoneCount > 0 && <span className="md:hidden font-semibold">{phoneCount}</span>}
        <ChevronDown size={14} className="hidden md:block" />
      </button>
      {any && (
        <button type="button" onClick={() => onChange(filtersFrom(new URLSearchParams()))} title={t('crm.filter.reset')} aria-label={t('crm.filter.reset')}
          className="h-9 w-9 shrink-0 flex items-center justify-center rounded-xl text-slate-500 hover:text-slate-800 hover:bg-white/70"><X size={16} /></button>
      )}
      <div className="md:ml-auto shrink-0 flex gap-0.5 bg-white/60 border border-slate-200 rounded-xl p-0.5" role="group" aria-label={t('crm.view.label')}>
        {[['board', Columns3], ['list', Rows3]].map(([id, Icon]) => (
          <button key={id} type="button" onClick={() => onView(id)} aria-pressed={view === id} title={t(`crm.view.${id}`)} aria-label={t(`crm.view.${id}`)}
            className={`h-8 flex items-center gap-1.5 px-2.5 rounded-lg text-sm ${view === id ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-500 hover:text-slate-800'}`}>
            <Icon size={15} /> <span className="hidden lg:inline">{t(`crm.view.${id}`)}</span>
          </button>
        ))}
      </div>

      {open && <MoreFilters value={value} set={set} onClose={() => setOpen(false)} phone={<>{who(inputCls)}{branch(inputCls)}</>} />}
    </div>
  )
}

function MoreFilters({ value, set, onClose, phone }) {
  const { tags } = useCrm()
  const toggleTag = (name) => set({ tags: value.tags.includes(name) ? value.tags.filter(x => x !== name) : [...value.tags, name] })
  const field = (label, key, options) => (
    <label className="block text-xs text-slate-500">{label}
      <select value={value[key]} onChange={e => set({ [key]: e.target.value })} className={inputCls + ' mt-1'}>
        <option value="">{t('crm.filter.any')}</option>
        {options.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
      </select>
    </label>
  )
  return (
    <Modal isOpen closeOnEscape onClose={onClose} title={t('crm.filter.title')} size="sm">
      <div className="space-y-3">
        <div className="md:hidden space-y-3">{phone}</div>
        {field(t('crm.filter.status'), 'status', ['open', 'won', 'lost'].map(k => [k, t(`crm.filter.status_${k}`)]))}
        {field(t('crm.filter.tasks'), 'tasks', ['none', 'overdue'].map(k => [k, t(`crm.filter.tasks_${k}`)]))}
        {field(t('crm.filter.source'), 'source', SOURCES.map(k => [k, sourceMeta(k).label]))}
        {field(t('crm.filter.created'), 'period', PERIODS.map(k => [k, t(`crm.period.${k}`)]))}
        {value.period === 'custom' && (
          <div className="flex items-center gap-2">
            <input type="date" aria-label={t('crm.filter.from')} value={value.from} onChange={e => set({ from: e.target.value })} className={inputCls} />
            <span className="text-slate-400">—</span>
            <input type="date" aria-label={t('crm.filter.to')} value={value.to} onChange={e => set({ to: e.target.value })} className={inputCls} />
          </div>
        )}
        {tags.length > 0 && (
          <div>
            <p className="text-xs text-slate-500 mb-1.5">{t('crm.tags')}</p>
            <div className="flex flex-wrap gap-1.5 max-h-40 overflow-y-auto">
              {tags.map(x => {
                const on = value.tags.includes(x.name)
                return (
                  <button key={x.name} type="button" aria-pressed={on} onClick={() => toggleTag(x.name)}
                    className={`text-xs px-2.5 py-1.5 rounded-lg border ${on ? 'bg-blue-600 text-white border-transparent' : 'bg-white/70 border-slate-200 text-slate-600'}`}>
                    {x.name} <span className="opacity-60">{x.count}</span>
                  </button>
                )
              })}
            </div>
          </div>
        )}
        <div className="flex justify-end pt-1"><button type="button" onClick={onClose} className={primaryBtn}>{t('crm.filter.show')}</button></div>
      </div>
    </Modal>
  )
}
