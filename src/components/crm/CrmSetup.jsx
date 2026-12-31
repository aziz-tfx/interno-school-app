// CRM set-up tabs (opened from PipelineSettings): existing stages → the three
// standard funnels, the switches, loss reasons and the sales check.

import { useState, useEffect, useCallback } from 'react'
import { Loader, Plus, Trash2, CheckCircle2, RotateCw } from 'lucide-react'
import { crm } from '../../backend/crm'
import { toast } from '../Toaster'
import { useLanguage } from '../../contexts/LanguageContext'

const inputCls = 'px-3 py-2 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
const primaryCls = 'px-4 py-2 rounded-xl text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40'
const Spinner = () => <div className="flex justify-center py-10"><Loader size={22} className="animate-spin text-slate-400" /></div>
const Failed = ({ onRetry }) => (
  <div className="text-center py-8 space-y-3">
    <p className="text-sm text-slate-500">Не удалось загрузить.</p>
    <button onClick={onRetry} className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-sm border border-slate-200 bg-white/70 hover:bg-white"><RotateCw size={14} /> Повторить</button>
  </div>
)

/** Data loaded once on opening: [data, error, reload, setData]. */
function useLoaded(fetcher) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(false)
  const load = useCallback(() => {
    setError(false)
    return fetcher().then(setData).catch(err => { toast(err.message, 'error'); setError(true) })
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

  if (error) return <Failed onRetry={load} />
  if (!state || !chosen.sales) return <Spinner />

  const choose = (code, id) => {
    setChosen(c => ({ ...c, [code]: id }))
    setStages(s => ({ ...s, [code]: { ...(state.suggestions[code][id] || {}) } }))
  }
  const usedTwice = state.pipelines.find(p => Object.values(chosen).filter(id => id === p.id).length > 1)
  const untouched = state.pipelines.filter(p => !Object.values(chosen).includes(p.id))

  const apply = async () => {
    if (!window.confirm('Применить новые этапы? Сделки перейдут на выбранные этапы. Объединённые этапы обратно не разделить.')) return
    setBusy(true)
    try {
      const { state: next, ...done } = await crm.applyMapping(Object.fromEntries(state.funnels.map(f => [f.code, {
        pipelineId: chosen[f.code] === EMPTY ? null : chosen[f.code], stages: stages[f.code],
      }])))
      setState(next)
      toast(`Этапы применены. Создано: ${done.created}, перенесено сделок: ${done.movedLeads}`, 'success')
      onApplied()
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }

  return (
    <div className="space-y-5">
      <p className="text-sm text-slate-600">
        Слева — ваши этапы сейчас, справа — чему они соответствуют в новых воронках. Несколько старых этапов можно свести в один.
        Воронки и этапы получат новые названия, их можно изменить во вкладке «Этапы».
        До нажатия «Применить» ничего не меняется.
      </p>
      {state.applied && (
        <p className="flex items-center gap-2 text-sm text-emerald-700 bg-emerald-50 rounded-xl px-3 py-2"><CheckCircle2 size={16} className="shrink-0" /> Этапы уже применены. Здесь их можно поправить.</p>
      )}
      {state.funnels.map(f => {
        const pipeline = state.pipelines.find(p => p.id === chosen[f.code])
        const missing = pipeline ? f.stages.filter(t => !Object.values(stages[f.code]).includes(t.code)) : []
        return (
          <section key={f.code} className="rounded-2xl bg-white/60 border border-slate-100 p-4 space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-semibold text-slate-800 flex-1 min-w-[160px]">{f.name}</p>
              <select aria-label={`Воронка для «${f.name}»`} value={chosen[f.code]} disabled={state.pipelines.some(p => p.code === f.code)}
                onChange={e => choose(f.code, e.target.value)} className={inputCls + ' max-w-full'}>
                <option value={EMPTY}>Создать новую</option>
                {state.pipelines.filter(p => !p.code || p.code === f.code).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            {pipeline ? (
              <>
                <div className="space-y-1.5">
                  {pipeline.stages.map(s => (
                    <div key={s.id} className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] items-center gap-2">
                      <p className="text-sm text-slate-700 min-w-0 [overflow-wrap:anywhere]">
                        {s.name} <span className="text-xs text-slate-400 whitespace-nowrap">сделок: {s.leads}</span>
                      </p>
                      <select aria-label={`Этап «${s.name}»`} value={stages[f.code][s.id] || 'keep'}
                        onChange={e => setStages(all => ({ ...all, [f.code]: { ...all[f.code], [s.id]: e.target.value } }))}
                        className={inputCls + ' w-full min-w-0 py-1.5'}>
                        {s.kind === 'open' && <option value="keep">Оставить как есть</option>}
                        {f.stages.filter(t => t.kind === s.kind).map(t => <option key={t.code} value={t.code}>{t.name}</option>)}
                      </select>
                    </div>
                  ))}
                </div>
                {missing.length > 0 && <p className="text-xs text-slate-500">Будут добавлены: {missing.map(t => t.name).join(', ')}.</p>}
              </>
            ) : (
              <p className="text-xs text-slate-500">Этапы: {f.stages.map(t => t.name).join(' → ')}.</p>
            )}
          </section>
        )
      })}
      {untouched.length > 0 && <p className="text-xs text-slate-500">Останутся без изменений: {untouched.map(p => `«${p.name}»`).join(', ')}.</p>}
      {usedTwice && <p className="text-sm text-red-600">Воронка «{usedTwice.name}» выбрана дважды.</p>}
      <div className="flex justify-end">
        <button onClick={apply} disabled={busy || !!usedTwice} className={primaryCls}>{busy ? 'Применяю…' : 'Применить'}</button>
      </div>
    </div>
  )
}

const RULES = [
  ['autoStages', '«Бронь» и «Успешно» ставит система',
    'По оплате и договору, по тому же правилу, что «Финансы». Вручную на эти этапы сделку не перенести. Продажи до включения не пересчитываются.'],
  ['access', 'Права по филиалам и менеджерам',
    'Менеджер видит свои и свободные сделки, руководитель — свой филиал. Администратор ресепшн не видит суммы, SMM — ещё и телефоны.'],
  ['dedupe', 'Одна открытая сделка на клиента',
    'Повторная заявка с тем же телефоном добавляется в открытую сделку.'],
]

export function CrmRules({ settings, onSettings, onGoToMapping }) {
  const [busy, setBusy] = useState(null)
  if (!settings) return <Spinner />
  const toggle = async (key) => {
    setBusy(key)
    try {
      onSettings(await crm.updateSettings({ [key]: !settings[key] }))
    } catch (err) {
      toast(err.message, 'error')
      if (key === 'autoStages' && err.status === 400) onGoToMapping()
    }
    setBusy(null)
  }
  return (
    <div className="space-y-2">
      {RULES.map(([key, title, text]) => (
        <label key={key} className="flex items-start gap-3 rounded-2xl bg-white/60 border border-slate-100 p-4 cursor-pointer">
          <input type="checkbox" className="mt-1 w-4 h-4 shrink-0" checked={!!settings[key]} disabled={busy !== null} onChange={() => toggle(key)} />
          <span className="min-w-0">
            <span className="block text-sm font-semibold text-slate-800">{title}</span>
            <span className="block text-sm text-slate-500 mt-0.5">{text}</span>
            {key === 'autoStages' && settings.autoStages && settings.autoStagesSince && (
              <span className="block text-xs text-slate-400 mt-1">Включено {new Date(settings.autoStagesSince).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })}</span>
            )}
          </span>
        </label>
      ))}
      <p className="text-xs text-slate-400">Изменения действуют сразу для всех сотрудников и попадают в журнал действий.</p>
    </div>
  )
}

