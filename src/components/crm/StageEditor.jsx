// Pipeline editor for managers: rename, reorder and recolour stages, add
// and remove them, create more pipelines. Every change is saved right away.

import { useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowUp, ArrowDown, Trash2, Plus, Star, Lock } from 'lucide-react'
import { crm, dataName, mainFunnels } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'

const KINDS = ['open', 'won', 'lost']
const inputCls = 'px-3 py-2 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

export default function StageEditor({ pipeline, pipelines, openCounts = {}, dealsLink, onChanged, onSelect }) {
  const [newStage, setNewStage] = useState('')
  const [newPipeline, setNewPipeline] = useState('')
  const [busy, setBusy] = useState(false)
  const stages = pipeline.stages
  const mains = mainFunnels(pipelines)
  const hidden = pipelines.filter(p => !mains.includes(p))
  const standard = ['sales', 'postpay', 'return'].every(code => mains.some(p => p.code === code))

  const run = async (fn) => {
    setBusy(true)
    try {
      await fn()
    } catch (err) {
      toast(err.message, 'error')
    }
    await onChanged()
    setBusy(false)
  }

  // Sorts are rewritten as 0..n in the given order (only changed ones are sent).
  const renumber = (ordered) => Promise.all(
    ordered.map((s, i) => (s.sort === i ? null : crm.updateStage(s.id, { sort: i }))).filter(Boolean)
  )

  const move = (index, delta) => run(async () => {
    const ordered = [...stages]
    const [s] = ordered.splice(index, 1)
    ordered.splice(index + delta, 0, s)
    await renumber(ordered)
  })

  const addStage = () => run(async () => {
    const name = newStage.trim()
    if (!name) return
    const created = await crm.addStage(pipeline.id, { name, color: '#6366f1', kind: 'open' })
    // a new working stage goes before «Успешно» / «Отказ»
    const ordered = [...stages]
    const firstClosed = ordered.findIndex(s => s.kind !== 'open')
    ordered.splice(firstClosed === -1 ? ordered.length : firstClosed, 0, { ...created, sort: -1 })
    await renumber(ordered)
    setNewStage('')
  })

  const removeStage = (stage) => {
    if (!window.confirm(t('crm.stages.delete_confirm', { name: dataName(stage.name) }))) return
    run(() => crm.deleteStage(stage.id))
  }

  const addPipeline = () => run(async () => {
    const name = newPipeline.trim()
    if (!name) return
    const created = await crm.createPipeline({ name })
    setNewPipeline('')
    onSelect(created.id)
  })

  return (
      <div className={`space-y-6 ${busy ? 'opacity-60 pointer-events-none' : ''}`}>
        <div className="flex flex-wrap items-end gap-2">
          <label className="flex-1 min-w-[200px] text-xs text-slate-500">{t('crm.stages.funnel_name')}
            <input key={pipeline.id + pipeline.name} defaultValue={pipeline.name} className={inputCls + ' w-full mt-1'}
              onBlur={e => { const v = e.target.value.trim(); if (v && v !== pipeline.name) run(() => crm.updatePipeline(pipeline.id, { name: v })) }} />
          </label>
          {pipeline.isDefault ? (
            <span className="flex items-center gap-1 text-xs text-amber-700 bg-amber-50 rounded-xl px-3 py-2.5"><Star size={14} /> {t('crm.stages.main')}</span>
          ) : (standard && pipeline.code !== 'sales') ? null : (
            <button onClick={() => run(() => crm.updatePipeline(pipeline.id, { isDefault: true }))}
              className="text-xs px-3 py-2.5 rounded-xl border border-slate-200 bg-white/70 hover:bg-white">{t('crm.stages.make_main')}</button>
          )}
        </div>

        <div className="space-y-2">
          <p className="text-sm font-semibold text-slate-800">{t('crm.stages')}</p>
          {stages.map((s, i) => (
            <div key={s.id} className="flex flex-wrap items-center gap-2 bg-white/60 rounded-xl p-2 border border-slate-100">
              <input type="color" defaultValue={s.color || '#94a3b8'} title={t('crm.stages.color')} aria-label={t('crm.stages.color')}
                onBlur={e => e.target.value !== s.color && run(() => crm.updateStage(s.id, { color: e.target.value }))}
                className="w-9 h-9 rounded-lg border border-slate-200 cursor-pointer bg-transparent" />
              <input key={s.id + s.name} defaultValue={s.name} aria-label={t('crm.stages.name')} className={inputCls + ' flex-1 min-w-[160px]'}
                onBlur={e => { const v = e.target.value.trim(); if (v && v !== s.name) run(() => crm.updateStage(s.id, { name: v })) }} />
              <select value={s.kind} aria-label={t('crm.filter.status')} disabled={!!s.code} onChange={e => run(() => crm.updateStage(s.id, { kind: e.target.value }))} className={inputCls}>
                {KINDS.map(k => <option key={k} value={k}>{t(`crm.filter.status_${k}`)}</option>)}
              </select>
              <label className="flex items-center gap-1 text-xs text-slate-500" title={t('crm.stages.inbox_hint')}>
                <input type="checkbox" checked={s.isInbox} disabled={s.kind !== 'open'}
                  onChange={e => run(() => crm.updateStage(s.id, { isInbox: e.target.checked }))} />
                {t('crm.stages.inbox')}
              </label>
              <div className="flex gap-1 ml-auto">
                <button disabled={i === 0} onClick={() => move(i, -1)} aria-label={t('crm.up')} className="p-2 rounded-lg hover:bg-white disabled:opacity-30"><ArrowUp size={15} /></button>
                <button disabled={i === stages.length - 1} onClick={() => move(i, 1)} aria-label={t('crm.down')} className="p-2 rounded-lg hover:bg-white disabled:opacity-30"><ArrowDown size={15} /></button>
                {s.code
                  ? <span title={t('crm.stages.locked')} className="p-2 text-slate-300"><Lock size={15} /></span>
                  : <button onClick={() => removeStage(s)} aria-label={t('crm.stages.delete')} className="p-2 rounded-lg text-red-500 hover:bg-red-50"><Trash2 size={15} /></button>}
              </div>
            </div>
          ))}
          <div className="flex gap-2">
            <input value={newStage} onChange={e => setNewStage(e.target.value)} placeholder={t('crm.stages.new_hint')} aria-label={t('crm.stages.new_hint')}
              onKeyDown={e => e.key === 'Enter' && addStage()} className={inputCls + ' flex-1 min-w-0'} />
            <button onClick={addStage} disabled={!newStage.trim()}
              className="shrink-0 flex items-center gap-1 px-3 py-2 rounded-xl text-sm bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40">
              <Plus size={15} /> {t('crm.stage')}
            </button>
          </div>
          <p className="text-xs text-slate-500">{t('crm.stages.not_empty')}</p>
        </div>

        <div className="space-y-2 pt-4 border-t border-slate-100">
          <p className="text-sm font-semibold text-slate-800">{t('crm.stages.other')}</p>
          {mains.filter(p => p.id !== pipeline.id).map(p => (
            <button key={p.id} onClick={() => onSelect(p.id)}
              className="block w-full text-left text-sm px-3 py-2 rounded-xl bg-white/60 hover:bg-white border border-slate-100">
              {dataName(p.name)} {p.isDefault && <span className="text-xs text-amber-600">· {t('crm.stages.is_main')}</span>}
            </button>
          ))}
          {/* with the three standard funnels one more would be hidden at once */}
          {!standard && <div className="flex gap-2">
            <input value={newPipeline} onChange={e => setNewPipeline(e.target.value)} placeholder={t('crm.stages.new_funnel_hint')} aria-label={t('crm.stages.new_funnel_hint')}
              onKeyDown={e => e.key === 'Enter' && addPipeline()} className={inputCls + ' flex-1 min-w-0'} />
            <button onClick={addPipeline} disabled={!newPipeline.trim()}
              className="shrink-0 flex items-center gap-1 px-3 py-2 rounded-xl text-sm bg-white border border-slate-200 hover:bg-slate-50 disabled:opacity-40">
              <Plus size={15} /> {t('crm.funnel')}
            </button>
          </div>}
        </div>

        {hidden.length > 0 && (
          <div className="space-y-2 pt-4 border-t border-slate-100" data-testid="hidden-funnels">
            <p className="text-sm font-semibold text-slate-800">{t('crm.stages.hidden')}</p>
            <p className="text-xs text-slate-500">{t('crm.stages.hidden_hint')}</p>
            {hidden.map(p => (
              <div key={p.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-sm px-3 py-2 rounded-xl bg-white/60 border border-slate-100">
                <span className="text-slate-700 min-w-0 [overflow-wrap:anywhere]">{dataName(p.name)}</span>
                <span className="flex items-center gap-4">
                  <span className={`text-xs ${openCounts[p.id] ? 'text-amber-700' : 'text-slate-500'}`}>{t('crm.stages.hidden_open', { n: openCounts[p.id] || 0 })}</span>
                  <Link to={dealsLink(p, '')} className="text-sm text-blue-600 hover:text-blue-700">{t('crm.stages.hidden_show')}</Link>
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
  )
}
