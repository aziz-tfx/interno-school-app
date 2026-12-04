import { useState, useEffect, useCallback } from 'react'
import { Loader, Search, Camera, CheckCircle2, AlertCircle, Plus, Settings2 } from 'lucide-react'
import { api } from '../../backend/api'
import { ROLE_LABELS } from '../../contexts/AuthContext'
import { scheduleSummary, paySummary } from '../../utils/timeclock'
import { toast } from '../Toaster'
import StaffModal from './StaffModal'

// Who takes part in time tracking: their number on the terminal, photo,
// whether the terminals have them, schedule and pay.

export default function StaffView({ inScope, manage }) {
  const [staff, setStaff] = useState(null)
  const [devices, setDevices] = useState([])
  const [unlinked, setUnlinked] = useState([])
  const [search, setSearch] = useState('')
  const [editing, setEditing] = useState(null)
  const [showUntracked, setShowUntracked] = useState(false)

  const load = useCallback(async () => {
    try {
      const [s, d, u] = await Promise.all([
        api('/api/timeclock/staff'),
        manage ? api('/api/timeclock/devices') : Promise.resolve({ devices: [] }),
        manage ? api('/api/timeclock/unlinked') : Promise.resolve({ numbers: [] }),
      ])
      setStaff(s.staff); setDevices(d.devices); setUnlinked(u.numbers)
    } catch (e) { toast(e.message, 'error'); setStaff([]) }
  }, [manage])
  useEffect(() => { load() }, [load])

  if (!staff) return <div className="flex justify-center py-16"><Loader size={24} className="animate-spin text-slate-400" /></div>

  const q = search.trim().toLowerCase()
  const visible = staff.filter(inScope).filter(s => s.status !== 'fired' || s.timeclock?.tracked)
    .filter(s => !q || String(s.name).toLowerCase().includes(q))
  const tracked = visible.filter(s => s.timeclock?.tracked)
  const untracked = visible.filter(s => !s.timeclock?.tracked)
  const reachable = devices.filter(d => d.address)

  const Row = ({ s }) => {
    const tc = s.timeclock
    const enrolled = tc ? Object.entries(tc.enrolled || {}).filter(([id]) => devices.some(d => d.id === id)) : []
    const errors = enrolled.filter(([, e]) => e.error)
    return (
      <div className="flex items-center gap-3 px-4 py-3">
        <div className="w-10 h-10 shrink-0 rounded-xl bg-slate-100 flex items-center justify-center text-sm font-bold text-slate-500 tabular-nums" title="Номер на терминале">
          {tc?.employeeNo ?? '—'}
        </div>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold text-slate-800 truncate">{s.name}</p>
          <p className="text-xs text-slate-400 truncate">
            {ROLE_LABELS[s.role] || s.role}
            {tc?.tracked && ` · ${scheduleSummary(tc.schedule) || 'график не задан'}`}
            {tc?.pay && paySummary(tc.pay) && ` · ${paySummary(tc.pay)}`}
          </p>
          {tc?.tracked && manage && (
            <p className="text-xs mt-0.5 flex flex-wrap gap-x-3">
              <span className={tc.hasPhoto ? 'text-emerald-600' : 'text-amber-600'}>
                <Camera size={12} className="inline -mt-0.5 mr-0.5" />{tc.hasPhoto ? 'фото есть' : 'нет фото'}
              </span>
              {reachable.length > 0 && (errors.length ? (
                <span className="text-red-600"><AlertCircle size={12} className="inline -mt-0.5 mr-0.5" />{errors[0][1].error}</span>
              ) : enrolled.length ? (
                <span className="text-emerald-600"><CheckCircle2 size={12} className="inline -mt-0.5 mr-0.5" />на терминале{enrolled.every(([, e]) => e.face) ? ' с лицом' : ''}</span>
              ) : <span className="text-slate-400">ещё не отправлен на терминал</span>)}
            </p>
          )}
        </div>
        {manage && (
          <button onClick={() => setEditing(s)}
            className={`shrink-0 px-3 py-2 rounded-xl text-sm font-medium flex items-center gap-1.5 ${tc?.tracked ? 'text-slate-600 hover:bg-slate-100' : 'bg-blue-600 text-white hover:bg-blue-700'}`}>
            {tc?.tracked ? <><Settings2 size={16} /> <span className="hidden sm:inline">Настроить</span></> : <><Plus size={16} /> Подключить</>}
          </button>
        )}
      </div>
    )
  }

  return (
    <div className="space-y-4">
      {unlinked.length > 0 && (
        <div className="rounded-2xl bg-amber-50 border border-amber-100 p-4 text-sm text-amber-900">
          <p className="font-semibold mb-1">Терминал присылает проходы людей, которые не привязаны к сотрудникам</p>
          <p className="text-xs text-amber-800 mb-2">Откройте сотрудника («Подключить» или «Настроить») и впишите его номер с терминала — проходы перейдут к нему, включая уже полученные.</p>
          <div className="flex flex-wrap gap-2">
            {unlinked.map(n => (
              <span key={n.employeeNo} className="px-2 py-1 rounded-lg bg-white/70 text-xs">
                <b className="tabular-nums">№{n.employeeNo}</b>{n.name ? ` ${n.name}` : ''} · {n.passes} прох.
              </span>
            ))}
          </div>
        </div>
      )}
      <div className="relative">
        <Search size={16} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
        <input value={search} onChange={e => setSearch(e.target.value)} placeholder="Поиск сотрудника"
          className="w-full pl-9 pr-3 py-2 bg-white border border-slate-200 rounded-xl text-sm" />
      </div>

      <div>
        <p className="text-sm font-semibold text-slate-700 mb-2">Учитываются <span className="text-slate-400 font-bold">{tracked.length}</span></p>
        {tracked.length ? (
          <div className="glass-card rounded-2xl divide-y divide-slate-100">{tracked.map(s => <Row key={s.employeeId} s={s} />)}</div>
        ) : (
          <div className="glass-card rounded-2xl p-6 text-sm text-slate-500 text-center">
            Никто ещё не подключён. Нажмите «Подключить» у сотрудника ниже: он получит номер для терминала, затем загрузите фото и задайте график.
          </div>
        )}
      </div>

      {untracked.length > 0 && (
        <div>
          <button onClick={() => setShowUntracked(v => !v)} className="text-sm font-semibold text-slate-700 mb-2">
            Не подключены <span className="text-slate-400 font-bold">{untracked.length}</span>
            <span className="text-blue-600 font-normal ml-2">{showUntracked || q ? 'скрыть' : 'показать'}</span>
          </button>
          {(showUntracked || q) && (
            <div className="glass-card rounded-2xl divide-y divide-slate-100">{untracked.map(s => <Row key={s.employeeId} s={s} />)}</div>
          )}
        </div>
      )}

      {editing && (
        <StaffModal person={editing} devices={devices} unlinked={unlinked} onClose={() => setEditing(null)} onChanged={load} />
      )}
    </div>
  )
}