export function LossReasons() {
  const { language } = useLanguage()
  const [list, error, load] = useLoaded(crm.lossReasons)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  if (error) return <Failed onRetry={load} />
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
      <p className="text-sm text-slate-600">«Вернуть через» — через сколько дней сделка сможет попасть в «Возврат лидов». Сам возврат появится на следующем этапе работ.</p>
      {list.map(r => (
        <div key={r.id} className="flex flex-wrap items-center gap-2 bg-white/60 rounded-xl p-2 border border-slate-100">
          <input key={`ru${r.nameRu}`} defaultValue={r.nameRu} aria-label="Причина по-русски" className={inputCls + ' flex-1 min-w-[150px]'}
            onBlur={e => { const v = e.target.value.trim(); if (v && v !== r.nameRu) patch(r, { nameRu: v }) }} />
          <input key={`uz${r.nameUz}`} defaultValue={r.nameUz} aria-label="Причина по-узбекски" placeholder="O‘zbekcha" className={inputCls + ' flex-1 min-w-[150px]'}
            onBlur={e => { const v = e.target.value.trim(); if (v !== r.nameUz) patch(r, { nameUz: v }) }} />
          <label className="flex items-center gap-1.5 text-xs text-slate-500">
            <input type="checkbox" checked={r.returnable} onChange={e => patch(r, { returnable: e.target.checked })} /> Вернуть через
          </label>
          <input key={`d${r.returnAfterDays}`} type="number" min="0" max="3650" disabled={!r.returnable} defaultValue={r.returnAfterDays ?? ''} aria-label="Дней до возврата"
            className={inputCls + ' w-20 disabled:opacity-40'}
            onBlur={e => { const v = e.target.value === '' ? null : Number(e.target.value); if (v !== r.returnAfterDays) patch(r, { returnAfterDays: v }) }} />
          <span className="text-xs text-slate-500">дн.</span>
          <button onClick={() => window.confirm(`Убрать причину «${(language === 'uz' && r.nameUz) || r.nameRu}»? В закрытых сделках она останется.`) && run(() => crm.deleteLossReason(r.id))}
            aria-label="Убрать причину" className="p-2 rounded-lg text-red-500 hover:bg-red-50 ml-auto"><Trash2 size={15} /></button>
        </div>
      ))}
      <div className="flex gap-2">
        <input value={name} onChange={e => setName(e.target.value)} onKeyDown={e => e.key === 'Enter' && add()} placeholder="Новая причина" className={inputCls + ' flex-1 min-w-0'} />
        <button onClick={add} disabled={!name.trim()} className={primaryCls + ' shrink-0 flex items-center gap-1'}><Plus size={15} /> Добавить</button>
      </div>
    </div>
  )
}

