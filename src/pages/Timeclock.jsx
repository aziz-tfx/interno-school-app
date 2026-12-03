import { useState, useMemo } from 'react'
import { useSearchParams } from 'react-router-dom'
import { Clock, CalendarRange, Users, Fingerprint } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { useData } from '../contexts/DataContext'
import { sameBranch } from '../utils/branchMatch'
import { TC_MANAGE, TC_VIEW_ALL, TC_BRANCH_SCOPED } from '../utils/timeclock'
import TodayView from '../components/timeclock/TodayView'
import SheetView from '../components/timeclock/SheetView'
import StaffView from '../components/timeclock/StaffView'
import DevicesView from '../components/timeclock/DevicesView'

// ─── «Учёт времени» ──────────────────────────────────────────────────────
// Arrivals from the Hikvision face terminal at the door, lateness against
// each person's schedule, the monthly табель and the pay it adds up to.
// Everyone sees their own time; managers see the school (branch directors
// and branch admins — their branch), owner / admin / HR set it up.

export default function Timeclock() {
  const { user } = useAuth()
  const { branches, getBranchNames } = useData()
  const manage = TC_MANAGE.has(user.role)
  const viewAll = TC_VIEW_ALL.has(user.role)
  const branchScoped = TC_BRANCH_SCOPED.has(user.role) && user.branch && user.branch !== 'all'

  const tabs = [
    ...(viewAll ? [{ id: 'today', label: 'Сегодня', icon: Clock }] : []),
    { id: 'sheet', label: viewAll ? 'Табель' : 'Моё время', icon: CalendarRange },
    ...(viewAll ? [{ id: 'staff', label: 'Сотрудники', icon: Users }] : []),
    ...(manage ? [{ id: 'devices', label: 'Терминалы', icon: Fingerprint }] : []),
  ]
  const [params, setParams] = useSearchParams()
  const tab = tabs.some(t => t.id === params.get('tab')) ? params.get('tab') : tabs[0].id
  const setTab = (id) => setParams(p => { p.set('tab', id); return p }, { replace: true })

  const [branchFilter, setBranchFilter] = useState('all')
  const branchNames = getBranchNames?.() || {}
  // Which people this screen shows: the user's branch for branch roles,
  // the chosen branch for everyone else. People of the central office
  // ('all') show everywhere.
  const inScope = useMemo(() => {
    const target = branchScoped ? user.branch : branchFilter
    if (!target || target === 'all') return () => true
    return (p) => !p.branch || p.branch === 'all' || sameBranch(p.branch, target, branches)
  }, [branchScoped, user.branch, branchFilter, branches])

  const showBranchFilter = viewAll && !branchScoped && (branches?.length || 0) > 1 && tab !== 'devices'

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-3 md:flex-row md:items-end md:justify-between">
        <div>
          <h2 className="text-xl md:text-2xl font-bold text-slate-900">Учёт времени</h2>
          <p className="text-slate-500 mt-1 text-sm">
            {viewAll ? 'Приход и уход по терминалу Face ID, опоздания, табель и начисления' : 'Ваши приходы, уходы и опоздания по терминалу Face ID'}
          </p>
        </div>
        {showBranchFilter && (
          <select value={branchFilter} onChange={e => setBranchFilter(e.target.value)}
            className="px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm self-start md:self-auto">
            <option value="all">Все филиалы</option>
            {branches.map(b => <option key={b.id} value={b.id}>{branchNames[b.id] || b.name}</option>)}
          </select>
        )}
      </div>

      {tabs.length > 1 && (
        <div className="flex gap-1 p-1 bg-slate-100 rounded-xl w-full md:w-fit overflow-x-auto">
          {tabs.map(t => (
            <button key={t.id} onClick={() => setTab(t.id)}
              className={`flex items-center gap-2 px-3 md:px-4 py-2 rounded-lg text-sm font-medium whitespace-nowrap transition-colors ${
                tab === t.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>
              <t.icon size={16} /> {t.label}
            </button>
          ))}
        </div>
      )}

      {tab === 'today' && <TodayView inScope={inScope} manage={manage} />}
      {tab === 'sheet' && <SheetView inScope={inScope} manage={manage} viewAll={viewAll} />}
      {tab === 'staff' && <StaffView inScope={inScope} manage={manage} />}
      {tab === 'devices' && <DevicesView />}
    </div>
  )
}
