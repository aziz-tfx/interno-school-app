// CRM set-up tabs (see CrmSettings.jsx): existing stages → the three
// standard funnels, the switches, loss reasons and the sales check.

import { useState, useEffect, useCallback } from 'react'
import { Link } from 'react-router-dom'
import { Plus, Trash2, CheckCircle2 } from 'lucide-react'
import { crm, dataName } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLanguage } from '../../contexts/LanguageContext'
import { Spinner, Failed, primaryBtn } from './common'
import Modal from '../Modal'
import { TransferReport } from './CrmPayments'
import AutomationRules from './AutomationRules'
import { forgetPlansStatus } from '../../backend/paymentPlans'

const inputCls = 'px-3 py-2 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
const primaryCls = 'px-4 py-2 rounded-xl text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40'
/** Data loaded once on opening: [data, error, reload, setData]. */
function useLoaded(fetcher) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const load = useCallback(() => {
    setError(null)
    return fetcher().then(setData).catch(setError)
  }, [fetcher])
  useEffect(() => { load() }, [load])
  return [data, error, load, setData]
}

const EMPTY = 'new' // «create a new funnel»

export function FunnelMapping({ onApplied }) {
  const [state, error, load, setState] = useLoaded(crm.mapping)
  const [chosen, setChosen] = useState({}) // funnel code → pipeline id | 'new'
  const [stages, setStages] = useState({}) // funnel code → { stage id → code | 'keep' }
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    if (!state) return
    setChosen(Object.fromEntries(state.funnels.map(f => [f.code, state.chosen[f.code] || EMPTY])))
    setStages(Object.fromEntries(state.funnels.map(f => [f.code, { ...(state.suggestions[f.code][state.chosen[f.code]] || {}) }])))
  }, [state])

  if (error) return <Failed error={error} onRetry={load} />
  if (!state || !chosen.sales) return <Spinner />

  const choose = (code, id) => {
    setChosen(c => ({ ...c, [code]: id }))
    setStages(s => ({ ...s, [code]: { ...(state.suggestions[code][id] || {}) } }))
  }
  const usedTwice = state.pipelines.find(p => Object.values(chosen).filter(id => id === p.id).length > 1)
  const untouched = state.pipelines.filter(p => !Object.values(chosen).includes(p.id))

  const apply = async () => {
    if (!window.confirm(t('crm.map.confirm'))) return
    setBusy(true)
    try {
      const { state: next, ...done } = await crm.applyMapping(Object.fromEntries(state.funnels.map(f => [f.code, {
        pipelineId: chosen[f.code] === EMPTY ? null : chosen[f.code], stages: stages[f.code],
      }])))
      setState(next)
      toast(t('crm.map.done', { created: done.created, moved: done.movedLeads }), 'success')
      onApplied()
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-slate-600">
        {t('crm.map.intro')}
      </p>
      {state.applied && (
        <p className="flex items-center gap-2 text-sm text-emerald-700 bg-emerald-50 rounded-xl px-3 py-2"><CheckCircle2 size={16} className="shrink-0" /> {t('crm.map.applied')}</p>
      )}
      {state.funnels.map(f => {
        const pipeline = state.pipelines.find(p => p.id === chosen[f.code])
        const missing = pipeline ? f.stages.filter(t => !Object.values(stages[f.code]).includes(t.code)) : []
        return (
          <section key={f.code} className="rounded-2xl bg-white/60 border border-slate-100 p-4 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-semibold text-slate-800 flex-1 min-w-[160px]">{dataName(f.name)}</p>
              <select aria-label={t('crm.map.funnel_for', { name: dataName(f.name) })} value={chosen[f.code]} disabled={state.pipelines.some(p => p.code === f.code)}
                onChange={e => choose(f.code, e.target.value)} className={inputCls + ' max-w-full'}>
                <option value={EMPTY}>{t('crm.map.create')}</option>
                {state.pipelines.filter(p => !p.code || p.code === f.code).map(p => <option key={p.id} value={p.id}>{dataName(p.name)}</option>)}
              </select>
            </div>
            {pipeline ? (
              <>
                <div className="space-y-1.5">
                  {pipeline.stages.map(s => (
                    <div key={s.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-2">
                      <p className="text-sm text-slate-700 min-w-0 [overflow-wrap:anywhere]">
                        {dataName(s.name)} <span className="text-xs text-slate-400 whitespace-nowrap">{t('crm.map.deals', { n: s.leads })}</span>
                      </p>
                      <select aria-label={t('crm.map.stage', { name: dataName(s.name) })} value={stages[f.code][s.id] || 'keep'}
                        onChange={e => setStages(all => ({ ...all, [f.code]: { ...all[f.code], [s.id]: e.target.value } }))}
                        className={inputCls + ' w-full min-w-0 py-1.5'}>
                        {s.kind === 'open' && <option value="keep">{t('crm.map.keep')}</option>}
                        {f.stages.filter(x => x.kind === s.kind).map(x => <option key={x.code} value={x.code}>{dataName(x.name)}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
                {missing.length > 0 && <p className="text-xs text-slate-500">{t('crm.map.will_add', { list: missing.map(x => dataName(x.name)).join(', ') })}</p>}
              </>
            ) : (
              <p className="text-xs text-slate-500">{t('crm.stages')}: {f.stages.map(x => dataName(x.name)).join(' → ')}</p>
            )}
          </section>
        )
      })}
      {untouched.length > 0 && <p className="text-xs text-slate-500">{t('crm.map.untouched', { list: untouched.map(p => dataName(p.name)).join(', ') })}</p>}
      {usedTwice && <p className="text-sm text-red-600">{t('crm.map.twice', { name: dataName(usedTwice.name) })}</p>}
      <div className="flex justify-end">
        <button onClick={apply} disabled={busy || !!usedTwice} className={primaryCls}>{t(busy ? 'crm.map.applying' : 'crm.map.apply')}</button>
      </div>
    </div>
  )
}

const RULES = ['autoStages', 'paymentPlans', 'access', 'dedupe', 'nextTask', 'stageFields']

export function CrmRules({ settings, onSettings }) {
  const [busy, setBusy] = useState(null)
  const [needsMapping, setNeedsMapping] = useState(false)
  const [confirming, setConfirming] = useState(false) // payment schedules: first the trial run of the transfer
  if (!settings) return <Spinner />
  const toggle = async (key, sure = false) => {
    if (key === 'paymentPlans' && !sure) {
      if (!settings.paymentPlans) return setConfirming(true)
      if (!window.confirm(t('crm.rules.paymentPlans_off'))) return
    }
    setConfirming(false)
    setBusy(key)
    try {
      onSettings(await crm.updateSettings({ [key]: !settings[key] }))
      if (key === 'paymentPlans') forgetPlansStatus()
    } catch (err) {
      toast(err.message, 'error')
      if ((key === 'autoStages' || key === 'paymentPlans') && err.status === 400) setNeedsMapping(true)
    }
    setBusy(null)
  }
  return (
    <div className="space-y-2">
      {needsMapping && (
        <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('crm.rules.map_first')} <Link to="/crm/settings/mapping" className="underline font-medium">{t('crm.set.mapping')}</Link></p>
      )}
      {RULES.map(key => (
        <label key={key} className="flex items-start gap-3 rounded-2xl bg-white/60 border border-slate-100 p-4 cursor-pointer">
          <input type="checkbox" className="mt-1 w-4 h-4 shrink-0" checked={!!settings[key]} disabled={busy !== null} onChange={() => toggle(key)} />
          <span className="min-w-0">
            <span className="block text-sm font-semibold text-slate-800">{t(`crm.rules.${key}`)}</span>
            <span className="block text-sm text-slate-500 mt-0.5">{t(`crm.rules.${key}_text`)}</span>
            {settings[key] && settings[`${key}Since`] && (
              <span className="block text-xs text-slate-400 mt-1">{t('crm.rules.since', { date: new Date(settings[`${key}Since`]).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' }) })}</span>
            )}
          </span>
        </label>
      ))}
      <AutomationRules settings={settings} onSettings={onSettings} onNeedsMapping={() => { setNeedsMapping(true); window.scrollTo({ top: 0, behavior: 'smooth' }) }} />
      <p className="text-xs text-slate-500">{t('crm.rules.note')}</p>
      {confirming && <TransferDialog onClose={() => setConfirming(false)} onConfirm={() => toggle('paymentPlans', true)} />}
    </div>
  )
}

/** What happens to today's debts, before anything is written. */
function TransferDialog({ onClose, onConfirm }) {
  const [data, error, load] = useLoaded(crm.transferReport)
  return (
    <Modal isOpen closeOnEscape onClose={onClose} title={t('crm.tr.title')}>
      <div className="space-y-4">
        <p className="text-sm text-slate-600">{t('crm.tr.text')}</p>
        {error ? <Failed error={error} onRetry={load} /> : !data ? <Spinner className="py-8" /> : <TransferReport data={data} />}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl text-sm text-slate-600 hover:bg-slate-100">{t('crm.tr.not_now')}</button>
          <button type="button" disabled={!data} onClick={onConfirm} className={primaryBtn}>{t('crm.tr.enable')}</button>
        </div>
      </div>
    </Modal>
  )
}

export function LossReasons() {
  const { language } = useLanguage()
  const [list, error, load] = useLoaded(crm.lossReasons)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  if (error) return <Failed error={error} onRetry={load} />
  if (!list) return <Spinner />

  const run = async (fn) => {
    setBusy(true)
    try { await fn() } catch (err) { toast(err.message, 'error') }
    await load()
    setBusy(false)
  }
  const add = () => name.trim() && run(async () => { await crm.createLossReason({ nameRu: name.trim(), returnAfterDays: 30 }); setName('') })
  const patch = (r, body) => run(() => crm.updateLossReason(r.id, body))

  return (
    <div className={`space-y-3 ${busy ? 'opacity-60 pointer-events-none' : ''}`}>
      <p className="text-sm text-slate-600">{t('crm.reasons.intro')}</p>
      {list.map(r => (
        <div key={r.id} className="flex flex-wrap items-center gap-2 bg-white/60 rounded-xl p-2 border border-slate-100">
          <input key={`ru${r.nameRu}`} defaultValue={r.nameRu} aria-label={t('crm.reasons.ru')} className={inputCls + ' flex-1 min-w-[150px]'}
            onBlur={e => { const v = e.target.value.trim(); if (v && v !== r.nameRu) patch(r, { nameRu: v }) }} />
          <input key={`uz${r.nameUz}`} defaultValue={r.nameUz} aria-label={t('crm.reasons.uz')} placeholder="O‘zbekcha" className={inputCls + ' flex-1 min-w-[150px]'}
            onBlur={e => { const v = e.target.value.trim(); if (v !== r.nameUz) patch(r, { nameUz: v }) }} />
          <label className="flex items-center gap-1.5 text-xs text-slate-500">
            <input type="checkbox" checked={r.returnable} disabled={r.code === 'never'} title={r.code === 'never' ? t('crm.reasons.never') : undefined} onChange={e => patch(r, { returnable: e.target.checked })} /> {t('crm.reasons.return')}
          </label>
          <input key={`d${r.returnAfterDays}`} type="number" min="0" max="3650" disabled={!r.returnable} defaultValue={r.returnAfterDays ?? ''} aria-label={t('crm.reasons.days_label')}
            className={inputCls + ' w-20 disabled:opacity-40'}
            onBlur={e => { const v = e.target.value === '' ? null : Number(e.target.value); if (v !== r.returnAfterDays) patch(r, { returnAfterDays: v }) }} />
          <span className="text-xs text-slate-500">{t('crm.reasons.days')}</span>
          <button onClick={() => window.confirm(t('crm.reasons.delete_confirm', { name: (language === 'uz' && r.nameUz) || r.nameRu })) && run(() => crm.deleteLossReason(r.id))}
            aria-label={t('crm.reasons.delete')} className="p-2 rounded-lg text-red-500 hover:bg-red-50 ml-auto"><Trash2 size={15} /></button>
        </div>
      ))}
      <div className="flex gap-2">
        <input value={name} onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && add()} placeholder={t('crm.reasons.new')} aria-label={t('crm.reasons.new')} className={inputCls + ' flex-1 min-w-0'} />
        <button onClick={add} disabled={!name.trim()} className={primaryCls + ' shrink-0 flex items-center gap-1'}><Plus size={15} /> {t('crm.add')}</button>
      </div>
    </div>
  )
}

const CHECK_TYPES = ['no_student', 'no_sale', 'other_date', 'second_deal', 'not_won']
const day = (d) => (d ? d.split('-').reverse().join('.') : '—')

export function SalesCheck({ onOpenLead }) {
  const [month, setMonth] = useState(() => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 7))
  const [report, setReport] = useState(null)
  const [failed, setFailed] = useState(null)

  const load = useCallback(async () => {
    setReport(null)
    setFailed(null)
    const [y, m] = month.split('-').map(Number)
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
    try { setReport(await crm.salesCheck({ from: `${month}-01`, to: `${month}-${last}` })) } catch (err) { setFailed(err) }
  }, [month])
  useEffect(() => { load() }, [load])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input type="month" aria-label={t('crm.check.month')} value={month} onChange={e => e.target.value && setMonth(e.target.value)} className={inputCls} />
        <p className="text-sm text-slate-500 flex-1 min-w-[200px]">{t('crm.check.intro')}</p>
      </div>
      {failed ? <Failed error={failed} onRetry={load} /> : !report ? <Spinner /> : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[['finance', report.financeSales], ['crm', report.crmSales], ['matched', report.matched], ['no_deal', report.salesWithoutDeal]].map(([k, n]) => (
              <div key={k} className="rounded-xl bg-white/60 border border-slate-100 p-3">
                <p className="text-xs text-slate-500">{t(`crm.check.${k}`)}</p><p className="text-xl font-bold text-slate-900 tabular-nums">{n}</p>
              </div>
            ))}
          </div>
          {report.items.length === 0 ? <p className="text-sm text-slate-500">{t('crm.check.clean')}</p> : CHECK_TYPES.map(type => {
            const items = report.items.filter(i => i.type === type)
            if (!items.length) return null
            return (
              <section key={type} className="space-y-1.5">
                <p className="text-sm font-semibold text-slate-800">{t(`crm.check.${type}`)}: {items.length}</p>
                {items.map((i, n) => (
                  <button key={`${i.leadId}${n}`} onClick={() => onOpenLead(i.leadId)}
                    className="w-full text-left rounded-xl bg-white/60 border border-slate-100 hover:border-slate-300 px-3 py-2 text-sm">
                    <span className="text-slate-800">{i.title || t('crm.no_name')}</span>
                    {i.studentName && i.studentName !== i.title && <span className="text-slate-500"> · {i.studentName}</span>}
                    <span className="block text-xs text-slate-400">{dataName(i.stage)} · {t('crm.check.dates', { deal: day(i.dealDate), sale: day(i.saleDate) })}</span>
                  </button>
                ))}
              </section>
            )
          })}
        </>
      )}
    </div>
  )
}
