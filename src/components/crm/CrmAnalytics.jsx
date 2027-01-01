// Sales reports: what needs attention now, then for a period — new leads
// and sales by day, the funnel, sources, why clients say no, and what each
// manager did (calls, notes, tasks, moves, sales).

import { useState, useMemo } from 'react'
import { Inbox, Trophy, Percent, Wallet, Timer, AlertCircle, Briefcase, CalendarClock, PhoneMissed, Sparkles } from 'lucide-react'
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, Legend, CartesianGrid } from 'recharts'
import { crm, formatSum, sourceMeta, dataName, mainFunnels } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { useLive } from './useLive'
import { useCrm, Spinner, Failed, Stale } from './common'

const ymd = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10)

function presetRange(id) {
  const now = new Date()
  if (id === 'month') return [ymd(new Date(now.getFullYear(), now.getMonth(), 1)), ymd(now)]
  if (id === 'prev') return [ymd(new Date(now.getFullYear(), now.getMonth() - 1, 1)), ymd(new Date(now.getFullYear(), now.getMonth(), 0))]
  const days = id === '7' ? 6 : 29
  return [ymd(new Date(now.getTime() - days * 86400000)), ymd(now)]
}

const PRESETS = ['month', 'prev', '7', '30']

const minutes = (m) => {
  if (m === null || m === undefined) return '—'
  if (m < 60) return t('crm.time.min', { n: Math.round(m) })
  if (m < 1440) return t('crm.time.h', { n: (m / 60).toFixed(1) })
  return t('crm.time.d', { n: (m / 1440).toFixed(1) })
}

