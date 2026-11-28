import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  AlertTriangle, Users, Clock, Sheet, UserRound, CalendarRange, Upload, Rocket, MapPin,
  MoreHorizontal, CalendarX, ExternalLink, ChevronRight,
} from 'lucide-react'
import { useData } from '../contexts/DataContext'
import { useAuth } from '../contexts/AuthContext'
import Modal from './Modal'
import { buildRoomGrid, groupsWithoutTime, upcomingGroups, daysUntilStart, groupSlots, groupStatus } from '../utils/roomGrid'
import { directionKey, dayLabel, toMinutes, WEEKDAY_KEYS, scheduleLine } from '../utils/roomSheet'
import SheetImportModal from './SheetImportModal'
import { currentGroupItems, CURRENT_GROUPS_SOURCE, aslidinDataItems, ASLIDDIN_DATA_SOURCE } from '../utils/currentGroups'

// «Расписание» → «Кабинеты»: rooms across, time down, built from the groups
// in the system (room + days + time of each group). One screen for the
// week half: compact cards, status chips that highlight instead of hiding,
// details in a dialog. Phones get a list by time instead of a wide table.

const CURRENT_PRESET = {
  source: CURRENT_GROUPS_SOURCE,
  title: 'Занести актуальные группы школы',
  intro: '23 активные группы из списка групп школы на 28.11.2026: учитель, дни и время, кабинет («Комната N»), дата окончания. Каждая станет группой в системе и появится в сетке кабинетов.',
}

const ASLIDDIN_PRESET = {
  source: ASLIDDIN_DATA_SOURCE,
  title: 'Занести группы Аслиддина (Дата аналитика)',
  intro: '9 групп Дата аналитики спикера Аслиддина на 28.11.2026: дни, время начала, дата старта и сколько студентов реально ходят. Кабинетов в списке нет — выберите их в проверке. Занятие считается двухчасовым, время можно поправить потом в карточке группы.',
}

// course colours: left bar + tint (full class names, so Tailwind keeps them)
const COURSE = [
  { bar: 'border-l-blue-500', tint: 'bg-blue-50/80 dark:bg-blue-400/10', dot: 'bg-blue-500' },
  { bar: 'border-l-emerald-500', tint: 'bg-emerald-50/80 dark:bg-emerald-400/10', dot: 'bg-emerald-500' },
  { bar: 'border-l-violet-500', tint: 'bg-violet-50/80 dark:bg-violet-400/10', dot: 'bg-violet-500' },
  { bar: 'border-l-amber-500', tint: 'bg-amber-50/80 dark:bg-amber-400/10', dot: 'bg-amber-500' },
  { bar: 'border-l-rose-500', tint: 'bg-rose-50/80 dark:bg-rose-400/10', dot: 'bg-rose-500' },
  { bar: 'border-l-cyan-500', tint: 'bg-cyan-50/80 dark:bg-cyan-400/10', dot: 'bg-cyan-500' },
  { bar: 'border-l-indigo-500', tint: 'bg-indigo-50/80 dark:bg-indigo-400/10', dot: 'bg-indigo-500' },
  { bar: 'border-l-orange-500', tint: 'bg-orange-50/80 dark:bg-orange-400/10', dot: 'bg-orange-500' },
]

const shortDate = (iso) => {
  const m = String(iso || '').match(/^\d{4}-(\d{2})-(\d{2})/)
  return m ? `${m[2]}.${m[1]}` : ''
}
const inDays = (n) => (n == null ? '' : n <= 0 ? 'сегодня' : n === 1 ? 'завтра' : `через ${n} дн.`)
const plural = (n, one, few, many) => {
  const a = Math.abs(n) % 100, b = a % 10
  return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many
}

// status filters: what each chip highlights
const FILTERS = [
  { id: 'all', label: 'Все' },
  { id: 'active', label: 'Идут', dot: 'bg-emerald-500' },
  { id: 'upcoming', label: 'Скоро старт', icon: Rocket, tone: 'text-sky-700 dark:text-sky-300' },
  { id: 'ended', label: 'Закончились', icon: CalendarX, tone: 'text-amber-700 dark:text-amber-300' },
  { id: 'conflict', label: 'Пересечения', icon: AlertTriangle, tone: 'text-red-600 dark:text-red-300' },
]
const matches = (p, f) => f === 'all' || (f === 'conflict' ? p.conflict : p.status === f)

