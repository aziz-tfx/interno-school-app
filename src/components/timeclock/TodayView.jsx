import { useState, useEffect, useCallback } from 'react'
import { Loader, RefreshCw, UserCheck, AlarmClock, UserX, DoorOpen, Palmtree } from 'lucide-react'
import { api } from '../../backend/api'
import { ROLE_LABELS } from '../../contexts/AuthContext'
import { todayISO } from '../../utils/dates'
import { STATUS, MARK_LABEL, dayStatus, fmtMin, fmtHours } from '../../utils/timeclock'
import { toast } from '../Toaster'
import DayModal from './DayModal'

// Who is here, who is late, who hasn't come — for one day (today by default,
// refreshed every minute).

const ORDER = { absent: 0, late: 1, expected: 2, present: 3, leave: 4, unpaid: 5, off: 6, future: 7 }

export default function TodayView({ inScope, manage }) {
  const [date, setDate] = useState(todayISO)
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState(null) // { person, date }

  const load = useCallback(async (quiet) => {
    if (!quiet) setLoading(true)
    try {
      setData(await api(`/api/timeclock/today?date=${date}`))
    } catch (e) {
      if (!quiet) toast(e.message, 'error')
    }
    setLoading(false)
  }, [date])

  useEffect(() => {
    load()
    if (date !== todayISO()) return
    const t = setInterval(() => load(true), 60_000)
    return () => clearInterval(t)
  }, [load, date])

  const people = (data?.people || []).filter(inScope)
  const isToday = date === todayISO()
  const count = (fn) => people.filter(fn).length
  const cards = [
    ...(isToday ? [{ icon: DoorOpen, tone: 'text-emerald-600 bg-emerald-50', label: 'Сейчас на месте', value: count(p => p.onSite) }] : []),
    { icon: UserCheck, tone: 'text-blue-600 bg-blue-50', label: 'Пришли', value: count(p => p.day.status === 'present') },
    { icon: AlarmClock, tone: 'text-amber-600 bg-amber-50', label: 'Опоздали', value: count(p => p.day.lateMin > 0) },
    { icon: UserX, tone: 'text-red-600 bg-red-50', label: 'Не пришли', value: count(p => p.day.status === 'absent') },
    { icon: Palmtree, tone: 'text-sky-600 bg-sky-50', label: 'Отпуск, больничный', value: count(p => p.day.status === 'leave' || p.day.status === 'unpaid') },
  ]
  const sorted = [...people].sort((a, b) =>
    (ORDER[dayStatus(a.day)] - ORDER[dayStatus(b.day)]) || String(a.name).localeCompare(String(b.name), 'ru'))

  return (
    <div className="space-y-4">
      <div className="flex items-center gap-2">
        <input type="date" value={date} max={todayISO()} onChange={e => e.target.value && setDate(e.target.value)}
          className="px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm" />
        {!isToday && (
          <button onClick={() => setDate(todayISO())} className="px-3 py-2 text-sm text-blue-600 hover:bg-blue-50 rounded-xl">Сегодня</button>
        )}
        <button onClick={() => load()} aria-label="Обновить" className="p-2 text-slate-500 hover:bg-slate-100 rounded-xl ml-auto">
          <RefreshCw size={16} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {cards.map(c => (
          <div key={c.label} className="glass-card rounded-2xl p-3 md:p-4 flex items-center gap-3">
            <div className={`p-2 rounded-xl ${c.tone}`}><c.icon size={18} /></div>
            <div className="min-w-0">
              <p className="text-xl font-bold text-slate-900 leading-none">{c.value}</p>
              <p className="text-xs text-slate-500 mt-1 truncate">{c.label}</p>
            </div>
          </div>
        ))}
      </div>

      {loading && !data ? (
        <div className="flex justify-center py-16"><Loader size={24} className="animate-spin text-slate-400" /></div>
      ) : !people.length ? (
        <div className="glass-card rounded-2xl p-8 text-center text-slate-500 text-sm">
          Пока никто не подключён к учёту времени. Откройте вкладку «Сотрудники», чтобы выдать номера и загрузить фото.
        </div>
      ) : (
        <div className="glass-card rounded-2xl divide-y divide-slate-100 overflow-hidden">
          {sorted.map(p => {
            const st = dayStatus(p.day)
            const meta = STATUS[st] || STATUS.off
            const label = p.day.mark ? MARK_LABEL[p.day.mark] : meta.label
            return (
              <button key={p.employeeId} onClick={() => manage && setOpen({ person: p, date })}
                className={`w-full text-left flex items-center gap-3 px-4 py-3 ${manage ? 'hover:bg-slate-50' : 'cursor-default'}`}>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-slate-800 truncate flex items-center gap-2">
                    {p.name}
                    {p.onSite && <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" title="Сейчас на месте" />}
                  </p>
                  <p className="text-xs text-slate-400 truncate">
                    {ROLE_LABELS[p.role] || p.role}
                    {p.day.start && ` · график ${p.day.start}–${p.day.end}`}
                  </p>
                </div>
                <div className="text-right text-sm tabular-nums shrink-0">
                  <p className="text-slate-800">
                    {p.day.in || '—'} <span className="text-slate-300">→</span> {p.day.out || (p.day.noExit ? '?' : '—')}
                  </p>
                  <p className="text-xs text-slate-400">
                    {[
                      p.day.lateMin > 0 && <span key="late" className="text-amber-600 font-medium">опоздание {fmtMin(p.day.lateMin)}</span>,
                      p.day.workedMin > 0 && `${fmtHours(p.day.workedMin)} ч`,
                      p.day.noExit && 'нет отметки ухода',
                    ].filter(Boolean).flatMap((x, i) => (i ? [' · ', x] : [x]))}
                  </p>
                </div>
                {label && <span className={`hidden sm:inline-block shrink-0 text-xs font-medium px-2 py-1 rounded-lg ${meta.cls}`}>{label}</span>}
              </button>
            )
          })}
        </div>
      )}

      {open && (
        <DayModal person={open.person} date={open.date} mark={open.person.day.mark}
          onClose={() => setOpen(null)} onChanged={() => load(true)} />
      )}
    </div>
  )
}