export default function CrmAnalytics({ pipeline, onSelect }) {
  const { pipelines, people, reasonName } = useCrm()
  const mains = mainFunnels(pipelines)
  const shown = pipelines.filter(p => mains.includes(p) || p.id === pipeline.id)
  const [preset, setPreset] = useState('month')
  const [range, setRange] = useState(() => presetRange('month'))
  const params = { pipelineId: pipeline.id, from: range[0], to: range[1] }
  const { data, error, loading, reload } = useLive(
    () => Promise.all([crm.funnel(params), crm.insights(params)]), JSON.stringify(params), ['crm_leads'], { delay: 5000 })
  const [report, insights] = data || []

  const choose = (id) => { setPreset(id); setRange(presetRange(id)) }
  const maxReached = useMemo(() => Math.max(1, ...(report?.stages || []).map(s => s.reached)), [report])

  const maxReason = Math.max(1, ...(insights?.lossReasons || []).map(r => r.count))

  return (
    <div className="space-y-4">
      {insights && (
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <Stat icon={Briefcase} label={t('crm.an.open')} hint={insights.now.openAmount > 0 ? formatSum(insights.now.openAmount) : t('crm.an.now')} value={insights.now.openLeads} tone="indigo" />
          <Stat icon={Sparkles} label={t('crm.an.new_today')} value={insights.now.newToday} />
          <Stat icon={PhoneMissed} label={t('crm.an.unanswered')} hint={t('crm.an.unanswered_hint')} value={insights.now.unanswered} tone={insights.now.unanswered ? 'red' : 'slate'} />
          <Stat icon={CalendarClock} label={t('crm.an.overdue_tasks')} value={insights.now.overdueTasks} tone={insights.now.overdueTasks ? 'red' : 'slate'} />
        </div>
      )}

      <div className="flex flex-wrap gap-2 items-center">
        {shown.length > 1 && (
          <select value={pipeline.id} aria-label={t('crm.funnel')} onChange={e => onSelect(shown.find(p => p.id === e.target.value))}
            className="h-9 bg-white/70 border border-slate-200 text-sm rounded-xl px-2.5 focus:outline-none focus:ring-2 focus:ring-blue-500">
            {shown.map(p => <option key={p.id} value={p.id}>{dataName(p.name)}</option>)}
          </select>
        )}
        <div className="flex gap-1 bg-white/50 rounded-xl p-1 flex-wrap">
          {PRESETS.map(id => (
            <button key={id} onClick={() => choose(id)}
              className={`px-3 py-1.5 text-sm rounded-lg transition-colors ${preset === id ? 'bg-white shadow-sm text-slate-900' : 'text-slate-500 hover:text-slate-700'}`}>
              {t(`crm.an.preset_${id}`)}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2 text-sm w-full sm:w-auto">
          <input type="date" value={range[0]} aria-label={t('crm.filter.from')} onChange={e => { setPreset(''); setRange([e.target.value, range[1]]) }}
            className="flex-1 min-w-0 sm:flex-none bg-white/50 rounded-xl px-3 py-1.5 border border-slate-200" />
          <span className="text-slate-500">—</span>
          <input type="date" value={range[1]} aria-label={t('crm.filter.to')} onChange={e => { setPreset(''); setRange([range[0], e.target.value]) }}
            className="flex-1 min-w-0 sm:flex-none bg-white/50 rounded-xl px-3 py-1.5 border border-slate-200" />
        </div>
      </div>

      {!report ? (
        error ? <Failed error={error} onRetry={reload} /> : <Spinner />
      ) : (
        <div className={`space-y-4 ${loading ? 'opacity-60' : ''}`}>
          <Stale error={error} onRetry={reload} />
          <div className="grid grid-cols-2 md:grid-cols-3 xl:grid-cols-6 gap-3">
            <Stat icon={Inbox} label={t('crm.an.created_n')} value={report.totals.created} />
            <Stat icon={Trophy} label={t('crm.an.won')} value={report.totals.won} tone="emerald" />
            <Stat icon={Percent} label={t('crm.an.conversion')} value={`${report.totals.conversion}%`} tone="indigo" />
            {report.totals.wonAmount !== null && <Stat icon={Wallet} label={t('crm.an.won_sum')} value={formatSum(report.totals.wonAmount)} tone="emerald" />}
            <Stat icon={Timer} label={t('crm.an.response')} hint={t('crm.an.inbound')} value={minutes(report.totals.medianResponseMin)} />
            <Stat icon={AlertCircle} label={t('crm.an.no_answer')} hint={t('crm.an.inbound_open')} value={report.totals.noResponse} tone={report.totals.noResponse ? 'red' : 'slate'} />
          </div>

          {insights?.daily?.length > 1 && (
            <div className="glass-card rounded-2xl p-4 md:p-5">
              <p className="text-sm font-semibold text-slate-800 mb-3">{t('crm.an.daily')}</p>
              <div className="h-56">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={insights.daily.map(d => ({ ...d, label: d.date.slice(8, 10) + '.' + d.date.slice(5, 7) }))}>
                    <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" vertical={false} />
                    <XAxis dataKey="label" tick={{ fontSize: 11 }} interval="preserveStartEnd" />
                    <YAxis allowDecimals={false} tick={{ fontSize: 11 }} width={30} />
                    <Tooltip />
                    <Legend />
                    <Bar dataKey="created" name={t('crm.an.bar_new')} fill="#6366f1" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="won" name={t('crm.an.wins')} fill="#10b981" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="lost" name={t('crm.an.bar_lost')} fill="#f87171" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </div>
          )}

          <div className="glass-card rounded-2xl p-4 md:p-5">
            <p className="text-sm font-semibold text-slate-800 mb-1">{t('crm.funnel')}</p>
            <p className="text-xs text-slate-500 mb-4">{t('crm.an.funnel_hint')}</p>
            <div className="space-y-2.5">
              {report.stages.map(s => (
                // phones: name and numbers on one line, the bar full-width under them
                <div key={s.id} className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(110px,180px)_1fr_auto] items-center gap-x-3 gap-y-1 sm:gap-3">
                  <span className="text-sm text-slate-600 truncate">{dataName(s.name)}</span>
                  <div className="h-7 bg-slate-100 rounded-lg overflow-hidden col-span-2 sm:col-span-1 order-last sm:order-none">
                    <div className="h-full rounded-lg transition-all"
                      style={{ width: `${(s.reached / maxReached) * 100}%`, background: s.color || '#6366f1', minWidth: s.reached ? 6 : 0 }} />
                  </div>
                  <span className="text-sm text-slate-700 tabular-nums sm:w-24 text-right whitespace-nowrap">
                    {s.reached} <span className="text-slate-500">· {s.conversion}%</span>
                  </span>
                </div>
              ))}
            </div>
          </div>

          <div className="glass-card rounded-2xl p-4 md:p-5 overflow-x-auto">
            <p className="text-sm font-semibold text-slate-800 mb-3">{t('crm.an.by_person')}</p>
            {report.byResponsible.length === 0 ? (
              <p className="text-sm text-slate-500">{t('crm.an.none')}</p>
            ) : (
              <table className="table-cards table-cards-3 table-cards-flush w-full text-sm min-w-[520px]">
                <thead>
                  <tr className="text-xs text-slate-500 text-left">
                    <th className="font-medium pb-2">{t('crm.field.manager')}</th>
                    <th className="font-medium pb-2 text-right">{t('crm.an.created')}</th>
                    <th className="font-medium pb-2 text-right">{t('crm.an.won')}</th>
                    <th className="font-medium pb-2 text-right">{t('crm.an.conversion')}</th>
                    <th className="font-medium pb-2 text-right">{t('crm.col.amount')}</th>
                    <th className="font-medium pb-2 text-right">{t('crm.an.response')}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {report.byResponsible.map(r => (
                    <tr key={r.responsibleId || 'none'}>
                      <td data-card="title" className="py-2 text-slate-800">{r.name || people[r.responsibleId]?.name || t('crm.nobody')}</td>
                      <td className="py-2 text-right tabular-nums">{r.created}</td>
                      <td className="py-2 text-right tabular-nums">{r.won}</td>
                      <td className="py-2 text-right tabular-nums">{r.created ? Math.round((r.won / r.created) * 1000) / 10 : 0}%</td>
                      <td className="py-2 text-right tabular-nums">{r.wonAmount === null ? '—' : formatSum(r.wonAmount)}</td>
                      <td className="py-2 text-right tabular-nums">{minutes(r.medianResponseMin)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          {insights && (
            <div className="grid gap-4 xl:grid-cols-2">
              <div className="glass-card rounded-2xl p-4 md:p-5 overflow-x-auto">
                <p className="text-sm font-semibold text-slate-800 mb-3">{t('crm.an.sources')}</p>
                {insights.sources.length === 0 ? <p className="text-sm text-slate-500">{t('crm.an.none')}</p> : (
                  <table className="table-cards table-cards-3 table-cards-flush w-full text-sm min-w-[420px]">
                    <thead>
                      <tr className="text-xs text-slate-500 text-left">
                        <th className="font-medium pb-2">{t('crm.field.source')}</th>
                        <th className="font-medium pb-2 text-right">{t('crm.an.created')}</th>
                        <th className="font-medium pb-2 text-right">{t('crm.an.won')}</th>
                        <th className="font-medium pb-2 text-right">{t('crm.an.conversion')}</th>
                        <th className="font-medium pb-2 text-right">{t('crm.col.amount')}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {insights.sources.map(r => {
                        const src = sourceMeta(r.source)
                        return (
                          <tr key={r.source || 'none'}>
                            <td data-card="title" className="py-2"><span className={`text-xs font-medium rounded-full px-2 py-0.5 ${src.color}`}>{r.source ? src.label : '—'}</span></td>
                            <td className="py-2 text-right tabular-nums">{r.created}</td>
                            <td className="py-2 text-right tabular-nums">{r.won}</td>
                            <td className="py-2 text-right tabular-nums">{r.conversion}%</td>
                            <td className="py-2 text-right tabular-nums">{r.wonAmount === null ? '—' : formatSum(r.wonAmount)}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              <div className="glass-card rounded-2xl p-4 md:p-5">
                <p className="text-sm font-semibold text-slate-800 mb-3">{t('crm.set.reasons')}</p>
                {insights.lossReasons.length === 0 ? <p className="text-sm text-slate-500">{t('crm.an.no_losses')}</p> : (
                  <div className="space-y-2">
                    {insights.lossReasons.map(r => (
                      <div key={r.reason} className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(110px,200px)_1fr_auto] items-center gap-x-3 gap-y-1 sm:gap-3">
                        <span className="text-sm text-slate-600 truncate" title={reasonName(r.reason)}>{reasonName(r.reason)}</span>
                        <div className="h-5 bg-slate-100 rounded-md overflow-hidden col-span-2 sm:col-span-1 order-last sm:order-none">
                          <div className="h-full rounded-md bg-red-400" style={{ width: `${(r.count / maxReason) * 100}%` }} />
                        </div>
                        <span className="text-sm text-slate-700 tabular-nums w-8 text-right">{r.count}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {insights && (
            <div className="glass-card rounded-2xl p-4 md:p-5 overflow-x-auto">
              <p className="text-sm font-semibold text-slate-800 mb-1">{t('crm.an.activity')}</p>
              <p className="text-xs text-slate-500 mb-3">{t('crm.an.activity_hint')}</p>
              {insights.activity.length === 0 ? <p className="text-sm text-slate-500">{t('crm.an.no_activity')}</p> : (
                <table className="table-cards table-cards-3 table-cards-flush w-full text-sm min-w-[720px]">
                  <thead>
                    <tr className="text-xs text-slate-500 text-left">
                      <th className="font-medium pb-2">{t('crm.field.manager')}</th>
                      <th className="font-medium pb-2 text-right">{t('crm.an.calls_out')}</th>
                      <th className="font-medium pb-2 text-right">{t('crm.an.calls_in')}</th>
                      <th className="font-medium pb-2 text-right">{t('crm.an.talk')}</th>
                      <th className="font-medium pb-2 text-right">{t('crm.kind.note')}</th>
                      <th className="font-medium pb-2 text-right">{t('crm.an.tasks')}</th>
                      <th className="font-medium pb-2 text-right">{t('crm.an.moves')}</th>
                      <th className="font-medium pb-2 text-right">{t('crm.an.wins')}</th>
                      <th className="font-medium pb-2 text-right">{t('crm.an.overdue')}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {insights.activity.map(r => (
                      <tr key={r.employeeId}>
                        <td data-card="title" className="py-2 text-slate-800">{r.name || people[r.employeeId]?.name || '—'}</td>
                        <td className="py-2 text-right tabular-nums">{r.callsOut}</td>
                        <td className="py-2 text-right tabular-nums">{r.callsIn}</td>
                        <td className="py-2 text-right tabular-nums">{minutes(r.talkSec / 60)}</td>
                        <td className="py-2 text-right tabular-nums">{r.notes}</td>
                        <td className="py-2 text-right tabular-nums">{r.tasksDone}</td>
                        <td className="py-2 text-right tabular-nums">{r.stageMoves}</td>
                        <td className="py-2 text-right tabular-nums font-medium text-emerald-700">{r.wins}</td>
                        <td className={`py-2 text-right tabular-nums ${r.overdueTasks ? 'text-red-600 font-medium' : ''}`}>{r.overdueTasks}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const TONES = {
  slate: 'bg-slate-100 text-slate-600',
  emerald: 'bg-emerald-100 text-emerald-600',
  indigo: 'bg-indigo-100 text-indigo-600',
  red: 'bg-red-100 text-red-600',
}

function Stat({ icon: Icon, label, hint, value, tone = 'slate' }) {
  return (
    <div className="glass-card rounded-2xl p-4">
      <div className={`w-8 h-8 rounded-lg flex items-center justify-center mb-2 ${TONES[tone]}`}><Icon size={16} /></div>
      <p className="text-lg font-bold text-slate-900 leading-tight">{value}</p>
      <p className="text-xs text-slate-500 mt-0.5">{label}</p>
      {hint && <p className="text-[11px] text-slate-500">{hint}</p>}
    </div>
  )
}