/** Small status mark shown on a card */
function StatusMark({ p }) {
  if (p.conflict) return <AlertTriangle size={12} className="shrink-0 text-red-500" aria-label="Пересечение" />
  if (p.status === 'upcoming') return <Rocket size={12} className="shrink-0 text-sky-600" aria-label="Скоро старт" />
  if (p.status === 'ended') return <CalendarX size={12} className="shrink-0 text-amber-600" aria-label="Дата окончания прошла" />
  return null
}

/** One group in a cell: two lines, everything else in the dialog */
function CellCard({ p, color, teacher, students, dim, rowStart, rowEnd, onOpen }) {
  const { group, slot } = p
  const ownTime = slot.start !== rowStart || slot.end !== rowEnd
  const cap = !slot.online && Number(group.maxOffline) ? Number(group.maxOffline) : null
  const shell = p.status === 'upcoming'
    ? 'border-dashed border-sky-300 dark:border-sky-400/40 bg-white dark:bg-sky-400/5'
    : p.status === 'ended'
      ? 'border-slate-200 bg-slate-50 dark:bg-white/5 text-slate-500'
      : `border-transparent ${color.tint}`
  return (
    // a div, not a <button>: the app turns light-theme buttons into pills
    <div role="button" tabIndex={0} onClick={onOpen}
      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpen() } }}
      title={`${group.name} — подробнее`}
      className={`group/card rounded-lg border border-l-4 ${color.bar} ${shell} px-2 py-1.5 cursor-pointer transition
        hover:shadow-md focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-400
        ${p.conflict ? 'ring-1 ring-red-400' : ''} ${dim ? 'opacity-25 hover:opacity-100' : ''}`}>
      <div className="flex items-center gap-1 min-w-0">
        <span className="text-[13px] font-semibold text-slate-900 dark:text-slate-100 truncate">{group.name}</span>
        <StatusMark p={p} />
        {ownTime && <span className="ml-auto shrink-0 text-[10px] font-medium text-slate-500 tabular-nums">{slot.start}–{slot.end}</span>}
      </div>
      <div className="flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400 min-w-0">
        <span className="truncate">{teacher || 'без учителя'}</span>
        <span className="shrink-0 tabular-nums">· {students}{cap ? `/${cap}` : ''}</span>
        {p.partial && <span className="shrink-0 ml-auto text-[10px] text-slate-400">{p.days.map(dayLabel).join(', ')}</span>}
      </div>
    </div>
  )
}

function InfoRow({ icon: Icon, label, children }) {
  return (
    <div className="flex gap-3 py-2 border-b border-slate-100 dark:border-white/10 last:border-0">
      <Icon size={16} className="mt-0.5 shrink-0 text-slate-400" />
      <div className="min-w-0">
        <p className="text-[11px] uppercase tracking-wide text-slate-400">{label}</p>
        <div className="text-sm text-slate-800 dark:text-slate-100">{children}</div>
      </div>
    </div>
  )
}

