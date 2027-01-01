// Deals as a table (like amo's list view): sorting, pages, selecting deals
// — on the page or every deal matching the filters — and acting on all of
// them at once: stage, manager, tags, a task, delete; CSV export.

import { useState, useEffect, useRef, useMemo } from 'react'
import {
  Loader, ArrowUp, ArrowDown, ChevronLeft, ChevronRight, Download, Trash2, Tag, UserCheck,
  ArrowRightLeft, ListPlus, X,
} from 'lucide-react'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { crm, sourceMeta, formatPhone, formatSum, formatDateTime, formatDue, dueState, dataName, isPostpay, payState, DUE_TEXT } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { useLive } from './useLive'
import { useCrm, Spinner, Failed, Stale, primaryBtn, Empty, SkeletonRows } from './common'
import { TaskFields, emptyTask, taskBody, taskReady } from './TaskDialogs'
import { LossReasonDialog } from './StageDialogs'

const PAGE = 50
const COLUMNS = [
  { key: 'title', sort: 'title' },
  { key: 'stage', sort: 'stage' },
  { key: 'task' },
  { key: 'responsible' },
  { key: 'amount', sort: 'amount', right: true },
  { key: 'source' },
  { key: 'created', sort: 'created' },
]
const inputCls = 'px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
// Phones: the column headers (sorting) are hidden in the card view
const PHONE_SORTS = [
  ['created:desc', 'new'], ['created:asc', 'old'], ['amount:desc', 'amount_desc'],
  ['amount:asc', 'amount_asc'], ['title:asc', 'name'], ['stage:asc', 'stage'],
]

