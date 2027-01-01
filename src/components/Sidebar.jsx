import { useState, useMemo, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { NavLink, useNavigate, useLocation } from 'react-router-dom'
import {
  LayoutDashboard,
  Building2,
  GraduationCap,
  Users,
  BookOpen,
  DollarSign,
  ClipboardCheck,
  UserCog,
  LogOut,
  Settings,
  X,
  Monitor,
  Plug,
  BarChart3,
  Trophy,
  Wallet,
  PenTool,
  Bell,
  FileText,
  Calendar,
  ScrollText,
  Zap,
  ChevronDown,
  ChevronRight,
  Sliders,
  Sun,
  Moon,
  MessageCircle,
  Bot,
  SquareKanban,
  CalendarCheck,
  Fingerprint,
} from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { useCrmAllowed } from '../backend/paymentPlans'
import { useLanguage } from '../contexts/LanguageContext'
import { useTheme } from '../contexts/ThemeContext'
import { USE_SERVER } from '../backend/api'

export default function Sidebar({ open, onClose }) {
  const { user, hasPermission, logout } = useAuth()
  const { allowed: crmAllowed } = useCrmAllowed()
  const { t } = useLanguage()
  const { theme, toggleTheme } = useTheme()
  const navigate = useNavigate()
  const location = useLocation()

  const studentNavItems = [
    { to: '/', icon: BarChart3, label: 'Обзор' },
    {
      group: 'student-learning',
      icon: BookOpen,
      label: 'Обучение',
      children: [
        { to: '/?tab=course', icon: BookOpen, label: 'Мой курс' },
        { to: '/?tab=assignments', icon: PenTool, label: 'Задания' },
        { to: '/?tab=achievements', icon: Trophy, label: 'Достижения' },
        { to: '/lms', icon: Monitor, label: t('sidebar.lms'), permission: 'lms' },
      ],
    },
    {
      group: 'student-info',
      icon: Calendar,
      label: 'Информация',
      children: [
        { to: '/?tab=payments', icon: Wallet, label: 'Оплата' },
        { to: '/?tab=attendance', icon: ClipboardCheck, label: 'Посещаемость' },
        { to: '/schedule', icon: Calendar, label: t('sidebar.schedule'), permission: 'schedule' },
        { to: '/?tab=chat', icon: MessageCircle, label: 'Чат с преподавателем' },
        { to: '/?tab=announcements', icon: Bell, label: 'Объявления' },
        { to: '/?tab=contract', icon: FileText, label: 'Договор' },
      ],
    },
  ]

  // Grouped navigation for staff. A `group` item renders as an expandable
  // section; its children are listed as leaf links when expanded.
  // Flat leaves (no `group`) still render as a single link.
  const allNavItems = [
    // What this person has to do today — every staff role has one
    { to: '/today', icon: CalendarCheck, label: t('sidebar.my_day'), permission: null },
    // Учёт времени (Face ID): owner and admins only
    ...(USE_SERVER && ['owner', 'admin'].includes(user?.role) ? [{ to: '/timeclock', icon: Fingerprint, label: t('shell.timeclock'), permission: null }] : []),
    { to: '/dashboard', icon: LayoutDashboard, label: t('sidebar.dashboard'), permission: 'dashboard' },
    { to: '/branches', icon: Building2, label: t('sidebar.branches'), permission: 'branches' },
    // Операционный экран филиала — только для операционных ролей
    ...(['owner', 'admin', 'branch_director', 'branch_admin', 'rop'].includes(user?.role)
      ? [{ to: '/branch-ops', icon: ClipboardCheck, label: t('shell.branch_ops'), permission: 'attendance' }]
      : []),
    {
      group: 'learning',
      icon: BookOpen,
      label: t('shell.learning'),
      children: [
        { to: '/students', icon: GraduationCap, label: t('sidebar.students'), permission: 'students' },
        { to: '/teachers', icon: Users, label: t('sidebar.teachers'), permission: 'teachers' },
        { to: '/courses', icon: BookOpen, label: t('sidebar.courses'), permission: 'courses' },
        { to: '/lms', icon: Monitor, label: t('sidebar.lms'), permission: 'lms' },
        { to: '/schedule', icon: Calendar, label: t('sidebar.schedule'), permission: 'schedule' },
        { to: '/attendance', icon: ClipboardCheck, label: t('sidebar.attendance'), permission: 'attendance' },
      ],
    },
    // The CRM lives on the INTERNO server; the Firestore build has no backend for it.
    ...(USE_SERVER && crmAllowed ? [{ to: '/crm', icon: SquareKanban, label: 'CRM', permission: null }] : []),
    {
      group: 'sales',
      icon: DollarSign,
      label: t('sidebar.finance'),
      children: [
        { to: '/finance', icon: DollarSign, label: t('sidebar.finance'), permission: 'finance' },
        { to: '/amo', icon: Zap, label: t('shell.amo'), permission: 'finance' },
        { to: '/leaderboard', icon: Trophy, label: t('sidebar.leaderboard'), permission: 'finance' },
      ],
    },
    { to: '/ai-agent', icon: Bot, label: t('shell.ai_agent'), permission: 'settings' },
    {
      group: 'settings',
      icon: Sliders,
      label: t('shell.school'),
      children: [
        { to: '/employees', icon: UserCog, label: t('sidebar.employees'), permission: 'employees' },
        { to: '/automations', icon: Zap, label: t('shell.automations'), permission: 'settings' },
        { to: '/integrations', icon: Plug, label: t('sidebar.integrations'), permission: 'settings' },
        { to: '/contract-templates', icon: FileText, label: t('shell.templates'), permission: 'settings' },
        { to: '/audit', icon: ScrollText, label: t('sidebar.audit'), permission: 'audit' },
      ],
    },
    ...(user?.isSuperAdmin ? [{ to: '/superadmin', icon: Settings, label: 'SaaS панель', permission: null }] : []),
  ]

  // Filter by permissions — hide groups that end up empty.
  const filterByPerm = (item) => {
    if (item.permission === null) return true
    return hasPermission(item.permission)
  }

  const navItems = useMemo(() => {
    const source = user?.role === 'student' ? studentNavItems : allNavItems
    return source
      .map(item => {
        if (item.group) {
          const children = item.children.filter(c => !c.permission || hasPermission(c.permission))
          return children.length ? { ...item, children } : null
        }
        if (item.divider) return item
        return filterByPerm(item) ? item : null
      })
      .filter(Boolean)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.role, user?.customPermissions, crmAllowed, t])

  // Check if a child route is active (supports both pathname and ?tab= URLs)
  const isChildActive = (child) => {
    if (child.to.startsWith('/?tab=')) {
      const tabParam = new URLSearchParams(child.to.split('?')[1]).get('tab')
      const currentTab = new URLSearchParams(location.search).get('tab')
      return currentTab === tabParam
    }
    return location.pathname.startsWith(child.to)
  }

  // Track which groups are open. Auto-open the group containing the active route.
  const allGroups = [...allNavItems, ...studentNavItems].filter(it => it.group)
  const initialOpen = useMemo(() => {
    const state = {}
    allGroups.forEach(it => {
      state[it.group] = it.children.some(c => isChildActive(c))
    })
    return state
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const [openGroups, setOpenGroups] = useState(initialOpen)

  useEffect(() => {
    setOpenGroups(prev => {
      const next = { ...prev }
      allGroups.forEach(it => {
        if (it.children.some(c => isChildActive(c))) {
          next[it.group] = true
        }
      })
      return next
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.pathname, location.search])

  const toggleGroup = (id) => setOpenGroups(prev => ({ ...prev, [id]: !prev[id] }))

  // ─── Hover flyout ────────────────────────────────────────────────────
  // On desktop (hover-capable pointers) we show an elegant floating panel
  // with the group's children to the right of the sidebar when the user
  // hovers the group header. On touch devices this is disabled and users
  // tap the header to expand the group inline.
  // The slide-in menu on phones (< md) always expands groups inline — also
  // on hover-capable devices like Telegram Desktop in a narrow window.
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.matchMedia?.('(max-width: 767px)').matches)
  useEffect(() => {
    const mq = window.matchMedia?.('(max-width: 767px)')
    if (!mq) return
    const onChange = () => setNarrow(mq.matches)
    mq.addEventListener?.('change', onChange)
    return () => mq.removeEventListener?.('change', onChange)
  }, [])
  const hoverPointer = useMemo(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return true
    return window.matchMedia('(hover: hover) and (pointer: fine)').matches
  }, [])
  const canHover = hoverPointer && !narrow
  const [flyout, setFlyout] = useState(null) // { groupId, top, left, item }
  const hideTimer = useRef(null)

  const showFlyout = (item, rect) => {
    if (!canHover) return
    if (hideTimer.current) { clearTimeout(hideTimer.current); hideTimer.current = null }
    setFlyout({
      groupId: item.group,
      item,
      top: Math.max(8, rect.top),
      left: Math.max(rect.right, 232) + 8, // the rail may still be opening
    })
  }
  const scheduleHideFlyout = () => {
    if (!canHover) return
    if (hideTimer.current) clearTimeout(hideTimer.current)
    hideTimer.current = setTimeout(() => setFlyout(null), 150)
  }
  const cancelHideFlyout = () => {
    if (hideTimer.current) { clearTimeout(hideTimer.current); hideTimer.current = null }
  }
  // Close flyout on route change
  useEffect(() => { setFlyout(null) }, [location.pathname])

  // A link was followed with the mouse: the rail folds at once and stays folded
  // until the pointer leaves it, so that it does not cover the new page
  const [shut, setShut] = useState(false)

  const linkClass = (isActive, indent = false) =>
    `rail-item flex items-center gap-3 ${indent ? 'pl-10 pr-3' : 'px-3'} py-2 rounded-lg text-sm ${isActive ? 'is-active font-medium' : ''}`

  return (
    <>
      {/* Mobile backdrop */}
      {open && (
        <div className="fixed inset-0 bg-black/30 backdrop-blur-sm z-40 md:hidden" onClick={onClose} />
      )}

      {/* On a desktop the rail opens over the page, so the page never moves */}
      <div className="rail-slot hidden md:block md:w-60 shrink-0" aria-hidden="true" />
      <aside
        onClick={(e) => { if (e.detail > 0 && e.target.closest('a')) setShut(true) }}
        onMouseLeave={() => setShut(false)}
        className={`rail ${shut ? 'is-shut' : flyout ? 'is-open' : ''}
        fixed inset-y-0 left-0 z-50 w-72 glass-dark text-white flex flex-col shrink-0
        max-md:transform max-md:transition-transform max-md:duration-300 ease-in-out
        md:absolute md:translate-x-0 md:w-60
        pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] md:pt-0 md:pb-0
        ${open ? 'translate-x-0' : '-translate-x-full'}
      `}>
        {/* Mobile close button */}
        <div className="md:hidden flex justify-end p-2">
          <button onClick={onClose} aria-label={t('shell.close_menu')} className="p-2 text-slate-400 hover:text-white hover:bg-white/10 rounded-xl transition-colors">
            <X size={20} />
          </button>
        </div>

        <div className="px-6 pb-5 md:px-3 md:pt-5 md:pb-6">
          <img src="/interno.svg" alt="INTERNO" width="247" height="79" className="rail-logo w-[112px] h-auto max-w-none" />
        </div>
        <nav className="flex-1 px-3 pb-3 space-y-0.5 overflow-y-auto">
          {navItems.map((item, idx) => {
            if (item.divider) return <div key={`div-${idx}`} className="my-2 border-t border-white/10" />

            // ─── Group (expandable on click, flyout on hover) ──────
            if (item.group) {
              const Icon = item.icon
              const isExpanded = !!openGroups[item.group]
              const hasActiveChild = item.children.some(c => isChildActive(c))
              const isHovered = flyout?.groupId === item.group
              const Chev = isExpanded ? ChevronDown : ChevronRight
              return (
                <div
                  key={`grp-${item.group}`}
                  onMouseEnter={(e) => showFlyout(item, e.currentTarget.getBoundingClientRect())}
                  onMouseLeave={scheduleHideFlyout}
                >
                  <button
                    type="button"
                    onClick={() => { if (!canHover) toggleGroup(item.group) }}
                    className={`rail-item flex items-center gap-3 w-full px-3 py-2 rounded-lg text-sm ${hasActiveChild ? 'is-active font-medium' : isHovered ? 'is-hovered' : ''}`}
                  >
                    <Icon size={18} strokeWidth={1.75} className="shrink-0" />
                    <span className="rail-label flex-1 text-left">{item.label}</span>
                    <Chev size={14} className="rail-more opacity-50" />
                  </button>
                  {/* Inline expansion only on touch devices */}
                  {!canHover && isExpanded && (
                    <div className="mt-1 space-y-1">
                      {item.children.map(child => {
                        const ChildIcon = child.icon
                        const active = isChildActive(child)
                        return (
                          <NavLink
                            key={child.to}
                            to={child.to}
                            onClick={onClose}
                            end
                            className={linkClass(active, true)}
                          >
                            <ChildIcon size={15} strokeWidth={1.75} />
                            {child.label}
                          </NavLink>
                        )
                      })}
                    </div>
                  )}
                </div>
              )
            }

            // ─── Flat leaf link ────────────────────────────────────
            const { to, icon: Icon, label } = item
            const isStudentTab = user?.role === 'student' && to.startsWith('/?tab=')
            const isHomeTab = user?.role === 'student' && to === '/'
            let isActive = false
            if (isStudentTab) {
              const tabParam = new URLSearchParams(to.split('?')[1]).get('tab')
              const currentTab = new URLSearchParams(location.search).get('tab')
              isActive = currentTab === tabParam
            } else if (isHomeTab) {
              const currentTab = new URLSearchParams(location.search).get('tab')
              isActive = location.pathname === '/' && !currentTab
            }

            if (isStudentTab || isHomeTab) {
              return (
                <NavLink
                  key={to}
                  to={to}
                  onClick={onClose}
                  end
                  className={linkClass(isActive)}
                >
                  <Icon size={18} strokeWidth={1.75} className="shrink-0" />
                  <span className="rail-label">{label}</span>
                </NavLink>
              )
            }

            return (
              <NavLink
                key={to}
                to={to}
                onClick={onClose}
                // Staff land on «/», which renders the same Dashboard
                className={({ isActive }) => linkClass(isActive || (to === '/dashboard' && location.pathname === '/' && user?.role !== 'teacher'))}
              >
                <Icon size={18} strokeWidth={1.75} className="shrink-0" />
                <span className="rail-label">{label}</span>
              </NavLink>
            )
          })}
        </nav>
        <div className="p-3 border-t border-white/10 space-y-0.5">
          <button
            onClick={() => { navigate('/profile'); onClose(); }}
            className={`rail-item flex items-center gap-3 w-full px-3 md:px-1.5 py-2 rounded-lg ${location.pathname === '/profile' ? 'is-active' : ''}`}
          >
            <div className="w-8 h-8 shrink-0 rail-avatar rounded-md flex items-center justify-center text-xs font-semibold">
              {user?.avatar}
            </div>
            <div className="rail-label flex-1 min-w-0 text-left">
              <p className="text-sm font-medium text-white truncate">{user?.name}</p>
              <p className="text-xs opacity-80 truncate">{user?.role ? t(`role.${user.role}`) : ''}</p>
            </div>
            <Settings size={14} className="rail-more opacity-50" />
          </button>
          <button
            onClick={toggleTheme}
            title={t(theme === 'dark' ? 'shell.light' : 'shell.dark')}
            className="rail-item flex items-center gap-3 w-full px-3 py-2 text-sm rounded-lg"
          >
            {theme === 'dark' ? <Sun size={18} strokeWidth={1.75} className="shrink-0" /> : <Moon size={18} strokeWidth={1.75} className="shrink-0" />}
            <span className="rail-label">{t(theme === 'dark' ? 'shell.light' : 'shell.dark')}</span>
          </button>
          <button
            onClick={logout}
            className="rail-item flex items-center gap-3 w-full px-3 py-2 text-sm rounded-lg"
          >
            <LogOut size={18} strokeWidth={1.75} className="shrink-0" />
            <span className="rail-label">{t('sidebar.logout')}</span>
          </button>
        </div>
      </aside>

      {/* ─── Hover flyout (desktop only) ───────────────────────────── */}
      {flyout && typeof document !== 'undefined' && (() => {
        const HeaderIcon = flyout.item.icon
        return createPortal(
        <div
          onMouseEnter={cancelHideFlyout}
          onMouseLeave={scheduleHideFlyout}
          style={{ top: flyout.top, left: flyout.left }}
          className="rail-flyout fixed z-[60] min-w-[220px] rounded-xl text-white shadow-xl p-1.5 animate-[flyoutIn_140ms_ease-out]"
        >
          <div className="px-3 pt-1.5 pb-2 flex items-center gap-2 text-xs text-white/60">
            <HeaderIcon size={13} strokeWidth={1.75} />
            {flyout.item.label}
          </div>
          <div className="space-y-0.5">
            {flyout.item.children.map(child => {
              const ChildIcon = child.icon
              const active = isChildActive(child)
              return (
                <NavLink
                  key={child.to}
                  to={child.to}
                  end
                  onClick={() => { setFlyout(null); onClose() }}
                  className={
                    `rail-item flex items-center gap-3 px-3 py-2 rounded-lg text-sm ${active ? 'is-active font-medium' : ''}`
                  }
                >
                  <ChildIcon size={15} strokeWidth={1.75} />
                  {child.label}
                </NavLink>
              )
            })}
          </div>
        </div>,
        document.body
      )})()}

      {/* Flyout animation keyframes */}
      <style>{`
        @keyframes flyoutIn {
          from { opacity: 0; transform: translateX(-6px); }
          to   { opacity: 1; transform: translateX(0); }
        }
      `}</style>
    </>
  )
}