export default function RoomsView() {
  const { user } = useAuth()
  const { groups, rooms, teachers, branches, getGroupOfflineCount, getGroupOnlineCount } = useData()
  const navigate = useNavigate()
  const isAdmin = user?.role === 'owner' || user?.role === 'admin'
  const allBranches = user?.branch === 'all'

  const defaultBranch = useMemo(() => {
    if (!allBranches) return user?.branch || ''
    const withRooms = branches.find(b => rooms.some(r => (r.branchId || r.branch) === b.id))
    return (withRooms || branches[0])?.id || ''
  }, [allBranches, user, branches, rooms])
  const [branchId, setBranchId] = useState('')
  useEffect(() => { if (!branchId && defaultBranch) setBranchId(defaultBranch) }, [defaultBranch, branchId])
  const branch = branchId || defaultBranch

  const [blockId, setBlockId] = useState(null)
  const [teacherFilter, setTeacherFilter] = useState('')
  const [filter, setFilter] = useState('all')
  const [selected, setSelected] = useState(null) // { group, placement? }
  const [showNoTime, setShowNoTime] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [importing, setImporting] = useState(null) // null | 'sheet' | 'current'
  const menuRef = useRef(null)
  const [now, setNow] = useState(() => new Date())
  useEffect(() => {
    const id = setInterval(() => setNow(new Date()), 60_000)
    return () => clearInterval(id)
  }, [])
  useEffect(() => {
    if (!menuOpen) return
    const close = (e) => { if (!menuRef.current?.contains(e.target)) setMenuOpen(false) }
    document.addEventListener('mousedown', close)
    return () => document.removeEventListener('mousedown', close)
  }, [menuOpen])

  const teacherNameOf = (g) => teachers.find(t => String(t.id) === String(g.teacherId))?.name || g.teacherName || ''
  const studentsOf = (g) => getGroupOfflineCount(g.name) + getGroupOnlineCount(g.name)
  const roomNameOf = (id) => rooms.find(r => r.id === id)?.name || ''

  const grid = useMemo(() => buildRoomGrid({ groups, rooms, branchId: branch, branches, today: now }), [groups, rooms, branch, branches, now])
  const upcoming = useMemo(() => upcomingGroups({ groups, branchId: branch, branches, today: now }), [groups, branch, branches, now])
  const noTime = useMemo(() => groupsWithoutTime({ groups, branchId: branch, branches }), [groups, branch, branches])

  const todayKey = WEEKDAY_KEYS[now.getDay()]
  const block = grid.find(b => b.id === blockId) || grid.find(b => b.days.includes(todayKey)) || grid[0]
  const totalPlaced = grid.reduce((s, b) => s + b.stats.groups, 0)
  const imported = groups.some(g => g.importedFrom === 'sheet')
  const currentDone = groups.some(g => g.importedFrom === CURRENT_GROUPS_SOURCE)
  const aslidinDone = groups.some(g => g.importedFrom === ASLIDDIN_DATA_SOURCE)

  const directionOrder = useMemo(() => {
    const keys = []
    for (const g of groups) { const k = directionKey(g.course); if (k && !keys.includes(k)) keys.push(k) }
    return keys
  }, [groups])
  const colorOf = (course) => COURSE[Math.max(0, directionOrder.indexOf(directionKey(course))) % COURSE.length]

  // per block: every placement once, for the chips and the legend
  const placements = useMemo(() => (block ? block.rows.flatMap(r => r.cells.flat()) : []), [block])
  const counts = useMemo(() => {
    const byGroup = new Map()
    for (const p of placements) {
      const c = byGroup.get(p.group.id) || { status: p.status, conflict: false }
      c.conflict ||= !!p.conflict
      byGroup.set(p.group.id, c)
    }
    const v = [...byGroup.values()]
    return {
      all: v.length,
      active: v.filter(c => c.status === 'active').length,
      upcoming: v.filter(c => c.status === 'upcoming').length,
      ended: v.filter(c => c.status === 'ended').length,
      conflict: v.filter(c => c.conflict).length,
    }
  }, [placements])
  // the chosen chip may have nothing left after switching the week half
  useEffect(() => { if (filter !== 'all' && !counts[filter]) setFilter('all') }, [counts, filter])

  const legend = useMemo(() => {
    const seen = new Map()
    for (const p of placements) { const k = directionKey(p.group.course); if (k && !seen.has(k)) seen.set(k, p.group.course) }
    return [...seen.values()]
  }, [placements])

  const teacherOptions = useMemo(() => {
    const set = new Set()
    for (const b of grid) for (const r of b.rows) for (const c of r.cells) for (const p of c) {
      const n = teacherNameOf(p.group); if (n) set.add(n)
    }
    return [...set].sort((a, b) => a.localeCompare(b, 'ru'))
  }, [grid, teachers]) // eslint-disable-line react-hooks/exhaustive-deps

  const dimmed = (p) => !matches(p, filter) || (teacherFilter && teacherNameOf(p.group) !== teacherFilter)
  const nowMin = now.getHours() * 60 + now.getMinutes()
  const isLiveRow = (row) => block?.days.includes(todayKey) && row.start && nowMin >= toMinutes(row.start) && nowMin < toMinutes(row.end)
  const open = (group, placement = null) => setSelected({ group, placement })
  const roomCols = block ? block.columns.filter(c => c.kind === 'room') : []

  // ─── details dialog ────────────────────────────────────────────────
  const details = selected && (() => {
    const g = selected.group
    const slots = groupSlots(g)
    const st = groupStatus(g, now)
    const left = daysUntilStart(g, now)
    const n = studentsOf(g)
    const cap = g.format === 'online' ? null : Number(g.maxOffline) || null
    const where = [...new Set(slots.map(s => (s.online ? 'Онлайн' : roomNameOf(s.roomId) || 'кабинет не найден')))]
    const sameCell = selected.placement && block
      ? placements.filter(q => q !== selected.placement && q.col === selected.placement.col && q.row === selected.placement.row && q.group.id !== g.id)
      : []
    const c = colorOf(g.course)
    return (
      <Modal isOpen onClose={() => setSelected(null)} title={g.name} size="md">
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            {g.course && (
              <span className="inline-flex items-center gap-1.5 text-xs font-medium px-2 py-1 rounded-md bg-slate-100 dark:bg-white/10 text-slate-700 dark:text-slate-200">
                <span className={`w-2 h-2 rounded-full ${c.dot}`} /> {g.course}
              </span>
            )}
            {st === 'upcoming' && <span className="text-xs font-medium px-2 py-1 rounded-md bg-sky-100 text-sky-800 dark:bg-sky-400/20 dark:text-sky-200">Старт {shortDate(g.startDate)} · {inDays(left)}</span>}
            {st === 'active' && <span className="text-xs font-medium px-2 py-1 rounded-md bg-emerald-100 text-emerald-800 dark:bg-emerald-400/20 dark:text-emerald-200">Идёт</span>}
            {st === 'ended' && <span className="text-xs font-medium px-2 py-1 rounded-md bg-amber-100 text-amber-800 dark:bg-amber-400/20 dark:text-amber-200">Дата окончания прошла</span>}
          </div>
          {selected.placement?.conflict && (
            <div className="rounded-lg bg-red-50 dark:bg-red-400/10 border border-red-200 dark:border-red-400/30 p-3 text-sm text-red-700 dark:text-red-200">
              <p className="font-medium flex items-center gap-1.5"><AlertTriangle size={15} /> В этом кабинете в то же время</p>
              <p className="mt-0.5 text-xs">{sameCell.map(q => `${q.group.name} (${q.slot.start}–${q.slot.end})`).join(', ')}. Поменяйте время или кабинет у одной из групп.</p>
            </div>
          )}
          <div>
            <InfoRow icon={UserRound} label="Учитель">{teacherNameOf(g) || <span className="text-amber-700">не указан</span>}</InfoRow>
            <InfoRow icon={Clock} label="Дни и время">{slots.length ? scheduleLine(slots) : <span className="text-amber-700">не указаны</span>}</InfoRow>
            <InfoRow icon={MapPin} label="Кабинет">{where.length ? where.join(', ') : <span className="text-amber-700">не указан</span>}</InfoRow>
            <InfoRow icon={CalendarRange} label="Период">
              <span className="tabular-nums">{shortDate(g.startDate) || '?'} → {shortDate(g.endDate) || '?'}</span>
            </InfoRow>
            <InfoRow icon={Users} label="Студенты">
              <span className="tabular-nums">{n}{cap ? ` из ${cap}` : ''}</span>
              {cap && (
                <div className="mt-1 h-1.5 w-40 rounded-full bg-slate-100 dark:bg-white/10 overflow-hidden">
                  <div className={`h-full ${n >= cap ? 'bg-emerald-500' : 'bg-blue-500'}`} style={{ width: `${Math.min(100, (n / cap) * 100)}%` }} />
                </div>
              )}
            </InfoRow>
            {g.sheetNote && <InfoRow icon={Sheet} label="Заметка">{g.sheetNote}</InfoRow>}
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={() => setSelected(null)} className="px-4 py-2 text-sm text-slate-600 bg-slate-100 rounded-xl hover:bg-slate-200">Закрыть</button>
            <button onClick={() => navigate(`/students?tab=groups&q=${encodeURIComponent(g.name)}`)}
              className="px-4 py-2 text-sm font-medium text-white bg-blue-600 rounded-xl hover:bg-blue-700 inline-flex items-center gap-1.5">
              <ExternalLink size={14} /> Открыть группу
            </button>
          </div>
        </div>
      </Modal>
    )
  })()

  return (
    <div className="space-y-3">
      {/* ─── Toolbar: week half · branch · teacher · admin menu ─── */}
      <div className="flex flex-wrap items-center gap-2">
        {grid.length > 0 && (
          <div className="flex p-1 bg-slate-100 dark:bg-white/5 rounded-xl" role="tablist" aria-label="Дни недели">
            {grid.map(b => {
              const active = b.id === block?.id
              return (
                <button key={b.id} role="tab" aria-selected={active} onClick={() => setBlockId(b.id)}
                  className={`relative px-3.5 py-1.5 rounded-lg text-sm font-semibold transition-colors ${
                    active ? 'bg-white dark:bg-white/15 text-slate-900 dark:text-white shadow-sm' : 'text-slate-500 hover:text-slate-800'}`}>
                  {b.label}
                  {b.days.includes(todayKey) && <span className="absolute top-1 right-1 w-1.5 h-1.5 rounded-full bg-blue-500" title="Сегодня" />}
                </button>
              )
            })}
          </div>
        )}
        {allBranches && branches.length > 1 && (
          <select value={branch} onChange={e => { setBranchId(e.target.value); setTeacherFilter('') }} aria-label="Филиал"
            className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm">
            {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
          </select>
        )}
        {teacherOptions.length > 1 && (
          <select value={teacherFilter} onChange={e => setTeacherFilter(e.target.value)} aria-label="Учитель"
            className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-xl text-sm max-w-[200px]">
            <option value="">Все учителя</option>
            {teacherOptions.map(s => <option key={s} value={s}>{s}</option>)}
          </select>
        )}
        {isAdmin && (
          <div className="relative ml-auto" ref={menuRef}>
            <button onClick={() => setMenuOpen(o => !o)} aria-label="Ещё" aria-expanded={menuOpen}
              className="p-2 rounded-xl bg-slate-100 text-slate-600 hover:bg-slate-200">
              <MoreHorizontal size={18} />
            </button>
            {menuOpen && (
              <div className="absolute right-0 mt-1 z-30 w-72 rounded-xl border border-slate-200 bg-white dark:bg-[#151026] dark:border-white/10 shadow-xl p-1">
                {[
                  { id: 'current', icon: Upload, label: currentDone ? 'Занести актуальные группы ещё раз' : 'Занести актуальные группы (23)', hint: 'Список групп школы на 28.11' },
                  { id: 'aslidin', icon: Upload, label: aslidinDone ? 'Группы Аслиддина — занести ещё раз' : 'Занести группы Аслиддина (Дата аналитика, 9)', hint: 'Список спикера на 28.11' },
                  { id: 'sheet', icon: Sheet, label: imported ? 'Перенести из Google Таблицы ещё раз' : 'Перенести из Google Таблицы', hint: 'Лист с сеткой кабинетов' },
                ].map(item => (
                  <div key={item.id} role="menuitem" tabIndex={0}
                    onClick={() => { setMenuOpen(false); setImporting(item.id) }}
                    onKeyDown={e => { if (e.key === 'Enter') { setMenuOpen(false); setImporting(item.id) } }}
                    className="flex items-start gap-2.5 px-3 py-2 rounded-lg cursor-pointer hover:bg-slate-50 dark:hover:bg-white/5">
                    <item.icon size={16} className="mt-0.5 text-slate-500" />
                    <div>
                      <p className="text-sm text-slate-800 dark:text-slate-100">{item.label}</p>
                      <p className="text-[11px] text-slate-400">{item.hint}</p>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* ─── Status chips: count + highlight ─── */}
      {totalPlaced > 0 && block && (
        <div className="flex flex-wrap items-center gap-1.5">
          {FILTERS.filter(f => f.id === 'all' || counts[f.id] > 0).map(f => {
            const active = filter === f.id
            const Icon = f.icon
            return (
              <button key={f.id} onClick={() => setFilter(active && f.id !== 'all' ? 'all' : f.id)} aria-pressed={active}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                  active ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-slate-900' : `bg-white dark:bg-white/5 border-slate-200 dark:border-white/10 hover:border-slate-300 ${f.tone || 'text-slate-700 dark:text-slate-200'}`}`}>
                {f.dot && <span className={`w-2 h-2 rounded-full ${f.dot}`} />}
                {Icon && <Icon size={13} />}
                {f.label}
                <span className={`tabular-nums ${active ? 'opacity-80' : 'text-slate-400'}`}>{counts[f.id]}</span>
              </button>
            )
          })}
          {noTime.length > 0 && (
            <button onClick={() => setShowNoTime(true)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium border border-amber-200 bg-amber-50 text-amber-800 dark:bg-amber-400/10 dark:border-amber-400/30 dark:text-amber-200">
              <Clock size={13} /> Без дней и времени <span className="tabular-nums">{noTime.length}</span>
            </button>
          )}
          <span className="ml-auto text-xs text-slate-500 tabular-nums">
            Свободно {block.stats.free} из {block.stats.free + block.stats.busy} слотов
          </span>
        </div>
      )}

      {/* ─── Upcoming: one slim strip, only when there is something ─── */}
      {upcoming.length > 0 && (
        <div className="flex items-center gap-2 rounded-xl border border-sky-200 dark:border-sky-400/30 bg-sky-50/60 dark:bg-sky-400/5 p-2">
          <span className="shrink-0 inline-flex items-center gap-1.5 pl-1 pr-2 text-xs font-semibold text-sky-800 dark:text-sky-200">
            <Rocket size={14} /> Скоро старт
          </span>
          <div className="flex gap-1.5 overflow-x-auto min-w-0">
            {upcoming.map(g => {
              const slots = groupSlots(g)
              const where = [...new Set(slots.map(s => (s.online ? 'Онлайн' : roomNameOf(s.roomId))).filter(Boolean))]
              const missing = !slots.length || !where.length
              const cap = g.format === 'online' ? null : Number(g.maxOffline) || null
              return (
                <div key={g.id} role="button" tabIndex={0} onClick={() => open(g)}
                  onKeyDown={e => { if (e.key === 'Enter') open(g) }}
                  className="shrink-0 flex items-center gap-2 rounded-lg bg-white dark:bg-white/5 border border-sky-100 dark:border-white/10 px-2.5 py-1.5 text-xs cursor-pointer hover:shadow-sm">
                  <span className="font-semibold text-sky-700 dark:text-sky-300 tabular-nums">{shortDate(g.startDate)}</span>
                  <span className="text-slate-400">{inDays(daysUntilStart(g, now))}</span>
                  <span className="font-medium text-slate-800 dark:text-slate-100">{g.name}</span>
                  {missing
                    ? <span className="text-amber-700 dark:text-amber-300">{!slots.length ? 'нет времени' : 'нет кабинета'}</span>
                    : <span className="text-slate-500">{where.join(', ')}</span>}
                  <span className="text-slate-500 tabular-nums"><Users size={11} className="inline -mt-0.5" /> {studentsOf(g)}{cap ? `/${cap}` : ''}</span>
                </div>
              )
            })}
          </div>
        </div>
      )}

      {totalPlaced === 0 ? (
        <div className="glass-card rounded-2xl p-8 sm:p-10 text-center">
          <CalendarRange size={40} className="mx-auto text-slate-300 mb-3" />
          <p className="font-semibold text-slate-800">В этом филиале пока нет групп с кабинетом и временем</p>
          <p className="text-sm text-slate-500 mt-1 max-w-xl mx-auto">
            Сетка строится из групп: укажите у группы кабинет, дни и время, и она появится здесь.
            {isAdmin && ' Текущие группы школы можно занести одной кнопкой.'}
          </p>
          {isAdmin && (
            <div className="mt-4 flex flex-wrap justify-center gap-2">
              <button onClick={() => setImporting('current')}
                className="inline-flex items-center gap-2 px-4 py-2.5 bg-blue-600 text-white text-sm font-medium rounded-xl hover:bg-blue-700">
                <Upload size={16} /> Занести актуальные группы (23)
              </button>
              <button onClick={() => setImporting('sheet')}
                className="inline-flex items-center gap-2 px-4 py-2.5 bg-slate-100 text-slate-700 text-sm font-medium rounded-xl hover:bg-slate-200">
                <Sheet size={16} /> Перенести из Google Таблицы
              </button>
            </div>
          )}
        </div>
      ) : block && (
        <>
          {/* ─── Desktop / tablet: the grid ─── */}
          <div className="hidden md:block glass-card rounded-2xl overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full table-fixed border-separate border-spacing-0 text-sm" style={{ minWidth: `${64 + block.columns.length * 150}px` }}>
                <thead>
                  <tr>
                    <th className="sticky left-0 z-10 bg-slate-50 dark:bg-[#0e0a1c] border-b border-slate-200 dark:border-white/10 w-16" />
                    {block.columns.map(c => (
                      <th key={c.id} className="bg-slate-50 dark:bg-[#0e0a1c] border-b border-l border-slate-200 dark:border-white/10 px-2.5 py-2 text-left font-normal">
                        <span className={`text-[13px] font-semibold ${c.kind === 'none' ? 'text-amber-700' : 'text-slate-800 dark:text-slate-100'}`}>{c.name}</span>
                        {c.capacity && <span className="ml-1.5 text-[11px] text-slate-400">{c.capacity} мест</span>}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {block.rows.map(row => {
                    const live = isLiveRow(row)
                    return (
                      <tr key={row.label}>
                        <td className={`sticky left-0 z-10 border-b border-slate-100 dark:border-white/5 px-2 py-1.5 align-top ${live ? 'bg-blue-50 dark:bg-blue-950' : 'bg-white dark:bg-[#110d20]'}`}>
                          <p className={`text-xs font-bold tabular-nums ${live ? 'text-blue-700 dark:text-blue-300' : 'text-slate-700 dark:text-slate-200'}`}>{row.start || 'до'}</p>
                          <p className="text-[10px] text-slate-400 tabular-nums">{row.end}</p>
                          {live && <p className="mt-0.5 text-[9px] font-bold uppercase tracking-wide text-blue-600">сейчас</p>}
                        </td>
                        {row.cells.map((cell, ci) => (
                          <td key={ci} className={`border-b border-l border-slate-100 dark:border-white/5 p-1 align-top ${live ? 'bg-blue-50/40 dark:bg-blue-500/5' : ''}`}>
                            <div className="space-y-1 min-h-[44px]">
                              {cell.map(p => (
                                <CellCard key={`${p.group.id}-${p.slot.start}`} p={p} color={colorOf(p.group.course)}
                                  teacher={teacherNameOf(p.group)} students={studentsOf(p.group)} dim={dimmed(p)}
                                  rowStart={row.start} rowEnd={row.end} onOpen={() => open(p.group, p)} />
                              ))}
                            </div>
                          </td>
                        ))}
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* ─── Phone: by time, busy rooms as cards, free rooms in one line ─── */}
          <div className="md:hidden space-y-2">
            {block.rows.map(row => {
              const live = isLiveRow(row)
              const busy = row.cells.map((cell, i) => ({ col: block.columns[i], cell })).filter(x => x.cell.length)
              const free = roomCols.filter(c => !row.cells[block.columns.indexOf(c)].length)
              return (
                <section key={row.label} className={`rounded-xl border p-2.5 ${live ? 'border-blue-300 bg-blue-50/50 dark:bg-blue-500/5' : 'border-slate-200 dark:border-white/10 bg-white/70 dark:bg-white/5'}`}>
                  <div className="flex items-center gap-2 mb-1.5">
                    <p className="text-sm font-bold text-slate-800 dark:text-slate-100 tabular-nums">{row.start ? `${row.start}–${row.end}` : row.label}</p>
                    {live && <span className="text-[10px] font-bold uppercase text-blue-600">сейчас</span>}
                    <span className="ml-auto text-[11px] text-slate-400">{busy.length ? `${busy.reduce((s, x) => s + x.cell.length, 0)} ${plural(busy.reduce((s, x) => s + x.cell.length, 0), 'группа', 'группы', 'групп')}` : 'все свободны'}</span>
                  </div>
                  {busy.length > 0 && (
                    <div className="space-y-1.5">
                      {busy.flatMap(({ col, cell }) => cell.map(p => (
                        <div key={`${col.id}-${p.group.id}-${p.slot.start}`} className="flex items-stretch gap-2">
                          <span className="shrink-0 w-[72px] pt-1.5 text-[11px] font-medium text-slate-500 leading-tight">{col.name}</span>
                          <div className="flex-1 min-w-0">
                            <CellCard p={p} color={colorOf(p.group.course)} teacher={teacherNameOf(p.group)} students={studentsOf(p.group)}
                              dim={dimmed(p)} rowStart={row.start} rowEnd={row.end} onOpen={() => open(p.group, p)} />
                          </div>
                        </div>
                      )))}
                    </div>
                  )}
                  {busy.length > 0 && free.length > 0 && (
                    <p className="mt-1.5 text-[11px] text-slate-400">Свободны: {free.map(c => c.name).join(', ')}</p>
                  )}
                </section>
              )
            })}
          </div>

          {/* ─── Legend: colours = course, marks = status ─── */}
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-[11px] text-slate-500">
            {legend.map(label => (
              <span key={label} className="inline-flex items-center gap-1.5">
                <span className={`w-2.5 h-2.5 rounded-sm ${colorOf(label).dot}`} /> {label}
              </span>
            ))}
            <span className="inline-flex items-center gap-1"><Rocket size={12} className="text-sky-600" /> скоро старт</span>
            <span className="inline-flex items-center gap-1"><CalendarX size={12} className="text-amber-600" /> дата окончания прошла</span>
            <span className="inline-flex items-center gap-1"><AlertTriangle size={12} className="text-red-500" /> пересечение</span>
            <span className="inline-flex items-center gap-1"><ChevronRight size={12} /> нажмите на группу — подробности</span>
          </div>
        </>
      )}

      {details}

      {showNoTime && (
        <Modal isOpen onClose={() => setShowNoTime(false)} title={`Без дней и времени: ${noTime.length}`} size="md">
          <p className="text-sm text-slate-500 mb-3">Эти группы не попадают в сетку. Укажите у них дни, время и кабинет.</p>
          <div className="divide-y divide-slate-100 dark:divide-white/10">
            {noTime.map(g => (
              <div key={g.id} role="button" tabIndex={0}
                onClick={() => navigate(`/students?tab=groups&q=${encodeURIComponent(g.name)}`)}
                onKeyDown={e => { if (e.key === 'Enter') navigate(`/students?tab=groups&q=${encodeURIComponent(g.name)}`) }}
                className="flex items-center gap-2 py-2.5 cursor-pointer hover:bg-slate-50 dark:hover:bg-white/5 rounded-lg px-2">
                <span className="font-medium text-slate-800 dark:text-slate-100">{g.name}</span>
                <span className="text-xs text-slate-500 truncate">{[g.course, teacherNameOf(g)].filter(Boolean).join(' · ')}</span>
                <ChevronRight size={15} className="ml-auto text-slate-400 shrink-0" />
              </div>
            ))}
          </div>
        </Modal>
      )}

      {importing && (
        <SheetImportModal defaultBranch={branch} onClose={() => setImporting(null)}
          preset={importing === 'current' ? { ...CURRENT_PRESET, items: currentGroupItems() }
            : importing === 'aslidin' ? { ...ASLIDDIN_PRESET, items: aslidinDataItems() } : null} />
      )}
    </div>
  )
}