const CHECK_TYPES = {
  no_student: 'Сделка «Успешно», но не привязана к ученику',
  no_sale: 'Сделка «Успешно», но в «Финансах» продажи нет',
  other_date: 'Дата закрытия и дата продажи не совпадают',
  second_deal: 'Вторая успешная сделка того же ученика',
  not_won: 'Продажа есть, а сделка не «Успешно»',
}
const day = (d) => (d ? d.split('-').reverse().join('.') : '—')

export function SalesCheck({ onOpenLead }) {
  const [month, setMonth] = useState(() => new Date(Date.now() + 5 * 3600_000).toISOString().slice(0, 7))
  const [report, setReport] = useState(null)
  const [failed, setFailed] = useState(false)

  const load = useCallback(async () => {
    setReport(null)
    setFailed(false)
    const [y, m] = month.split('-').map(Number)
    const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
    try { setReport(await crm.salesCheck({ from: `${month}-01`, to: `${month}-${last}` })) } catch (err) { toast(err.message, 'error'); setFailed(true) }
  }, [month])
  useEffect(() => { load() }, [load])

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input type="month" aria-label="Месяц" value={month} onChange={e => e.target.value && setMonth(e.target.value)} className={inputCls} />
        <p className="text-sm text-slate-500 flex-1 min-w-[200px]">Продажи CRM против «Финансов». Отчёт ничего не меняет.</p>
      </div>
      {failed ? <Failed onRetry={load} /> : !report ? <Spinner /> : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
            {[['В «Финансах»', report.financeSales], ['В CRM', report.crmSales], ['Совпало', report.matched], ['Продаж без сделки', report.salesWithoutDeal]].map(([label, n]) => (
              <div key={label} className="rounded-xl bg-white/60 border border-slate-100 p-3">
                <p className="text-xs text-slate-500">{label}</p><p className="text-xl font-bold text-slate-900 tabular-nums">{n}</p>
              </div>
            ))}
          </div>
          {report.items.length === 0 ? <p className="text-sm text-slate-500">Расхождений по сделкам нет.</p> : Object.entries(CHECK_TYPES).map(([type, label]) => {
            const items = report.items.filter(i => i.type === type)
            if (!items.length) return null
            return (
              <section key={type} className="space-y-1.5">
                <p className="text-sm font-semibold text-slate-800">{label}: {items.length}</p>
                {items.map((i, n) => (
                  <button key={`${i.leadId}${n}`} onClick={() => onOpenLead(i.leadId)}
                    className="w-full text-left rounded-xl bg-white/60 border border-slate-100 hover:border-slate-300 px-3 py-2 text-sm">
                    <span className="text-slate-800">{i.title || 'Без названия'}</span>
                    {i.studentName && i.studentName !== i.title && <span className="text-slate-500"> · {i.studentName}</span>}
                    <span className="block text-xs text-slate-400">{i.stage} · закрыта {day(i.dealDate)} · продажа {day(i.saleDate)}</span>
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