export default function CrmList({ pipeline, query, refreshKey, onOpenLead, onChanged }) {
  const { me, can, staff, people, allStages } = useCrm()
  const [sort, setSort] = useState({ key: 'created', direction: 'desc' })
  const [page, setPage] = useState(0)
  const [selected, setSelected] = useState(() => new Set())
  const [allMatching, setAllMatching] = useState(false) // selection = every deal matching the filters
  const columns = COLUMNS.filter(c => can.seeMoney || c.key !== 'amount')
  const [busy, setBusy] = useState(false)
  const [dialog, setDialog] = useState(null) // 'tag-add' | 'tag-remove' | 'task' | { lost: stage }
  const running = useRef(false) // a double click must not apply a bulk action twice

  const params = useMemo(() => ({ pipelineId: pipeline.id, ...query, sort: sort.key, direction: sort.direction }), [pipeline.id, query, sort])
  const paramsKey = JSON.stringify(params)

  // New filters or sorting: back to page 1, nothing selected
  useEffect(() => { setPage(0); setSelected(new Set()); setAllMatching(false) }, [paramsKey])

  const { data, error, loading, reload } = useLive(
    () => crm.leads({ ...params, limit: PAGE, offset: page * PAGE }), `${paramsKey}:${page}`, ['crm_leads', 'crm_tasks'])
  useEffect(() => { if (refreshKey) reload() }, [refreshKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const items = data?.items || []
  const total = data?.total || 0
  const pageIds = items.map(l => l.id)
  const pageAllSelected = pageIds.length > 0 && pageIds.every(id => selected.has(id))
  const count = allMatching ? total : selected.size

  const toggle = (id) => {
    setAllMatching(false)
    setSelected(s => {
      const next = new Set(s)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const togglePage = () => {
    setAllMatching(false)
    setSelected(s => {
      const next = new Set(s)
      pageIds.forEach(id => (pageAllSelected ? next.delete(id) : next.add(id)))
      return next
    })
  }
  const clearSelection = () => { setSelected(new Set()); setAllMatching(false) }

  const sortBy = (key) => setSort(s => ({ key, direction: s.key === key && s.direction === 'desc' ? 'asc' : 'desc' }))

  const run = async (action, value, extra = {}) => {
    if (running.current) return
    running.current = true
    setBusy(true)
    try {
      const ids = allMatching ? await crm.leadIds(params) : [...selected]
      const res = await crm.bulk({ ids, action, value, ...extra })
      toast(t('crm.list.done', { n: res.updated }), 'success')
      clearSelection()
      onChanged()
      await reload()
    } catch (err) {
      toast(err.message, 'error')
    }
    running.current = false
    setBusy(false)
    setDialog(null)
  }

  const moveTo = (stageId) => {
    const stage = allStages[stageId]
    if (!stage) return
    if (stage.kind === 'lost') setDialog({ lost: stage })
    else run('stage', stageId)
  }

  const exportCsv = async () => {
    setBusy(true)
    try { await crm.exportLeads(params) } catch (err) { toast(err.message, 'error') }
    setBusy(false)
  }

  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <SkeletonRows n={10} />

  return (
    <div className={`space-y-2 ${loading ? 'opacity-60' : ''}`}>
      <Stale error={error} onRetry={reload} />
      {/* Bulk bar */}
      {count > 0 ? (
        <div className="glass-card p-3 flex flex-wrap items-center gap-2 sticky top-0 z-10">
          <span className="text-sm font-medium text-slate-700">{t('crm.list.selected', { n: count })}</span>
          {!allMatching && pageAllSelected && total > items.length && (
            <button onClick={() => setAllMatching(true)} className="text-xs text-blue-600 hover:underline">{t('crm.list.select_all', { n: total })}</button>
          )}
          <button onClick={clearSelection} className="text-xs text-slate-500 hover:text-slate-700 flex items-center gap-1"><X size={12} /> {t('crm.list.clear')}</button>
          <div className="flex flex-wrap gap-2 ml-auto items-center">
            <label className="flex items-center gap-1 text-xs text-slate-500">
              <ArrowRightLeft size={14} />
              <select disabled={busy} value="" aria-label={t('crm.stage')} onChange={e => moveTo(e.target.value)} className={inputCls + ' py-1.5'}>
                <option value="">{t('crm.stage')}…</option>
                {pipeline.stages.map(s => <option key={s.id} value={s.id}>{dataName(s.name)}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-1 text-xs text-slate-500">
              <UserCheck size={14} />
              <select disabled={busy} value="" aria-label={t('crm.field.responsible')} onChange={e => run('responsible', e.target.value === 'none' ? null : e.target.value)} className={inputCls + ' py-1.5'}>
                <option value="">{t('crm.field.responsible')}…</option>
                {can.assign && <option value="none">— {t('crm.list.unassign')} —</option>}
                {(can.assign ? staff : staff.filter(e => e._docId === me)).map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
              </select>
            </label>
            <button disabled={busy} onClick={() => setDialog('tag-add')} className="px-3 py-1.5 text-xs rounded-lg bg-white border border-slate-200 hover:bg-slate-50 flex items-center gap-1"><Tag size={13} /> {t('crm.list.tag_add')}</button>
            <button disabled={busy} onClick={() => setDialog('tag-remove')} className="px-3 py-1.5 text-xs rounded-lg bg-white border border-slate-200 hover:bg-slate-50 flex items-center gap-1"><Tag size={13} /> {t('crm.list.tag_remove')}</button>
            <button disabled={busy} onClick={() => setDialog('task')} className="px-3 py-1.5 text-xs rounded-lg bg-white border border-slate-200 hover:bg-slate-50 flex items-center gap-1"><ListPlus size={13} /> {t('crm.task')}</button>
            {can.delete && (
              <button disabled={busy} onClick={() => window.confirm(t('crm.list.delete_confirm', { n: count })) && run('delete')}
                className="px-3 py-1.5 text-xs rounded-lg text-red-600 hover:bg-red-50 flex items-center gap-1"><Trash2 size={13} /> {t('crm.delete')}</button>
            )}
            {busy && <Loader size={16} className="animate-spin text-slate-400" />}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-2 px-1">
          <div className="flex items-center gap-3">
            <label className="md:hidden flex items-center gap-1.5 text-sm text-slate-500">
              <input type="checkbox" disabled={!can.write} checked={pageAllSelected} onChange={togglePage} /> {t('crm.list.all')}
            </label>
            <p className="text-sm text-slate-500">{t('crm.found', { n: total })}</p>
          </div>
          <select value={`${sort.key}:${sort.direction}`} aria-label={t('crm.sort')}
            onChange={e => { const [key, direction] = e.target.value.split(':'); setSort({ key, direction }) }}
            className="md:hidden ml-auto bg-white/50 text-sm rounded-xl px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500">
            {PHONE_SORTS.map(([v, k]) => <option key={v} value={v}>{t(`crm.sort.${k}`)}</option>)}
          </select>
          {can.export && total > 0 && (
            <button onClick={exportCsv} disabled={busy}
              className="flex items-center gap-1.5 text-sm text-slate-600 hover:text-slate-900 disabled:opacity-50">
              <Download size={15} /> Excel (CSV)
            </button>
          )}
        </div>
      )}

      {/* Table */}
      <div className="glass-card overflow-x-auto">
        <table className="table-cards w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-slate-500 border-b border-slate-100">
              <th className="p-3 w-8"><input type="checkbox" disabled={!can.write} checked={pageAllSelected} onChange={togglePage} aria-label={t('crm.list.select_page')} /></th>
              {columns.map(c => (
                <th key={c.key} className={`p-3 font-medium whitespace-nowrap ${c.right ? 'text-right' : ''}`}>
                  {c.sort ? (
                    <button onClick={() => sortBy(c.sort)} className="inline-flex items-center gap-1 hover:text-slate-800">
                      {t(`crm.col.${c.key}`)}
                      {sort.key === c.sort && (sort.direction === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
                    </button>
                  ) : t(`crm.col.${c.key}`)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {items.length === 0 && (
              <tr><td colSpan={columns.length + 1} ><Empty title={t('crm.list.none')} /></td></tr>
            )}
            {items.map(lead => {
              const stage = allStages[lead.stageId]
              const due = lead.nextTaskAt && dueState(lead.nextTaskAt)
              const checked = allMatching || selected.has(lead.id)
              return (
                <tr key={lead.id} className={`border-b border-slate-100 ${checked ? 'bg-blue-50/50' : 'hover:bg-slate-50'}`}>
                  <td data-card="select" className="p-3"><input type="checkbox" disabled={!can.write} checked={checked} onChange={() => toggle(lead.id)} aria-label={t('crm.list.select')} /></td>
                  <td data-card="title" className="p-3 max-w-[280px]">
                    <button onClick={() => onOpenLead(lead.id)} className="block w-full min-w-0 text-left">
                      <p className="font-medium text-slate-900 hover:text-blue-700 truncate">{lead.contact?.name || lead.title || t('crm.no_name')}</p>
                      <p className="text-xs text-slate-500 truncate">
                        {[formatPhone(lead.contact?.phones?.[0]), lead.contact?.name && lead.contact.name !== lead.title && lead.title].filter(Boolean).join(' · ')}
                      </p>
                    </button>
                    {lead.tags?.length > 0 && (
                      <div className="flex flex-wrap gap-1 mt-1">
                        {lead.tags.map(x => <span key={x} className="text-[11px] bg-slate-100 text-slate-600 rounded px-1.5 py-0.5">{x}</span>)}
                      </div>
                    )}
                  </td>
                  <td className="p-3 whitespace-nowrap">
                    <span className="inline-flex items-center gap-1.5 text-xs">
                      <span className="w-2 h-2 rounded-full" style={{ background: stage?.color || '#94a3b8' }} />
                      {dataName(stage?.name) || '—'}
                    </span>
                  </td>
                  <td data-card="wide" className="p-3 text-xs max-w-[240px]">
                    {due ? (
                      <span className="block truncate" title={lead.nextTaskText}><span className={DUE_TEXT[due]}>{formatDue(lead.nextTaskAt)}</span>{lead.nextTaskText && <span className="text-slate-500"> · {lead.nextTaskText}</span>}</span>
                    ) : isPostpay(lead) ? <span className={`rounded px-1.5 py-0.5 font-medium ${payState(lead.saleState, stage?.code === 'frozen').cls}`}>{payState(lead.saleState, stage?.code === 'frozen').text}</span>
                      : stage?.kind === 'open' ? <span className="text-slate-500">{t('crm.no_task')}</span> : ''}
                  </td>
                  <td className="p-3 whitespace-nowrap text-slate-600">{people[lead.responsibleId]?.name || lead.custom?.amoResponsible || '—'}</td>
                  {can.seeMoney && <td className="p-3 whitespace-nowrap text-right display figure text-[0.9375rem] !font-semibold text-slate-900">{lead.amount > 0 ? formatSum(lead.amount) : ''}</td>}
                  <td className="p-3 whitespace-nowrap text-xs text-slate-500">{sourceMeta(lead.source).label}</td>
                  <td className="p-3 whitespace-nowrap text-xs text-slate-500">{formatDateTime(lead.createdAt)}</td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {total > PAGE && (
        <div className="flex items-center justify-center gap-3 text-sm text-slate-600">
          <button disabled={page === 0} onClick={() => setPage(p => p - 1)} aria-label={t('crm.prev')} className="p-2 rounded-lg hover:bg-slate-100 disabled:opacity-30"><ChevronLeft size={16} /></button>
          <span>{t('crm.page', { from: page * PAGE + 1, to: Math.min(total, (page + 1) * PAGE), total })}</span>
          <button disabled={(page + 1) * PAGE >= total} onClick={() => setPage(p => p + 1)} aria-label={t('crm.next')} className="p-2 rounded-lg hover:bg-slate-100 disabled:opacity-30"><ChevronRight size={16} /></button>
        </div>
      )}

      {(dialog === 'tag-add' || dialog === 'tag-remove') && (
        <TagDialog remove={dialog === 'tag-remove'} count={count} busy={busy} onCancel={() => setDialog(null)}
          onConfirm={(tags) => run(dialog === 'tag-add' ? 'addTags' : 'removeTags', tags)} />
      )}
      {dialog === 'task' && (
        <TaskDialog count={count} me={me} staff={staff} busy={busy} onCancel={() => setDialog(null)} onConfirm={(task) => run('task', task)} />
      )}
      {dialog?.lost && (
        <LossReasonDialog lead={{ title: t('crm.list.n_deals', { n: count }) }} busy={busy} onCancel={() => setDialog(null)}
          onConfirm={(reason) => run('stage', dialog.lost.id, reason)} />
      )}
    </div>
  )
}

function TagDialog({ remove, count, busy, onCancel, onConfirm }) {
  const [text, setText] = useState('')
  const tags = text.split(',').map(x => x.trim()).filter(Boolean)
  return (
    <Modal isOpen closeOnEscape onClose={onCancel} title={t(remove ? 'crm.list.tags_remove' : 'crm.list.tags_add')} size="sm">
      <div className="space-y-3">
        <p className="text-sm text-slate-600">{t('crm.list.tags_text', { n: count })}</p>
        <input autoFocus value={text} onChange={e => setText(e.target.value)} onKeyDown={e => e.key === 'Enter' && tags.length && !busy && onConfirm(tags)}
          aria-label={t('crm.tags')} className={inputCls + ' w-full'} />
        <div className="flex justify-end gap-2">
          <button onClick={onCancel} className="px-3 py-2 text-sm rounded-xl text-slate-600 hover:bg-white">{t('crm.cancel')}</button>
          <button disabled={busy || !tags.length} onClick={() => onConfirm(tags)} className="px-4 py-2 text-sm rounded-xl bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40">
            {t(remove ? 'crm.remove' : 'crm.add')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

function TaskDialog({ count, me, staff, busy, onCancel, onConfirm }) {
  const [form, setForm] = useState(() => emptyTask(me))
  return (
    <Modal isOpen closeOnEscape onClose={onCancel} title={t('crm.list.task_title')} size="sm">
      <div className="space-y-3">
        <p className="text-sm text-slate-600">{t('crm.list.task_text', { n: count })}</p>
        <TaskFields value={form} onChange={setForm} staff={staff} />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="px-3 py-2 text-sm rounded-xl text-slate-600 hover:bg-white">{t('crm.cancel')}</button>
          <button type="button" disabled={busy || !taskReady(form)} onClick={() => onConfirm(taskBody(form))} className={primaryBtn}>{t('crm.create')}</button>
        </div>
      </div>
    </Modal>
  )
}
