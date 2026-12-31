import { useState, useEffect, useMemo } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  DollarSign, Plus, CreditCard, FileBarChart, TrendingUp, TrendingDown,
  Users, Target, BarChart3, ArrowUpRight, ArrowDownRight, Eye,
  ChevronLeft, ChevronRight, Filter, ShoppingCart, UserCheck, Phone,
  Percent, CalendarDays, Pencil, Save, X, Trash2, CheckCircle, Download,
  FileSpreadsheet, FileText,
} from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { useData } from '../contexts/DataContext'
import { useLanguage } from '../contexts/LanguageContext'
import { formatCurrency } from '../data/mockData'
import { db } from '../firebase'
import { collection, doc, setDoc, query, where, onSnapshot } from '../backend/firestore'
import Modal from '../components/Modal'
import PaymentForm from '../components/PaymentForm'
import SalesInsights from '../components/SalesInsights'
import RevenueByCourse from '../components/RevenueByCourse'
import { toast } from '../components/Toaster'
import { fetchAmoPerformance, fetchAmoPerformanceV2, fetchAmoCalls } from '../utils/amocrm'
import useAmoLive from '../hooks/useAmoLive'
import { sameBranch } from '../utils/branchMatch'
import { computeCountedSaleIds } from '../utils/countedSales'
import { collectsFrom, isTerminated } from '../utils/paymentPlan'

// ─── Helpers ──────────────────────────────────────────────────────────────
// formatRevenue is defined inside the component to access t()

function getMonthKey(year, month) {
  return `${year}-${String(month).padStart(2, '0')}`
}

const MONTH_NAMES = [
  'Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь',
  'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь',
]

// ─── Component ──────────────────────────────────────────────────────────────
export default function Finance() {
  const { t } = useLanguage()
  const navigate = useNavigate()
  const { user, hasPermission, employees, getSalesStaff } = useAuth()
  const tenantId = user?.tenantId || 'default'
  const { branches, payments, students, getSalesPlan, getManagerPerf, setSalesPlan, updatePayment, deletePayment, courses, getStudentIncome, getStudentById } = useData()

  function formatRevenue(val) {
    if (val == null || val === 0) return '0'
    if (Math.abs(val) >= 1000000) {
      const m = val / 1000000
      return `${Number.isInteger(m) ? m : m.toFixed(1)} ${t('finance.fmt_million')}`
    }
    if (Math.abs(val) >= 1000) return `${(val / 1000).toFixed(0)} ${t('finance.fmt_thousand')}`
    return String(val)
  }

  const canFullPnL = hasPermission('finance', 'fullPnL')
  const canPayments = hasPermission('finance', 'payments')
  const isSales = user?.role === 'sales'
  const isRop = user?.role === 'rop'
  const isBranchDirector = user?.role === 'branch_director'
  const isAdmin = user?.role === 'owner' || user?.role === 'admin'
  // Individual sales records are visible only to the business roles that
  // actually work with sales: owner/admin, ROP (for their branch), branch
  // director (for their branch), and the sales reps themselves (own only).
  // Other finance-adjacent roles (accountant, financier, HR, SMM, …) can
  // still see aggregate finance numbers but never individual transactions.
  const canSeeSalesList = isAdmin || isRop || isBranchDirector || isSales

  // ─── State ──────────────────────────────────────────────────────────────
  const [paymentModal, setPaymentModal] = useState(false)
  const [showRevenueDetail, setShowRevenueDetail] = useState(false)
  const [methodDetail, setMethodDetail] = useState(null) // payment method whose payments are listed
  // Page tabs: 'overview' (ежедневная работа) | 'debts' (вся дебиторка) |
  // 'analytics' (бизнес-сводка руководителя)
  const [pageTab, setPageTab] = useState('overview')
  const [paymentType, setPaymentType] = useState('new') // 'new' | 'doplata'
  const [branchFilter, setBranchFilter] = useState(user?.branch !== 'all' ? user.branch : 'all')
  const [editingPayment, setEditingPayment] = useState(null)
  const [editForm, setEditForm] = useState({})
  const [editSaving, setEditSaving] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)

  // ─── Sales export modal state ───────────────────────────────────────────
  const [exportOpen, setExportOpen] = useState(false)
  const [exportFrom, setExportFrom] = useState('')
  const [exportTo, setExportTo] = useState('')
  const [exportFormat, setExportFormat] = useState('xlsx') // 'csv' | 'xlsx'
  const [exportPreset, setExportPreset] = useState('this_month')

  // ─── Manager KPI editor state ───────────────────────────────────────────
  const [editingKpi, setEditingKpi] = useState(null) // mgr object
  const [kpiForm, setKpiForm] = useState(null)
  const [kpiSaving, setKpiSaving] = useState(false)
  const [mgrTab, setMgrTab] = useState('sales') // 'kpi' | 'sales'

  const canEditKpi = isAdmin || isBranchDirector || isRop

  const openKpiEditor = (mgr) => {
    setEditingKpi(mgr)
    setMgrTab('sales')
    setKpiForm({
      planLeads:         mgr.plan.leads,
      planConversations: mgr.plan.conversations,
      planSignups:       mgr.plan.signups,
      planVisited:       mgr.plan.visited,
      planSales:         mgr.plan.sales,
      planRevenue:       mgr.plan.revenue,
      actLeads:         mgr.actual.leads,
      actConversations: mgr.actual.conversations,
      actSignups:       mgr.actual.signups,
      actVisited:       mgr.actual.visited,
      actSales:         mgr.actual.sales,
      actRevenue:       mgr.actual.revenue,
    })
  }

  const closeKpiEditor = () => {
    setEditingKpi(null)
    setKpiForm(null)
  }

  const saveKpiEditor = async () => {
    if (!editingKpi || !kpiForm) return
    setKpiSaving(true)
    try {
      const mgrName = editingKpi.name
      // 1) Save plan to reportPlans (same doc Reports.jsx uses)
      const plansRef = collection(db, 'reportPlans')
      await setDoc(doc(plansRef, `${monthKey}_${tenantId}_${mgrName}`), {
        monthKey,
        tenantId,
        manager: mgrName,
        leads:         Number(kpiForm.planLeads)         || 0,
        conversations: Number(kpiForm.planConversations) || 0,
        signups:       Number(kpiForm.planSignups)       || 0,
        visited:       Number(kpiForm.planVisited)       || 0,
        sales:         Number(kpiForm.planSales)         || 0,
        revenue:       Number(kpiForm.planRevenue)       || 0,
      })

      // 2) Sync plan revenue → salesPlans (used by Dashboard Sales tab + Leaderboard)
      if (editingKpi.managerId) {
        try {
          await setSalesPlan(editingKpi.managerId, Number(kpiForm.planRevenue) || 0, monthKey)
        } catch (err) {
          console.warn('setSalesPlan failed:', err)
        }
      }

      // 3) Save actuals as an "override" entry in reportDaily
      const dailyRef = collection(db, 'reportDaily')
      await setDoc(doc(dailyRef, `${monthKey}_${tenantId}_${mgrName}_override`), {
        monthKey,
        tenantId,
        manager: mgrName,
        day: 'override',
        leads:         Number(kpiForm.actLeads)         || 0,
        conversations: Number(kpiForm.actConversations) || 0,
        signups:       Number(kpiForm.actSignups)       || 0,
        visited:       Number(kpiForm.actVisited)       || 0,
        sales:         Number(kpiForm.actSales)         || 0,
        revenue:       Number(kpiForm.actRevenue)       || 0,
      })

      closeKpiEditor()
    } catch (err) {
      console.error('Failed to save KPI:', err)
      toast.error(t('finance.kpi_save_failed') || 'Не удалось сохранить показатели')
    }
    setKpiSaving(false)
  }

  const EDIT_METHODS = ['Наличные', 'Терминал', 'Payme', 'Click', 'Uzum', 'Alif', 'Paynet', 'Перечисление', 'Рассрочка (Uzum)', 'Рассрочка (Paylater)', 'Рассрочка (Alif)']

  const openEditPayment = (p) => {
    setEditForm({
      student: p.student || '',
      phone: p.phone || '',
      course: p.course || '',
      amount: p.amount || 0,
      method: p.method || 'Наличные',
      date: p.date || '',
      courseStartDate: p.courseStartDate || '',
      contractNumber: p.contractNumber || '',
      tariff: p.tariff || '',
      discount: p.discount || '',
      learningFormat: p.learningFormat || 'Оффлайн',
      comment: p.comment || '',
      debt: p.debt || 0,
      branch: p.branch || 'tashkent',
      nextPaymentDate: p.nextPaymentDate || '',
      createdBy: p.createdBy || '',
      createdByName: p.createdByName || '',
      managerId: p.managerId || '',
    })
    setEditingPayment(p)
  }

  const saveEditPayment = async () => {
    if (!editingPayment) return
    setEditSaving(true)
    try {
      await updatePayment(editingPayment.id, {
        student: editForm.student,
        phone: editForm.phone,
        course: editForm.course,
        amount: Number(editForm.amount) || 0,
        method: editForm.method,
        date: editForm.date,
        courseStartDate: editForm.courseStartDate,
        contractNumber: editForm.contractNumber,
        tariff: editForm.tariff,
        discount: editForm.discount,
        learningFormat: editForm.learningFormat,
        comment: editForm.comment,
        debt: Number(editForm.debt) || 0,
        branch: editForm.branch,
        nextPaymentDate: editForm.nextPaymentDate,
        createdBy: editForm.createdBy || null,
        createdByName: editForm.createdByName || '',
        managerId: editForm.managerId || null,
      })
      setEditingPayment(null)
    } catch (err) {
      console.error('Failed to update payment:', err)
    }
    setEditSaving(false)
  }

  // Time filter
  const now = new Date()
  const [selectedYear, setSelectedYear] = useState(now.getFullYear())
  const [selectedMonth, setSelectedMonth] = useState(now.getMonth() + 1)
  const monthKey = getMonthKey(selectedYear, selectedMonth)

  // Report data from Firestore
  const [reportPlans, setReportPlans] = useState({})
  const [reportDaily, setReportDaily] = useState({})

  // amoCRM aggregated stats — v1 (leads / wonloss conversion) + v2 (funnel
  // stages including "Назначено" / "Пришли") + calls (incoming + outgoing).
  const [amoStats, setAmoStats] = useState(null)
  const [amoStatsV2, setAmoStatsV2] = useState(null)
  const [amoCalls, setAmoCalls] = useState(null)

  // Live: amoCRM changes (webhook → server → stream) reload the stats below
  const [amoTick, setAmoTick] = useState(0)
  useAmoLive(() => setAmoTick(n => n + 1))

  // Load all three sources in parallel for the active month. Each falls
  // back silently — manager cards stay functional without amoCRM.
  useEffect(() => {
    let cancelled = false
    const daysIn = new Date(selectedYear, selectedMonth, 0).getDate()
    const from = `${monthKey}-01`
    const to = `${monthKey}-${String(daysIn).padStart(2, '0')}`
    Promise.allSettled([
      fetchAmoPerformance({ from, to }),
      fetchAmoPerformanceV2({ month: monthKey }),
      fetchAmoCalls({ from, to }),
    ]).then(([v1, v2, calls]) => {
      if (cancelled) return
      setAmoStats(v1.status === 'fulfilled' && v1.value?.success ? v1.value : null)
      setAmoStatsV2(v2.status === 'fulfilled' && v2.value?.success ? v2.value : null)
      setAmoCalls(calls.status === 'fulfilled' && calls.value?.success ? calls.value : null)
    })
    return () => { cancelled = true }
  }, [monthKey, selectedYear, selectedMonth, amoTick])

  // Resolve the amoCRM user id for a local employee, with priority:
  //   1. explicit amoUserId
  //   2. explicit amoUserName (case-insensitive) → look up id from any
  //      available byUser map
  //   3. employee.name (case-insensitive) → same fallback
  const amoIdForEmployee = (emp) => {
    if (!emp) return null
    if (emp.amoUserId) return String(emp.amoUserId)
    const sourceMaps = [amoStats?.byUser, amoStatsV2?.byUser].filter(Boolean)
    const findByName = (name) => {
      const target = (name || '').trim().toLowerCase()
      if (!target) return null
      for (const m of sourceMaps) {
        const hit = Object.values(m).find(u => (u.userName || '').trim().toLowerCase() === target)
        if (hit) return String(hit.userId)
      }
      return null
    }
    return findByName(emp.amoUserName) || findByName(emp.name)
  }

  // Returns { v1, v2, calls } — any of them may be null when the source
  // didn't load or the employee couldn't be matched.
  const amoForEmployee = (emp) => {
    const uid = amoIdForEmployee(emp)
    if (!uid) return { v1: null, v2: null, calls: null }
    return {
      v1: amoStats?.byUser?.[uid] || null,
      v2: amoStatsV2?.byUser?.[uid] || null,
      calls: amoCalls?.byUser?.[uid] || null,
    }
  }

  // Retry/backoff for the report listeners below. A Firestore onSnapshot
  // that errors (quota throttle, transient unavailable) DIES PERMANENTLY —
  // the SDK never reconnects it on its own. Without a retry these numbers
  // just vanish until a full page refresh ("цифры перестали выходить"). We
  // mirror DataContext: fast backoff for transient errors, a long 5-min
  // wait for resource-exhausted so we don't feed a quota death-spiral.
  const reportRetryDelay = (attempt, err) =>
    err?.code === 'resource-exhausted'
      ? 5 * 60 * 1000
      : Math.min(15000, 1000 * 2 ** attempt)

  // ─── Firestore: Load reportPlans for this month ─────────────────────────
  useEffect(() => {
    let cancelled = false
    let unsub = null
    const subscribe = (attempt = 0) => {
      if (cancelled) return
      const q = query(collection(db, 'reportPlans'), where('monthKey', '==', monthKey), where('tenantId', '==', tenantId))
      unsub = onSnapshot(q, (snap) => {
        attempt = 0
        const p = {}
        snap.docs.forEach(d => {
          const data = d.data()
          p[data.manager] = data
        })
        setReportPlans(p)
      }, (err) => {
        console.error(`reportPlans listener error (retry in ${reportRetryDelay(attempt, err)}ms):`, err)
        setTimeout(() => subscribe(attempt + 1), reportRetryDelay(attempt, err))
      })
    }
    subscribe()
    return () => { cancelled = true; unsub?.() }
  }, [monthKey, tenantId])

  // ─── Firestore: Load reportDaily for this month ─────────────────────────
  // Supports per-manager "override" entries (day='override') that REPLACE
  // the aggregated daily totals for that manager.
  useEffect(() => {
    let cancelled = false
    let unsub = null
    const subscribe = (attempt = 0) => {
      if (cancelled) return
      const q = query(collection(db, 'reportDaily'), where('monthKey', '==', monthKey), where('tenantId', '==', tenantId))
      unsub = onSnapshot(q, (snap) => {
        attempt = 0
        const daily = {}
        const overrides = {}
        snap.docs.forEach(docSnap => {
          const data = docSnap.data()
          const mgr = data.manager
          if (data.day === 'override') {
            overrides[mgr] = {
              leads: data.leads || 0,
              conversations: data.conversations || 0,
              signups: data.signups || 0,
              visited: data.visited || 0,
              sales: data.sales || 0,
              revenue: data.revenue || 0,
            }
            return
          }
          if (!daily[mgr]) daily[mgr] = { leads: 0, conversations: 0, signups: 0, visited: 0, sales: 0, revenue: 0 }
          daily[mgr].leads += data.leads || 0
          daily[mgr].conversations += data.conversations || 0
          daily[mgr].signups += data.signups || 0
          daily[mgr].visited += data.visited || 0
          daily[mgr].sales += data.sales || 0
          daily[mgr].revenue += data.revenue || 0
        })
        const merged = { ...daily }
        Object.keys(overrides).forEach(mgr => {
          merged[mgr] = overrides[mgr]
        })
        setReportDaily(merged)
      }, (err) => {
        console.error(`reportDaily listener error (retry in ${reportRetryDelay(attempt, err)}ms):`, err)
        setTimeout(() => subscribe(attempt + 1), reportRetryDelay(attempt, err))
      })
    }
    subscribe()
    return () => { cancelled = true; unsub?.() }
  }, [monthKey, tenantId])

  // ─── Sales staff for current view ────────────────────────────────────────
  const salesStaff = useMemo(() => {
    let staff = employees.filter(e =>
      (e.role === 'sales' || e.role === 'rop' || e.role === 'branch_director') &&
      e.status !== 'pending' &&
      e.status !== 'rejected' &&
      e.status !== 'fired' &&
      !e.deleted
    )
    if (branchFilter !== 'all') {
      staff = staff.filter(e => sameBranch(e.branch, branchFilter, branches))
    }
    // If user is sales, only show their own data
    if (isSales) {
      staff = staff.filter(e => e.id === user.id)
    }
    // If user is ROP or branch_director, show only their branch
    if ((isRop || isBranchDirector) && user.branch !== 'all') {
      staff = staff.filter(e => sameBranch(e.branch, user.branch, branches))
    }
    return staff
  }, [employees, branchFilter, isSales, isRop, isBranchDirector, user, branches])

  // Resolve which sales-capable employee owns a given payment. Each payment
  // gets exactly one owner so per-card totals can never double-count, but a
  // managerId / createdBy that points at a non-sales account (e.g. the
  // owner created the sale on behalf of a manager and the dropdown stored
  // the owner's id) is skipped so the sale doesn't vanish from every card.
  // Resolution priority: managerId → createdBy → createdByName, and at each
  // step the candidate must be a current sales-capable employee.
  const isSalesCapable = (e) =>
    !!e && (e.role === 'sales' || e.role === 'rop' || e.role === 'branch_director')

  const resolveOwner = (p) => {
    if (p.managerId) {
      const o = employees.find(e => e.managerId === p.managerId && isSalesCapable(e))
      if (o) return o
    }
    if (p.createdBy) {
      const o = employees.find(e => e.id === p.createdBy && isSalesCapable(e))
      if (o) return o
    }
    if (p.createdByName) {
      const o = employees.find(e => e.name === p.createdByName && isSalesCapable(e))
      if (o) return o
    }
    // Final fallback — owner-created sales can carry the owner's id in
    // managerId/createdBy, so look at the linked student record (the
    // student is typically created by the manager who closed the deal).
    if (p.studentId) {
      const stu = getStudentById(p.studentId)
      if (stu) {
        if (stu.createdBy) {
          const o = employees.find(e => e.id === stu.createdBy && isSalesCapable(e))
          if (o) return o
        }
        if (stu.createdByName) {
          const o = employees.find(e => e.name === stu.createdByName && isSalesCapable(e))
          if (o) return o
        }
      }
    }
    return null
  }

  const matchesManager = (p, emp) => {
    if (Array.isArray(p.splits) && p.splits.length >= 2) {
      return p.splits.some(s => s.managerId && s.managerId === emp.managerId)
    }
    const owner = resolveOwner(p)
    return owner ? owner.id === emp.id : false
  }

  // For split payments, this returns just the share that belongs to `emp`.
  // For regular payments, returns the full amount when emp owns it.
  const amountForManager = (p, emp) => {
    if (Array.isArray(p.splits) && p.splits.length >= 2) {
      const share = p.splits.find(s => s.managerId && s.managerId === emp.managerId)
      return share ? Number(share.amount) || 0 : 0
    }
    return matchesManager(p, emp) ? Number(p.amount) || 0 : 0
  }

  // ─── Зачтённые продажи: платёж, которым оплата ученика впервые достигла
  // месячной стоимости курса. Предоплата-бронь после открытого урока и
  // последующие доплаты продажами не считаются (см. utils/countedSales).
  const countedSaleIds = useMemo(() => computeCountedSaleIds(payments), [payments])

  // ─── Build manager KPI data from reports ─────────────────────────────────
  const managerKPIs = useMemo(() => {
    const list = salesStaff.map(emp => {
      const plan = reportPlans[emp.name] || {}
      const actual = reportDaily[emp.name] || {}

      // Plan values
      const planLeads = plan.leads || 0
      const planConversations = plan.conversations || 0
      const planSignups = plan.signups || 0
      const planVisited = plan.visited || 0
      const planSales = plan.sales || 0
      const planRevenue = plan.revenue || 0

      // External KPI values. amoCRM is preferred when available:
      //   - leads ← v1.total (новые заявки в воронке за период)
      //   - calls ← amoCalls.total (входящие + исходящие)
      //   - signups ← v2.trialAssigned (этап «Назначено»)
      //   - visited ← v2.trialAttended (этап «Пришли»)
      // Each metric falls back to the manual reportDaily entry when amo
      // didn't return a value for this employee.
      const amo = amoForEmployee(emp)
      const amoConnected = !!(amo.v1 || amo.v2 || amo.calls)
      const actualLeads = amo.v1 ? Number(amo.v1.total) || 0 : (actual.leads || 0)
      const actualConversations = amo.calls ? Number(amo.calls.total) || 0 : (actual.conversations || 0)
      const actualSignups = amo.v2?.metrics ? Number(amo.v2.metrics.trialAssigned) || 0 : (actual.signups || 0)
      const actualVisited = amo.v2?.metrics ? Number(amo.v2.metrics.trialAttended) || 0 : (actual.visited || 0)

      // Real payments — source of truth for revenue and sales count.
      // No filtering by p.branch here: salesStaff is already restricted to
      // managers in the active branch, and a manager's number is the sum of
      // their sales regardless of which branch the client belongs to (the
      // top KPIs use the same manager-branch attribution). Filtering by
      // sale.branch as well would silently drop cross-branch sales and the
      // card total would no longer match the "Все филиалы" view.
      const managerPayments = payments.filter(p =>
        p.type === 'income' &&
        (p.date || '').startsWith(monthKey) &&
        matchesManager(p, emp)
      )
      // Revenue is summed per share when the payment is split, else full amount.
      // Продажи — только платежи, прошедшие месячный порог (countedSaleIds):
      // брони и доплаты остаются в выручке, но не в счётчике продаж.
      const paymentsRevenue = managerPayments.reduce((s, p) => s + amountForManager(p, emp), 0)
      const actualSales = managerPayments.filter(p => countedSaleIds.has(p.id)).length
      const actualRevenue = paymentsRevenue

      // Conversion «Назначено → Оплата»: how many trial-assigned leads ended
      // up paying. amoCRM v2 gives the per-user trial-assigned count and we
      // already know the manager's actual sales count from payments.
      const convOpenToSale = actualSignups > 0
        ? Math.round((actualSales / actualSignups) * 100)
        : (actualVisited > 0 ? Math.round((actualSales / actualVisited) * 100) : 0)
      const convSignupToVisit = actualSignups > 0 ? Math.round((actualVisited / actualSignups) * 100) : 0

      // Деньги вне зачтённых продаж: брони (до порога) + доплаты (после)
      const doplataPayments = managerPayments.filter(p => !countedSaleIds.has(p.id))
      const expectedDoplata = doplataPayments.reduce((s, p) => s + p.amount, 0)

      // Offline/Online counts from payments
      const offlineCount = managerPayments.filter(p => p.learningFormat === 'Оффлайн').length
      const onlineCount = managerPayments.filter(p => p.learningFormat === 'Онлайн').length

      // Plan deviation
      const deviation = actualRevenue - planRevenue

      return {
        ...emp,
        plan: {
          leads: planLeads,
          conversations: planConversations,
          signups: planSignups,
          visited: planVisited,
          sales: planSales,
          revenue: planRevenue,
        },
        actual: {
          leads: actualLeads,
          conversations: actualConversations,
          signups: actualSignups,
          visited: actualVisited,
          sales: actualSales,
          revenue: actualRevenue,
        },
        convOpenToSale,
        convSignupToVisit,
        expectedDoplata,
        offlineCount,
        onlineCount,
        offlineSales: offlineCount,
        onlineSales: onlineCount,
        deviation,
        achievedPct: planRevenue > 0 ? Math.round((actualRevenue / planRevenue) * 100) : 0,
        hasPlan: planRevenue > 0,
        hasActivity: actualRevenue > 0 || actualSales > 0 || (actualLeads || 0) > 0,
        amoConnected,
      }
    })
    // Sort: active managers first (by % achievement desc), then inactive/no-plan at the bottom
    return list.sort((a, b) => {
      const aActive = a.hasPlan || a.hasActivity
      const bActive = b.hasPlan || b.hasActivity
      if (aActive !== bActive) return aActive ? -1 : 1
      // Both active: higher revenue first
      return b.actual.revenue - a.actual.revenue
    })
  }, [salesStaff, reportPlans, reportDaily, payments, monthKey, branchFilter, amoStats, amoStatsV2, amoCalls, countedSaleIds])

  // ─── Team totals ─────────────────────────────────────────────────────────
  const teamTotals = useMemo(() => {
    return managerKPIs.reduce((acc, m) => ({
      planRevenue: acc.planRevenue + m.plan.revenue,
      actualRevenue: acc.actualRevenue + m.actual.revenue,
      planSales: acc.planSales + m.plan.sales,
      actualSales: acc.actualSales + m.actual.sales,
      planVisited: acc.planVisited + m.plan.visited,
      actualVisited: acc.actualVisited + m.actual.visited,
      totalDoplata: acc.totalDoplata + m.expectedDoplata,
      offlineCount: acc.offlineCount + m.offlineCount,
      onlineCount: acc.onlineCount + m.onlineCount,
    }), {
      planRevenue: 0, actualRevenue: 0, planSales: 0, actualSales: 0,
      planVisited: 0, actualVisited: 0, totalDoplata: 0, offlineCount: 0, onlineCount: 0,
    })
  }, [managerKPIs])

  // ─── Real revenue from actual payments (source of truth) ─────────────────
  // Attribution follows the same rule as the manager cards: a sale belongs to
  // the manager who closed it, and that manager's branch determines which
  // branch total the sale rolls up into. So a Tashkent manager closing a
  // Samarkand client still counts toward Tashkent's revenue, matching what
  // the per-manager cards show on screen.
  const matchesManagerBranch = (p, branchId) => {
    if (Array.isArray(p.splits) && p.splits.length >= 2) {
      return p.splits.some(s => {
        const e = employees.find(x => x.managerId === s.managerId)
        return sameBranch(e?.branch, branchId, branches)
      })
    }
    const owner = resolveOwner(p)
    if (owner?.branch && owner.branch !== 'all') return sameBranch(owner.branch, branchId, branches)
    return sameBranch(p.branch, branchId, branches)
  }
  // Per-branch share of a payment — splits are credited per their share.
  const amountForBranch = (p, branchId) => {
    if (Array.isArray(p.splits) && p.splits.length >= 2) {
      return p.splits.reduce((s, sp) => {
        const e = employees.find(x => x.managerId === sp.managerId)
        return sameBranch(e?.branch, branchId, branches) ? s + (Number(sp.amount) || 0) : s
      }, 0)
    }
    return Number(p.amount) || 0
  }

  const realRevenueData = useMemo(() => {
    let filtered = payments.filter(p => p.type === 'income' && (p.date || '').startsWith(monthKey))
    if (branchFilter !== 'all') filtered = filtered.filter(p => matchesManagerBranch(p, branchFilter))
    if (isSales && user?.managerId) {
      filtered = filtered.filter(p =>
        p.managerId === user.managerId ||
        (Array.isArray(p.splits) && p.splits.some(s => s.managerId === user.managerId))
      )
    }
    if ((isRop || isBranchDirector) && user.branch !== 'all') {
      filtered = filtered.filter(p => matchesManagerBranch(p, user.branch))
    }
    const revenue = filtered.reduce((sum, p) => {
      if (branchFilter !== 'all') return sum + amountForBranch(p, branchFilter)
      if ((isRop || isBranchDirector) && user.branch !== 'all') return sum + amountForBranch(p, user.branch)
      return sum + (p.amount || 0)
    }, 0)
    // Продажи — только платежи, прошедшие месячный порог; брони и доплаты
    // остаются в revenue и попадают в отдельную сумму doplata.
    const salesCount = filtered.filter(p => countedSaleIds.has(p.id)).length
    const doplata = filtered.filter(p => !countedSaleIds.has(p.id)).reduce((s, p) => s + p.amount, 0)
    const offlineCount = filtered.filter(p => p.learningFormat === 'Оффлайн').length
    const onlineCount = filtered.filter(p => p.learningFormat === 'Онлайн').length
    return { revenue, salesCount, doplata, offlineCount, onlineCount }
  }, [payments, monthKey, branchFilter, isSales, isRop, isBranchDirector, user, employees, branches, countedSaleIds])

  // ─── Pending doplata list (students with remaining debt + next payment date) ─
  const pendingDoplataList = useMemo(() => {
    return students
      .filter(s => {
        if (branchFilter !== 'all' && !sameBranch(s.branch, branchFilter, branches)) return false
        // ROP / branch director: only their own branch
        if ((isRop || isBranchDirector) && user?.branch !== 'all' && !sameBranch(s.branch, user?.branch, branches)) return false
        const price = s.totalCoursePrice || 0
        if (price <= 0 || isTerminated(s)) return false
        const paid = getStudentIncome(s.id)
          .reduce((sum, p) => sum + (p.amount || 0), 0)
        return paid > 0 && paid < price
      })
      .map(s => {
        const studentPays = [...getStudentIncome(s.id)]
          .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
        const totalPaid = studentPays.reduce((sum, p) => sum + (p.amount || 0), 0)
        const debt = (s.totalCoursePrice || 0) - totalPaid
        const nextPaymentDate = s.nextPaymentDate || studentPays[0]?.nextPaymentDate || ''
        const daysUntil = nextPaymentDate ? Math.ceil((new Date(nextPaymentDate) - new Date()) / (1000 * 60 * 60 * 24)) : 999
        const lastPayDate = studentPays[0]?.date || ''
        const manager = studentPays[0]?.createdByName || ''
        // Responsible manager: managerId (or creator) of the latest payment —
        // same attribution rule as the cron alerts and SalesInsights
        const responsibleManagerId = studentPays[0]?.managerId || null
        const responsibleCreatorId = studentPays[0]?.createdBy || null
        return { ...s, debt, totalPaid, nextPaymentDate, daysUntil, lastPayDate, manager, trancheCount: studentPays.length, responsibleManagerId, responsibleCreatorId }
      })
      // Sales reps only see THEIR OWN expected installments
      .filter(s => {
        if (!isSales) return true
        return collectsFrom(s, user) ?? ((user?.managerId && s.responsibleManagerId === user.managerId) ||
               (user?.id && s.responsibleCreatorId === user.id))
      })
      .sort((a, b) => a.daysUntil - b.daysUntil)
  }, [students, payments, branchFilter, isSales, isRop, isBranchDirector, user, branches])

  // ─── Month navigation ──────────────────────────────────────────────────
  const prevMonth = () => {
    if (selectedMonth === 1) { setSelectedYear(y => y - 1); setSelectedMonth(12) }
    else setSelectedMonth(m => m - 1)
  }
  const nextMonth = () => {
    if (selectedMonth === 12) { setSelectedYear(y => y + 1); setSelectedMonth(1) }
    else setSelectedMonth(m => m + 1)
  }

  // ─── Open payment modal ─────────────────────────────────────────────────
  const openNewSale = () => { setPaymentType('new'); setPaymentModal(true) }
  const openDoplata = () => { setPaymentType('doplata'); setPaymentModal(true) }

  // ─── Filtered recent transactions ───────────────────────────────────────
  // Management roles (admin/owner/rop/branch_director) see EVERY sale for
  // their scope; sales-only users still get a short preview.
  const filteredTransactions = useMemo(() => {
    if (!canSeeSalesList) return []
    let filtered = payments.filter(p => p.type === 'income' && (p.date || '').startsWith(monthKey))
    if (branchFilter !== 'all') filtered = filtered.filter(p => sameBranch(p.branch, branchFilter, branches))
    if (isSales && user?.managerId) filtered = filtered.filter(p => p.managerId === user.managerId)
    if ((isRop || isBranchDirector) && user.branch !== 'all') {
      filtered = filtered.filter(p => sameBranch(p.branch, user.branch, branches))
    }
    return filtered.sort((a, b) => (b.date || '').localeCompare(a.date || ''))
  }, [payments, monthKey, branchFilter, isSales, isRop, isBranchDirector, user, canSeeSalesList, branches])

  // Income of the selected month by payment method (same scope as the sales list)
  const methodStats = useMemo(() => {
    const byMethod = {}
    filteredTransactions.forEach(p => {
      const m = p.method || 'Не указан'
      if (!byMethod[m]) byMethod[m] = { count: 0, sum: 0 }
      byMethod[m].count++
      byMethod[m].sum += Number(p.amount) || 0
    })
    const rows = Object.entries(byMethod).sort(([, a], [, b]) => b.sum - a.sum)
    return {
      rows,
      total: rows.reduce((s, [, v]) => s + v.sum, 0),
      max: Math.max(1, ...rows.map(([, v]) => v.sum)),
    }
  }, [filteredTransactions])

  const recentTransactions = useMemo(
    () => (isSales ? filteredTransactions.slice(0, 10) : filteredTransactions),
    [filteredTransactions, isSales]
  )

  // ─── Date math helpers for export presets ──────────────────────────────
  const toISO = (d) => {
    const y = d.getFullYear()
    const m = String(d.getMonth() + 1).padStart(2, '0')
    const day = String(d.getDate()).padStart(2, '0')
    return `${y}-${m}-${day}`
  }
  const computePreset = (preset) => {
    const now = new Date()
    const y = now.getFullYear(), m = now.getMonth()
    switch (preset) {
      case 'this_month':
        return { from: toISO(new Date(y, m, 1)), to: toISO(new Date(y, m + 1, 0)) }
      case 'last_month':
        return { from: toISO(new Date(y, m - 1, 1)), to: toISO(new Date(y, m, 0)) }
      case 'this_week': {
        const dow = (now.getDay() + 6) % 7 // Mon=0
        const monday = new Date(y, m, now.getDate() - dow)
        return { from: toISO(monday), to: toISO(now) }
      }
      case 'last_week': {
        const dow = (now.getDay() + 6) % 7
        const lastSun = new Date(y, m, now.getDate() - dow - 1)
        const lastMon = new Date(y, m, now.getDate() - dow - 7)
        return { from: toISO(lastMon), to: toISO(lastSun) }
      }
      case 'this_year':
        return { from: toISO(new Date(y, 0, 1)), to: toISO(new Date(y, 11, 31)) }
      case 'all':
        return { from: '', to: '' }
      default:
        return { from: '', to: '' }
    }
  }

  const openExportModal = () => {
    const range = computePreset('this_month')
    setExportFrom(range.from)
    setExportTo(range.to)
    setExportPreset('this_month')
    setExportOpen(true)
  }

  const applyExportPreset = (preset) => {
    setExportPreset(preset)
    const range = computePreset(preset)
    setExportFrom(range.from)
    setExportTo(range.to)
  }

  // Resolve the list of sales to export based on the modal's period inputs.
  // Sales reps still only get their own sales (matches list filter).
  const buildExportableSales = () => {
    let list = payments.filter(p => p.type === 'income')
    if (exportFrom) list = list.filter(p => (p.date || '') >= exportFrom)
    if (exportTo) list = list.filter(p => (p.date || '') <= exportTo)
    if (branchFilter !== 'all') list = list.filter(p => sameBranch(p.branch, branchFilter, branches))
    if (isSales && user?.managerId) {
      list = list.filter(p =>
        p.managerId === user.managerId ||
        (Array.isArray(p.splits) && p.splits.some(s => s.managerId === user.managerId))
      )
    }
    if ((isRop || isBranchDirector) && user.branch !== 'all') {
      list = list.filter(p => sameBranch(p.branch, user.branch, branches))
    }
    return list.sort((a, b) => (b.date || '').localeCompare(a.date || ''))
  }

  // Build the sheet rows (headers, data, totals) used by both formats.
  const buildExportTable = (list) => {
    const branchName = (id) => branches.find(b => b.id === id)?.name || id || ''
    // Тип платежа: зачтённая продажа / бронь (первый транш до месячного
    // порога) / доплата — чтобы выгрузка объясняла счётчик продаж.
    // Платёж, прошедший порог, но без подписанного договора, — «ждёт договор».
    const payKind = (p) => countedSaleIds.has(p.id)
      ? 'Продажа'
      : p.awaitingContract ? 'Продажа (ждёт подписи договора)'
      : ((p.trancheNumber || 1) <= 1 ? 'Бронь' : 'Доплата')
    const headers = [
      'Дата', 'Клиент', 'Телефон', 'Курс', 'Группа', 'Филиал',
      'Сумма', 'Метод', 'Тип', 'Транш', 'Долг', 'Стоимость курса',
      'Менеджер', '№ договора', 'Формат',
    ]
    const rows = list.map(p => [
      p.date || '',
      p.student || '',
      p.phone || '',
      p.course || '',
      p.group || '',
      branchName(p.branch),
      Number(p.amount) || 0,
      p.method || '',
      payKind(p),
      p.trancheNumber || 1,
      Number(p.debt) || 0,
      Number(p.totalCoursePrice) || 0,
      p.createdByName || '',
      p.contractNumber || '',
      p.learningFormat || '',
    ])
    const totalAmount = list.reduce((s, p) => s + (Number(p.amount) || 0), 0)
    const totalsLabel = t('finance.export_totals_label') || 'ИТОГО'
    const totalsRow = [
      `${totalsLabel} (${list.length})`,
      '', '', '', '', '', totalAmount, '', '', '', '', '', '', '', '',
    ]
    return { headers, rows, totalsRow, totalAmount }
  }

  // Compose a human-readable filename suffix from the chosen period.
  const periodSuffix = () => {
    if (exportPreset === 'all') return 'all-time'
    if (!exportFrom && !exportTo) return 'all-time'
    if (exportFrom === exportTo) return exportFrom
    return `${exportFrom || '...'}_${exportTo || '...'}`
  }

  const runExport = async () => {
    const list = buildExportableSales()
    if (list.length === 0) {
      toast.error(t('finance.no_sales_period') || 'Нет продаж за период')
      return
    }
    const { headers, rows, totalsRow, totalAmount } = buildExportTable(list)
    const ownerTag = isSales ? `_${(user?.name || 'manager').replace(/\s+/g, '-')}` : ''
    const baseName = `sales${ownerTag}_${periodSuffix()}`

    if (exportFormat === 'xlsx') {
      // The spreadsheet library is big — loaded only when someone exports
      let XLSX
      try {
        XLSX = await import('xlsx')
      } catch {
        toast.error('Не удалось загрузить модуль экспорта. Проверьте интернет и попробуйте ещё раз.')
        return
      }
      const aoa = [headers, ...rows, totalsRow]
      const ws = XLSX.utils.aoa_to_sheet(aoa)
      ws['!cols'] = [
        { wch: 11 }, { wch: 24 }, { wch: 16 }, { wch: 18 }, { wch: 14 },
        { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 9 }, { wch: 7 },
        { wch: 12 }, { wch: 16 }, { wch: 20 }, { wch: 14 }, { wch: 10 },
      ]
      const wb = XLSX.utils.book_new()
      XLSX.utils.book_append_sheet(wb, ws, 'Продажи')
      XLSX.writeFile(wb, `${baseName}.xlsx`)
    } else {
      const escape = (v) => {
        const s = v == null ? '' : String(v)
        return s.includes(';') || s.includes('"') || s.includes('\n')
          ? `"${s.replace(/"/g, '""')}"`
          : s
      }
      const csvLines = [
        headers.map(escape).join(';'),
        ...rows.map(r => r.map(escape).join(';')),
        totalsRow.map(escape).join(';'),
      ]
      const csv = '﻿' + csvLines.join('\n')
      const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' })
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = `${baseName}.csv`
      link.click()
      URL.revokeObjectURL(link.href)
    }

    const fmtSum = Number(totalAmount).toLocaleString('ru-RU').replace(/,/g, ' ')
    toast.success(`${list.length} ${t('finance.export_toast_sales') || 'продаж'} • ${fmtSum} ${t('finance.fmt_sum') || 'сум'}`)
    setExportOpen(false)
  }

  // Status helpers
  const statusColor = (pct) => {
    if (pct >= 100) return 'text-emerald-600'
    if (pct >= 70) return 'text-amber-600'
    return 'text-red-500'
  }
  const statusBg = (pct) => {
    if (pct >= 100) return 'bg-emerald-50 border-emerald-200'
    if (pct >= 70) return 'bg-amber-50 border-amber-200'
    return 'bg-red-50 border-red-200'
  }
  const progressBg = (pct) => {
    if (pct >= 100) return 'bg-emerald-500'
    if (pct >= 70) return 'bg-amber-500'
    return 'bg-red-500'
  }

  return (
    <div className="space-y-6">
      {/* ─── Header ─────────────────────────────────────────────────────── */}
      <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
        <div className="min-w-0">
          <h2 className="text-xl md:text-2xl font-bold text-slate-900 flex items-center gap-2">
            <DollarSign className="text-blue-600" size={24} />
            {t('finance.title')}
          </h2>
          <p className="text-sm md:text-base text-slate-500 mt-1">
            {isSales ? t('finance.subtitle_sales') : t('finance.subtitle_admin')}
          </p>
        </div>
        {/* Phones: «Новая продажа» and «Доплата» share the row, «Отчёты» shrinks to an icon */}
        <div className="flex items-center gap-2 md:flex-wrap">
          {/* Action buttons */}
          {canPayments && canSeeSalesList && (
            <>
              <button onClick={openNewSale}
                className="flex-1 md:flex-none justify-center whitespace-nowrap bg-emerald-600 text-white px-4 py-2.5 md:py-2 rounded-xl text-sm font-medium hover:bg-emerald-700 transition-colors shadow-lg shadow-emerald-500/25 flex items-center gap-2">
                <Plus size={16} /> {t('finance.btn_new_sale')}
              </button>
              <button onClick={openDoplata}
                className="flex-1 md:flex-none justify-center whitespace-nowrap bg-blue-600 text-white px-4 py-2.5 md:py-2 rounded-xl text-sm font-medium hover:bg-blue-700 transition-colors shadow-lg shadow-blue-500/25 flex items-center gap-2">
                <CreditCard size={16} /> {t('finance.btn_doplata')}
              </button>
            </>
          )}
          <button onClick={() => navigate('/reports')}
            title={t('finance.btn_reports')} aria-label={t('finance.btn_reports')}
            className={`bg-slate-100 text-slate-700 px-3 md:px-4 py-2.5 md:py-2 rounded-xl text-sm font-medium hover:bg-slate-200 transition-colors flex items-center justify-center gap-2 ${canPayments && canSeeSalesList ? 'shrink-0' : 'w-full md:w-auto'}`}>
            <FileBarChart size={16} />
            <span className={canPayments && canSeeSalesList ? 'hidden md:inline' : ''}>{t('finance.btn_reports')}</span>
          </button>
        </div>
      </div>

      {/* ─── Filters Row ────────────────────────────────────────────────── */}
      <div className="flex items-center gap-2 md:gap-3 md:flex-wrap">
        {/* Month Selector */}
        <div className="flex items-center gap-1 md:gap-2 glass-card rounded-xl px-1.5 md:px-3 py-1 md:py-2 shrink-0">
          <CalendarDays size={16} className="text-slate-400 hidden md:block" />
          <button onClick={prevMonth} aria-label="Предыдущий месяц" className="p-1.5 md:p-1 hover:bg-slate-100 rounded-lg transition-colors">
            <ChevronLeft size={16} />
          </button>
          <span className="text-sm font-semibold text-slate-700 min-w-[104px] md:min-w-[120px] text-center whitespace-nowrap">
            {MONTH_NAMES[selectedMonth - 1]} {selectedYear}
          </span>
          <button onClick={nextMonth} aria-label="Следующий месяц" className="p-1.5 md:p-1 hover:bg-slate-100 rounded-lg transition-colors">
            <ChevronRight size={16} />
          </button>
        </div>

        {/* Branch filter (admin/owner only) */}
        {(isAdmin || user?.branch === 'all') && (
          <div className="flex items-center gap-2 glass-card rounded-xl px-3 py-2 min-w-0 flex-1 md:flex-none">
            <Filter size={16} className="text-slate-400 shrink-0" />
            <select value={branchFilter} onChange={(e) => setBranchFilter(e.target.value)}
              className="bg-transparent text-sm font-medium text-slate-700 outline-none cursor-pointer min-w-0 w-full md:w-auto truncate">
              <option value="all">{t('finance.filter_all_branches')}</option>
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
        )}
      </div>

      {/* ─── Page tabs ──────────────────────────────────────────────────── */}
      <div className="flex items-center gap-1 glass-card rounded-xl p-1 w-full md:w-fit overflow-x-auto no-scrollbar">
        {[
          ['overview', 'Обзор'],
          ['debts', 'Доплаты и долги'],
          ...(isAdmin ? [['analytics', 'Аналитика']] : []),
        ].map(([key, label]) => (
          <button key={key} onClick={() => setPageTab(key)}
            className={`flex-1 md:flex-none whitespace-nowrap px-3 md:px-4 py-2 text-sm font-medium rounded-lg transition-colors ${
              pageTab === key
                ? 'bg-blue-600 text-white shadow-sm'
                : 'text-slate-600 hover:bg-slate-100'
            }`}>
            {label}
          </button>
        ))}
      </div>

      {/* ─── Team Summary KPIs ──────────────────────────────────────────── */}
      {pageTab === 'overview' && !isSales && (
        <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-5 gap-3">
          <div className="glass-card rounded-2xl p-4">
            <div className="flex items-center gap-2 mb-2">
              <div className="p-1.5 bg-blue-50 rounded-lg"><Target size={16} className="text-blue-600" /></div>
              <span className="text-xs text-slate-500">{t('finance.plan_revenue')}</span>
            </div>
            <p className="text-lg font-bold text-slate-900">{formatRevenue(teamTotals.planRevenue)}</p>
            <p className="text-xs text-slate-400">{t('finance.sum')}</p>
          </div>
          <div onClick={() => setShowRevenueDetail(true)}
            className="glass-card rounded-2xl p-4 ring-2 ring-emerald-200 bg-gradient-to-br from-emerald-50/60 to-transparent relative overflow-hidden cursor-pointer hover:shadow-md hover:-translate-y-0.5 transition-all">
            <div className="flex items-center gap-2 mb-2">
              <div className="p-1.5 bg-emerald-100 rounded-lg"><TrendingUp size={16} className="text-emerald-600" /></div>
              <span className="text-xs font-medium text-emerald-700">{t('finance.fact_revenue')}</span>
            </div>
            <p className="text-2xl font-extrabold text-emerald-600 leading-none">{formatRevenue(realRevenueData.revenue)}</p>
            <div className="flex items-center gap-2 mt-1.5">
              <div className="flex-1 h-1.5 bg-emerald-100 rounded-full overflow-hidden">
                <div className="h-full bg-emerald-500 rounded-full transition-all"
                  style={{ width: `${teamTotals.planRevenue > 0 ? Math.min(Math.round(realRevenueData.revenue / teamTotals.planRevenue * 100), 100) : 0}%` }} />
              </div>
              <span className={`text-xs font-bold ${teamTotals.planRevenue > 0
                ? statusColor(Math.round(realRevenueData.revenue / teamTotals.planRevenue * 100))
                : 'text-slate-400'}`}>
                {teamTotals.planRevenue > 0 ? `${Math.round(realRevenueData.revenue / teamTotals.planRevenue * 100)}%` : '—'}
              </span>
            </div>
            <p className="text-[10px] text-emerald-500/70 mt-1">нажмите для деталей</p>
          </div>
          <div onClick={() => setShowRevenueDetail(true)}
            className="glass-card rounded-2xl p-4 cursor-pointer hover:shadow-md hover:-translate-y-0.5 transition-all">
            <div className="flex items-center gap-2 mb-2">
              <div className="p-1.5 bg-purple-50 rounded-lg"><ShoppingCart size={16} className="text-purple-600" /></div>
              <span className="text-xs text-slate-500">{t('finance.sales_label')}</span>
            </div>
            <p className="text-lg font-bold text-slate-900">{realRevenueData.salesCount} <span className="text-sm text-slate-400">/ {teamTotals.planSales}</span></p>
            <p className="text-[10px] text-slate-400 mt-0.5">нажмите для деталей</p>
          </div>
          <div className="glass-card rounded-2xl p-4 cursor-pointer hover:shadow-md hover:-translate-y-0.5 transition-all" onClick={() => setPageTab('debts')}>
            <div className="flex items-center gap-2 mb-2">
              <div className="p-1.5 bg-amber-50 rounded-lg"><CreditCard size={16} className="text-amber-600" /></div>
              <span className="text-xs text-slate-500">{isSales ? 'Мои ожидаемые доплаты' : t('finance.expected_doplata')}</span>
            </div>
            <p className="text-lg font-bold text-amber-600">{formatRevenue(pendingDoplataList.reduce((s, d) => s + d.debt, 0))}</p>
            <p className="text-[10px] text-amber-500 mt-0.5">{pendingDoplataList.length} {isSales ? 'ваших учеников' : 'учеников'} · нажмите для подробностей</p>
          </div>
          <div className="glass-card rounded-2xl p-4">
            <div className="flex items-center gap-2 mb-2">
              <div className="p-1.5 bg-cyan-50 rounded-lg"><Users size={16} className="text-cyan-600" /></div>
              <span className="text-xs text-slate-500">{t('finance.visitors')}</span>
            </div>
            <p className="text-lg font-bold text-slate-900">
              <span className="text-cyan-600">{realRevenueData.offlineCount}</span>
              <span className="text-xs text-slate-400 mx-1">{t('finance.off')}</span>
              <span className="text-blue-600">{realRevenueData.onlineCount}</span>
              <span className="text-xs text-slate-400 ml-1">{t('finance.onl')}</span>
            </p>
          </div>
        </div>
      )}

      {/* ─── Role-aware sales insights (manager / ROP / owner) ──────────── */}
      {pageTab === 'overview' && <SalesInsights show={['my', 'team']} />}

      {/* ─── Manager KPI Cards ──────────────────────────────────────────── */}
      {/* ─── Revenue forecast (expected doplata cash-in) ─────────────────── */}
      {pageTab === 'debts' && (isAdmin || isRop || isBranchDirector) && (() => {
        const today = new Date()
        const horizon = (days) => {
          const d = new Date(today)
          d.setDate(d.getDate() + days)
          return d
        }
        const h30 = horizon(30), h60 = horizon(60), h90 = horizon(90)
        let e30 = 0, e60 = 0, e90 = 0, noDate = 0
        const monthBuckets = {}
        for (const s of pendingDoplataList) {
          if (!s.nextPaymentDate) { noDate += s.debt; continue }
          const d = new Date(s.nextPaymentDate)
          // Overdue debts are collectible "now" → count into every horizon
          if (d <= h30) e30 += s.debt
          if (d <= h60) e60 += s.debt
          if (d <= h90) e90 += s.debt
          const mk = s.nextPaymentDate.slice(0, 7)
          monthBuckets[mk] = (monthBuckets[mk] || 0) + s.debt
        }
        const bucketEntries = Object.entries(monthBuckets).sort(([a], [b]) => a.localeCompare(b)).slice(0, 5)
        const maxBucket = Math.max(1, ...bucketEntries.map(([, v]) => v))
        const monthLabel = (mk) => {
          const [y, m] = mk.split('-')
          return `${MONTH_NAMES[Number(m) - 1]?.slice(0, 3) || m} ${y.slice(2)}`
        }
        return (
          <div className="glass-card rounded-2xl p-4 md:p-6">
            <h3 className="text-base md:text-lg font-semibold text-slate-900 mb-4 flex items-center gap-2">
              <TrendingUp size={20} className="text-cyan-600 shrink-0" />
              Прогноз выручки — ожидаемые доплаты
            </h3>
            <div className="grid grid-cols-3 gap-2 md:gap-4 mb-5">
              {[
                ['30 дней', e30], ['60 дней', e60], ['90 дней', e90],
              ].map(([label, val]) => (
                <div key={label} className="bg-cyan-50/60 border border-cyan-100 rounded-xl p-2.5 md:p-4 text-center min-w-0">
                  <p className="text-[11px] md:text-xs text-slate-500 mb-1"><span className="hidden md:inline">Ближайшие </span>{label}</p>
                  <p className="text-sm md:text-xl font-bold text-cyan-700 leading-tight">{formatRevenue(val)}<span className="hidden md:inline"> сум</span></p>
                </div>
              ))}
            </div>
            {bucketEntries.length > 0 && (
              <div className="space-y-2">
                {bucketEntries.map(([mk, val]) => (
                  <div key={mk} className="flex items-center gap-3">
                    <span className="w-12 md:w-16 text-xs text-slate-500 text-right flex-shrink-0">{monthLabel(mk)}</span>
                    <div className="flex-1 h-6 bg-slate-100 rounded-lg overflow-hidden">
                      <div className="h-full bg-gradient-to-r from-cyan-400 to-blue-500 rounded-lg transition-all"
                        style={{ width: `${Math.max(3, (val / maxBucket) * 100)}%` }} />
                    </div>
                    <span className="w-16 md:w-24 text-xs font-semibold text-slate-700 tabular-nums flex-shrink-0">{formatRevenue(val)}</span>
                  </div>
                ))}
                {noDate > 0 && (
                  <p className="text-xs text-slate-400 pt-1">
                    + {formatRevenue(noDate)} сум без назначенной даты платежа
                  </p>
                )}
              </div>
            )}
          </div>
        )
      })()}

      {pageTab === 'overview' && canSeeSalesList && (
      <div className="space-y-4">
        <h3 className="text-lg font-semibold text-slate-900 flex items-center gap-2">
          <BarChart3 size={20} className="text-blue-600" />
          {isSales ? t('finance.your_metrics') : t('finance.manager_metrics')}
        </h3>

        {managerKPIs.length === 0 && (
          <div className="glass-card rounded-2xl p-8 text-center text-slate-400">
            <Users size={40} className="mx-auto mb-3 opacity-50" />
            <p>{t('finance.no_managers')}</p>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {managerKPIs.filter(m => m.hasPlan || m.hasActivity).map(mgr => {
            const pct = mgr.achievedPct
            const isCurrentUser = mgr.id === user?.id
            // Status accent color for the left bar
            const accent = !mgr.hasPlan ? 'bg-slate-300' : pct >= 100 ? 'bg-emerald-500' : pct >= 70 ? 'bg-amber-500' : 'bg-red-500'
            return (
              <div key={mgr.id}
                onClick={() => openKpiEditor(mgr)}
                className={`glass-card rounded-2xl border transition-all group relative cursor-pointer hover:shadow-md hover:-translate-y-0.5 overflow-hidden ${
                  isCurrentUser ? 'border-blue-300 ring-2 ring-blue-100' : 'border-transparent hover:border-slate-200'
                }`}>
                {/* Status accent bar */}
                <div className={`absolute left-0 top-0 bottom-0 w-1.5 ${accent}`} />

                <div className="p-4 pl-5 md:p-5 md:pl-6">
                  <div className="hidden md:block absolute top-3 right-3 opacity-0 group-hover:opacity-100 transition-opacity pointer-events-none">
                    <div className="flex items-center gap-1 text-[10px] font-medium text-slate-500 bg-white/90 backdrop-blur-sm px-2 py-1 rounded-lg shadow-sm border border-slate-200">
                      <Eye size={10} />
                      Продажи
                    </div>
                  </div>
                  {/* Header — name + dominant % */}
                  <div className="flex items-center justify-between mb-3 md:mb-4">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className={`w-10 h-10 rounded-full flex items-center justify-center text-white font-bold text-sm flex-shrink-0 ${
                        mgr.role === 'rop' ? 'bg-teal-600' : mgr.role === 'branch_director' ? 'bg-indigo-600' : 'bg-emerald-600'
                      }`}>
                        {mgr.avatar || mgr.name?.charAt(0)}
                      </div>
                      <div className="min-w-0">
                        <h4 className="font-semibold text-slate-900 text-sm flex items-center gap-1.5 truncate">
                          {mgr.name} {isCurrentUser && <span className="text-xs text-blue-500">{t('finance.you')}</span>}
                          {mgr.amoConnected && (
                            <span title="Заявки и конверсия из amoCRM"
                              className="text-[9px] font-bold uppercase tracking-wide px-1.5 py-0.5 rounded bg-violet-50 text-violet-600 border border-violet-200">
                              amo
                            </span>
                          )}
                        </h4>
                        <p className="text-xs text-slate-500 truncate">
                          {mgr.role === 'rop' ? t('finance.rop') : mgr.role === 'branch_director' ? 'Руководитель филиала' : t('finance.manager')} · {mgr.branch === 'all' ? t('finance.all_branches') : (branches.find(b => b.id === mgr.branch)?.name || mgr.branch)}
                        </p>
                      </div>
                    </div>
                    {/* Dominant achievement % */}
                    <div className="text-right flex-shrink-0 ml-2">
                      {mgr.hasPlan ? (
                        <>
                          <p className={`text-2xl md:text-3xl font-extrabold leading-none ${statusColor(pct)}`}>{pct}<span className="text-base md:text-lg">%</span></p>
                          <p className="text-[10px] text-slate-400 mt-0.5">{t('finance.plan')}</p>
                        </>
                      ) : (
                        <span className="text-[10px] text-slate-400 bg-slate-50 px-2 py-1 rounded-lg">план не задан</span>
                      )}
                    </div>
                  </div>

                  {/* Progress bar */}
                  <div className="mb-3 md:mb-4">
                    <div className="flex justify-between text-xs text-slate-500 mb-1">
                      <span className="font-medium text-slate-700">{formatRevenue(mgr.actual.revenue)}</span>
                      <span>{t('finance.plan')} {formatRevenue(mgr.plan.revenue)}</span>
                    </div>
                    <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                      <div className={`h-full rounded-full transition-all duration-500 ${progressBg(pct)}`}
                        style={{ width: `${Math.min(pct, 100)}%` }} />
                    </div>
                    {mgr.hasPlan && (
                      <div className="flex justify-between text-xs mt-1">
                        <span className={`font-semibold ${mgr.deviation >= 0 ? 'text-emerald-600' : 'text-red-500'}`}>
                          {t('finance.deviation')} {mgr.deviation >= 0 ? '+' : ''}{formatRevenue(mgr.deviation)}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* KPI Grid — secondary metrics, dimmed */}
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <Percent size={11} className="text-purple-400" />
                        <span className="text-[10px] text-slate-400">{t('finance.conv_ou_sale')}</span>
                      </div>
                      <p className="text-sm font-bold text-purple-600">{mgr.convOpenToSale}%</p>
                    </div>
                    <div className="bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <CreditCard size={11} className="text-amber-400" />
                        <span className="text-[10px] text-slate-400 truncate">{t('finance.expected_doplata_short')}</span>
                      </div>
                      <p className="text-sm font-bold text-amber-600">{formatRevenue(mgr.expectedDoplata)}</p>
                    </div>
                    <div className="bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <ShoppingCart size={11} className="text-emerald-400" />
                        <span className="text-[10px] text-slate-400">{t('finance.sales_short')}</span>
                      </div>
                      <p className="text-sm font-bold text-emerald-600">
                        {mgr.actual.sales} <span className="text-xs text-slate-400">/ {mgr.plan.sales}</span>
                      </p>
                    </div>
                    <div className="hidden sm:block bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <UserCheck size={11} className="text-cyan-400" />
                        <span className="text-[10px] text-slate-400">{t('finance.visited_off')}</span>
                      </div>
                      <p className="text-sm font-bold text-cyan-600">{mgr.actual.visited}</p>
                    </div>
                    <div className="hidden sm:block bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <Users size={11} className="text-blue-400" />
                        <span className="text-[10px] text-slate-400">{t('finance.sales_off')}</span>
                      </div>
                      <p className="text-sm font-bold text-blue-600">{mgr.offlineSales}</p>
                    </div>
                    <div className="hidden sm:block bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <Eye size={11} className="text-indigo-400" />
                        <span className="text-[10px] text-slate-400">{t('finance.visited_onl')}</span>
                      </div>
                      <p className="text-sm font-bold text-indigo-600">{mgr.onlineCount}</p>
                    </div>
                    <div className="hidden sm:block bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <Phone size={11} className="text-slate-400" />
                        <span className="text-[10px] text-slate-400">{t('finance.leads')}</span>
                      </div>
                      <p className="text-sm font-bold text-slate-700">
                        {mgr.actual.leads} <span className="text-xs text-slate-400">/ {mgr.plan.leads}</span>
                      </p>
                    </div>
                    <div className="hidden sm:block bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <Phone size={11} className="text-slate-400" />
                        <span className="text-[10px] text-slate-400">{t('finance.conversations')}</span>
                      </div>
                      <p className="text-sm font-bold text-slate-700">
                        {mgr.actual.conversations} <span className="text-xs text-slate-400">/ {mgr.plan.conversations}</span>
                      </p>
                    </div>
                    <div className="hidden sm:block bg-slate-50/70 rounded-lg p-2">
                      <div className="flex items-center justify-center gap-1 mb-1">
                        <TrendingUp size={11} className="text-emerald-400" />
                        <span className="text-[10px] text-slate-400">{t('finance.revenue_short')}</span>
                      </div>
                      <p className="text-sm font-bold text-emerald-600">{formatRevenue(mgr.actual.revenue)}</p>
                    </div>
                  </div>
                  {/* Phones show the 3 key metrics; the rest are one tap away in the manager card */}
                  <p className="sm:hidden mt-2 flex items-center justify-end gap-1 text-[11px] font-medium text-blue-600">
                    Продажи и все показатели <ChevronRight size={12} />
                  </p>
                </div>
              </div>
            )
          })}
        </div>

        {/* Inactive managers — compact, collapsed */}
        {(() => {
          const inactive = managerKPIs.filter(m => !m.hasPlan && !m.hasActivity)
          if (inactive.length === 0) return null
          return (
            <div className="mt-4">
              <p className="text-xs font-medium text-slate-400 uppercase tracking-wide mb-2">
                Без активности ({inactive.length})
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {inactive.map(mgr => {
                  const isCurrentUser = mgr.id === user?.id
                  return (
                    <div key={mgr.id}
                      onClick={() => openKpiEditor(mgr)}
                      className={`flex items-center gap-3 p-3 rounded-xl border cursor-pointer transition-all hover:bg-slate-50 ${
                        isCurrentUser ? 'border-blue-200 bg-blue-50/30' : 'border-slate-100 bg-white/40'
                      }`}>
                      <div className="w-8 h-8 rounded-full bg-slate-300 flex items-center justify-center text-white font-bold text-xs flex-shrink-0">
                        {mgr.avatar || mgr.name?.charAt(0)}
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-medium text-slate-600 truncate">{mgr.name}</p>
                        <p className="text-[10px] text-slate-400">
                          {mgr.role === 'rop' ? t('finance.rop') : mgr.role === 'branch_director' ? 'Рук. филиала' : t('finance.manager')}
                        </p>
                      </div>
                      <span className="text-[10px] text-slate-400 flex-shrink-0">нет данных</span>
                    </div>
                  )
                })}
              </div>
            </div>
          )
        })()}
      </div>
      )}

      {/* ─── Payment methods of the month ───────────────────────────────── */}
      {pageTab === 'overview' && canSeeSalesList && !isSales && (
      <div className="glass-card rounded-2xl p-4 md:p-6">
        <h3 className="text-base md:text-lg font-semibold text-slate-900 mb-4 flex flex-wrap items-center gap-x-2 gap-y-0.5">
          <CreditCard size={20} className="text-teal-600" />
          Способы оплаты
          <span className="w-full md:w-auto md:ml-auto text-xs font-normal text-slate-400">
            {MONTH_NAMES[selectedMonth - 1]} {selectedYear} · {formatRevenue(methodStats.total)}
          </span>
        </h3>
        {methodStats.rows.length === 0 ? (
          <p className="text-sm text-slate-400 text-center py-6">Нет платежей за период</p>
        ) : (
          <div className="space-y-2">
            {methodStats.rows.map(([method, v]) => (
              <button key={method} onClick={() => setMethodDetail(method)}
                className="w-full grid grid-cols-[1fr_auto_auto] md:flex items-center gap-x-3 gap-y-1 rounded-lg -mx-1 px-1 py-1 md:py-0.5 hover:bg-slate-50 active:bg-slate-50 transition-colors text-left">
                {/* Phones: «method · sum · %» on top, the bar full-width below */}
                <span className="md:w-40 text-sm text-slate-600 md:text-right flex-shrink-0 truncate min-w-0">{method}</span>
                <div className="col-span-3 order-last md:order-none md:flex-1 h-2.5 md:h-6 bg-slate-100 rounded-full md:rounded-lg overflow-hidden">
                  <div className="h-full bg-gradient-to-r from-emerald-400 to-teal-500 rounded-full md:rounded-lg"
                    style={{ width: `${Math.max(4, (v.sum / methodStats.max) * 100)}%` }} />
                </div>
                <span className="md:w-28 text-sm font-semibold text-slate-700 tabular-nums text-right flex-shrink-0 whitespace-nowrap">
                  {formatRevenue(v.sum)}<span className="md:hidden font-normal text-slate-400"> · {v.count}×</span>
                </span>
                <span className="w-10 text-xs text-slate-500 tabular-nums text-right flex-shrink-0">
                  {methodStats.total > 0 ? Math.round(v.sum / methodStats.total * 100) : 0}%
                </span>
                <span className="hidden md:inline w-10 text-xs text-slate-400 tabular-nums flex-shrink-0">{v.count}×</span>
              </button>
            ))}
            <p className="text-[11px] text-slate-400 pt-1">Нажмите на способ оплаты, чтобы увидеть все платежи</p>
          </div>
        )}
      </div>
      )}

      {/* ─── Recent Transactions ─────────────────────────────────────────── */}
      {pageTab === 'overview' && canSeeSalesList && (
      <div className="glass-card rounded-2xl p-4 md:p-6">
        <h3 className="text-base md:text-lg font-semibold text-slate-900 mb-4 flex items-center gap-2">
          <ArrowUpRight size={20} className="text-emerald-600 shrink-0" />
          {t('finance.recent_sales')}
          <div className="ml-auto flex items-center gap-3">
            {!isSales && (
              <span className="text-xs font-normal text-slate-400">
                {recentTransactions.length}
              </span>
            )}
            <button
              onClick={openExportModal}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium text-emerald-700 bg-emerald-50 hover:bg-emerald-100 rounded-lg transition-colors"
              title={isSales ? t('finance.export_csv_title_self') : t('finance.export_csv_title_all')}
            >
              <Download size={14} />
              {t('finance.export_btn') || 'Экспорт'}
            </button>
          </div>
        </h3>
        {recentTransactions.length === 0 ? (
          <p className="text-sm text-slate-400 text-center py-6">{t('finance.no_sales_period')}</p>
        ) : (
          // No inner scroll box on phones: a scroller inside the page scroller traps the swipe
          <div className={`space-y-2 ${!isSales && recentTransactions.length > 10 ? 'md:max-h-[600px] md:overflow-y-auto md:pr-1' : ''}`}>
            {recentTransactions.map((p) => (
              <div key={p.id}
                onClick={canPayments ? () => { if (window.matchMedia('(max-width: 767px)').matches) openEditPayment(p) } : undefined}
                className={`flex items-start md:items-center justify-between py-2.5 px-3 md:px-4 bg-emerald-50/60 rounded-xl hover:bg-emerald-50 transition-colors group ${canPayments ? 'max-md:cursor-pointer max-md:active:bg-emerald-100/70' : ''}`}>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium text-slate-900 truncate">{p.student}</p>
                  <p className="text-xs text-slate-500">
                    {branches.find(b => b.id === p.branch)?.name} · {p.date} · {p.method}
                    {p.course ? ` · ${p.course}` : ''}
                    {p.trancheNumber > 1 ? ` · ${t('finance.tranche_number')}${p.trancheNumber}` : ''}
                  </p>
                  {p.createdByName && (
                    <p className="text-[11px] text-slate-400 mt-0.5">
                      {t('students.created_by')}: <span className="text-slate-600 font-medium">{p.createdByName}</span>
                    </p>
                  )}
                  {Array.isArray(p.splits) && p.splits.length >= 2 && (
                    <p className="text-[11px] text-purple-600 mt-0.5">
                      Разделено: {p.splits.map(s => `${s.name} (${formatCurrency(s.amount)})`).join(' · ')}
                    </p>
                  )}
                </div>
                <div className="flex items-center gap-1 md:gap-2 flex-shrink-0 ml-2 md:ml-3">
                  <div className="text-right">
                    <span className="text-sm font-bold text-emerald-600 whitespace-nowrap">
                      <span className="md:hidden">+{formatRevenue(Number(p.amount) || 0)}</span>
                      <span className="hidden md:inline">+{formatCurrency(p.amount)}</span>
                    </span>
                    {p.debt > 0 && (
                      <p className="text-xs text-red-500 whitespace-nowrap">
                        {t('finance.debt_label')} <span className="md:hidden">{formatRevenue(Number(p.debt) || 0)}</span><span className="hidden md:inline">{formatCurrency(p.debt)}</span>
                      </p>
                    )}
                  </div>
                  {canPayments && (
                    <button onClick={(e) => { e.stopPropagation(); openEditPayment(p) }}
                      className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 md:opacity-0 md:group-hover:opacity-100 transition-all"
                      title="Редактировать" aria-label="Редактировать">
                      <Pencil size={14} />
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      )}

      {/* ─── Payments of one method (click a row in «Способы оплаты») ────── */}
      <Modal isOpen={!!methodDetail} onClose={() => setMethodDetail(null)}
        title={`${methodDetail || ''} — ${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`} size="lg">
        {(() => {
          const list = filteredTransactions.filter(p => (p.method || 'Не указан') === methodDetail)
          const total = list.reduce((s, p) => s + (Number(p.amount) || 0), 0)
          return (
            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3">
                <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-3">
                  <p className="text-xs text-slate-500">Сумма</p>
                  <p className="text-lg font-bold text-emerald-600">{formatRevenue(total)}</p>
                </div>
                <div className="bg-slate-50 border border-slate-100 rounded-xl p-3">
                  <p className="text-xs text-slate-500">Платежей</p>
                  <p className="text-lg font-bold text-slate-800">{list.length}</p>
                </div>
              </div>
              {list.length === 0 ? (
                <p className="text-sm text-slate-400 text-center py-6">Нет платежей за период</p>
              ) : (
                <div className="space-y-1.5 max-h-[55vh] overflow-auto pr-1">
                  {list.map(p => (
                    <div key={p.id} className="flex items-center justify-between py-2 px-3 bg-slate-50 rounded-xl text-sm group">
                      <div className="min-w-0">
                        <p className="font-medium text-slate-800 truncate">{p.student || '—'}</p>
                        <p className="text-[11px] text-slate-400">
                          {p.date} · {branches.find(b => b.id === p.branch)?.name || '—'}
                          {p.course ? ` · ${p.course}` : ''}
                          {p.trancheNumber > 1 ? ` · ${t('finance.tranche_number')}${p.trancheNumber}` : ''}
                          {p.createdByName ? ` · ${p.createdByName}` : ''}
                        </p>
                      </div>
                      <div className="flex items-center gap-2 flex-shrink-0 ml-3">
                        <span className="font-semibold text-emerald-600 tabular-nums">{formatCurrency(p.amount)}</span>
                        {canPayments && (
                          <button onClick={() => openEditPayment(p)}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 transition-all"
                            title="Редактировать">
                            <Pencil size={14} />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )
        })()}
      </Modal>

      {/* ─── Revenue detail modal (click «Факт выручки» / «Продажи») ──────── */}
      <Modal isOpen={showRevenueDetail} onClose={() => setShowRevenueDetail(false)}
        title={`Факт выручки — ${MONTH_NAMES[selectedMonth - 1]} ${selectedYear}`} size="xl">
        {(() => {
          const list = filteredTransactions
          // Зачтённая продажа = платёж, прошедший месячный порог оплаты.
          // Остальное: бронь (первый транш до порога) или доплата.
          const isNew = (p) => countedSaleIds.has(p.id)
          const isBooking = (p) => !isNew(p) && (p.trancheNumber || 1) <= 1
          const newSales = list.filter(isNew)
          const doplatas = list.filter(p => !isNew(p))
          const sum = (arr) => arr.reduce((s, p) => s + (Number(p.amount) || 0), 0)
          const total = sum(list)
          const newSum = sum(newSales)
          const dopSum = sum(doplatas)
          const avgCheck = list.length ? total / list.length : 0
          const { rows: methodRows, max: maxMethod } = methodStats
          return (
            <div className="space-y-5">
              {/* Summary tiles */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-3">
                  <p className="text-xs text-slate-500">Всего выручка</p>
                  <p className="text-lg font-bold text-emerald-600">{formatRevenue(total)}</p>
                  <p className="text-[11px] text-slate-400">{list.length} платежей</p>
                </div>
                <div className="bg-blue-50 border border-blue-100 rounded-xl p-3">
                  <p className="text-xs text-slate-500">Продажи (зачтённые)</p>
                  <p className="text-lg font-bold text-blue-600">{formatRevenue(newSum)}</p>
                  <p className="text-[11px] text-slate-400">{newSales.length} шт.</p>
                </div>
                <div className="bg-amber-50 border border-amber-100 rounded-xl p-3">
                  <p className="text-xs text-slate-500">Брони и доплаты</p>
                  <p className="text-lg font-bold text-amber-600">{formatRevenue(dopSum)}</p>
                  <p className="text-[11px] text-slate-400">{doplatas.length} шт.</p>
                </div>
                <div className="bg-violet-50 border border-violet-100 rounded-xl p-3">
                  <p className="text-xs text-slate-500">Средний чек</p>
                  <p className="text-lg font-bold text-violet-600">{formatRevenue(avgCheck)}</p>
                  <p className="text-[11px] text-slate-400">
                    {realRevenueData.offlineCount} офл · {realRevenueData.onlineCount} онл
                  </p>
                </div>
              </div>

              {/* By method */}
              {methodRows.length > 0 && (
                <div>
                  <p className="text-sm font-medium text-slate-600 mb-2">По способам оплаты</p>
                  <div className="space-y-1.5">
                    {methodRows.map(([method, v]) => (
                      <div key={method} className="flex items-center gap-3">
                        <span className="w-32 text-xs text-slate-600 text-right flex-shrink-0 truncate">{method}</span>
                        <div className="flex-1 h-6 bg-slate-100 rounded-lg overflow-hidden">
                          <div className="h-full bg-gradient-to-r from-emerald-400 to-teal-500 rounded-lg"
                            style={{ width: `${Math.max(4, (v.sum / maxMethod) * 100)}%` }} />
                        </div>
                        <span className="w-24 text-xs font-semibold text-slate-700 tabular-nums flex-shrink-0">{formatRevenue(v.sum)}</span>
                        <span className="w-8 text-xs text-slate-400 flex-shrink-0">{v.count}×</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Full payment list */}
              <div>
                <p className="text-sm font-medium text-slate-600 mb-2">Все платежи ({list.length})</p>
                {list.length === 0 ? (
                  <p className="text-sm text-slate-400 text-center py-6">Нет платежей за период</p>
                ) : (
                  <div className="space-y-1.5 max-h-[40vh] overflow-auto pr-1">
                    {list.map(p => (
                      <div key={p.id} className="flex items-center justify-between py-2 px-3 bg-slate-50 rounded-xl text-sm">
                        <div className="min-w-0 flex items-center gap-2">
                          <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${isNew(p) ? 'bg-blue-100 text-blue-700' : isBooking(p) ? 'bg-violet-100 text-violet-700' : 'bg-amber-100 text-amber-700'}`}>
                            {isNew(p) ? 'ПРОДАЖА' : isBooking(p) ? 'БРОНЬ' : `ДОПЛ №${p.trancheNumber}`}
                          </span>
                          <div className="min-w-0">
                            <p className="font-medium text-slate-800 truncate">{p.student || '—'}</p>
                            <p className="text-[11px] text-slate-400">
                              {p.date} · {p.method || '—'}{p.createdByName ? ` · ${p.createdByName}` : ''}
                            </p>
                          </div>
                        </div>
                        <span className="font-bold text-emerald-600 flex-shrink-0 ml-2">+{formatRevenue(p.amount)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )
        })()}
      </Modal>

      {/* ─── Payment Modal ──────────────────────────────────────────────── */}
      <Modal isOpen={paymentModal} onClose={() => setPaymentModal(false)}
        title={paymentType === 'doplata' ? t('finance.modal_doplata') : t('finance.modal_new_sale')} size="lg">
        <PaymentForm onClose={() => setPaymentModal(false)} mode={paymentType} />
      </Modal>

      {/* ─── Sales Export Modal ─────────────────────────────────────────── */}
      <Modal isOpen={exportOpen} onClose={() => setExportOpen(false)}
        title={t('finance.export_modal_title') || 'Экспорт отчёта по продажам'} size="md">
        <div className="space-y-5">
          {/* Quick presets */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">
              {t('finance.export_period') || 'Период'}
            </label>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {[
                ['this_month',  t('finance.preset_this_month')  || 'Этот месяц'],
                ['last_month',  t('finance.preset_last_month')  || 'Прошлый месяц'],
                ['this_week',   t('finance.preset_this_week')   || 'Эта неделя'],
                ['last_week',   t('finance.preset_last_week')   || 'Прошлая неделя'],
                ['this_year',   t('finance.preset_this_year')   || 'Этот год'],
                ['all',         t('finance.preset_all_time')    || 'Всё время'],
              ].map(([key, label]) => {
                const active = exportPreset === key
                return (
                  <button key={key} type="button" onClick={() => applyExportPreset(key)}
                    className={`px-3 py-2 text-xs font-medium rounded-lg border transition-colors ${
                      active
                        ? 'bg-emerald-600 border-emerald-600 text-white'
                        : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                    }`}>
                    {label}
                  </button>
                )
              })}
            </div>
          </div>

          {/* Custom date range */}
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">
                {t('finance.export_from') || 'С'}
              </label>
              <input type="date" value={exportFrom}
                onChange={e => { setExportFrom(e.target.value); setExportPreset('custom') }}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm" />
            </div>
            <div>
              <label className="block text-xs font-medium text-slate-500 mb-1">
                {t('finance.export_to') || 'По'}
              </label>
              <input type="date" value={exportTo}
                onChange={e => { setExportTo(e.target.value); setExportPreset('custom') }}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm" />
            </div>
          </div>

          {/* Format toggle */}
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-2">
              {t('finance.export_format') || 'Формат'}
            </label>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setExportFormat('xlsx')}
                className={`flex items-center justify-center gap-2 px-3 py-2.5 text-sm font-medium rounded-lg border transition-colors ${
                  exportFormat === 'xlsx'
                    ? 'bg-emerald-600 border-emerald-600 text-white'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}>
                <FileSpreadsheet size={16} /> Excel (.xlsx)
              </button>
              <button type="button" onClick={() => setExportFormat('csv')}
                className={`flex items-center justify-center gap-2 px-3 py-2.5 text-sm font-medium rounded-lg border transition-colors ${
                  exportFormat === 'csv'
                    ? 'bg-emerald-600 border-emerald-600 text-white'
                    : 'bg-white border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}>
                <FileText size={16} /> CSV
              </button>
            </div>
          </div>

          {/* Actions */}
          <div className="flex items-center justify-end gap-3 pt-2 border-t border-slate-100">
            <button type="button" onClick={() => setExportOpen(false)}
              className="px-4 py-2 text-sm text-slate-600 bg-slate-100 hover:bg-slate-200 rounded-lg">
              {t('finance.btn_cancel') || 'Отмена'}
            </button>
            <button type="button" onClick={runExport}
              className="flex items-center gap-2 px-5 py-2 text-sm font-medium text-white bg-emerald-600 hover:bg-emerald-700 rounded-lg shadow-sm">
              <Download size={14} /> {t('finance.export_download') || 'Скачать'}
            </button>
          </div>
        </div>
      </Modal>

      {/* ─── Edit Payment Modal ────────────────────────────────────────── */}
      <Modal isOpen={!!editingPayment} onClose={() => setEditingPayment(null)} title="Редактирование продажи" size="lg">
        {editingPayment && (
          <div className="space-y-4 sm:space-y-5">
            {/* Student & Contact */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Имя клиента</label>
                <input type="text" value={editForm.student}
                  onChange={e => setEditForm(prev => ({ ...prev, student: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Телефон</label>
                <input type="text" value={editForm.phone}
                  onChange={e => setEditForm(prev => ({ ...prev, phone: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
            </div>

            {/* Course & Amount */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Курс</label>
                <select value={editForm.course}
                  onChange={e => setEditForm(prev => ({ ...prev, course: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  <option value="">—</option>
                  {courses.map(c => <option key={c.id} value={c.name}>{c.icon} {c.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Сумма</label>
                <input type="number" value={editForm.amount}
                  onChange={e => setEditForm(prev => ({ ...prev, amount: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
            </div>

            {/* Method & Branch */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Способ оплаты</label>
                <select value={editForm.method}
                  onChange={e => setEditForm(prev => ({ ...prev, method: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  {EDIT_METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Филиал</label>
                <select value={editForm.branch}
                  onChange={e => setEditForm(prev => ({ ...prev, branch: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
            </div>

            {/* Dates */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 sm:gap-4">
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-sm font-medium text-slate-700 mb-1">Дата оплаты</label>
                <input type="date" value={editForm.date}
                  onChange={e => setEditForm(prev => ({ ...prev, date: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Старт курса</label>
                <input type="date" value={editForm.courseStartDate}
                  onChange={e => setEditForm(prev => ({ ...prev, courseStartDate: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">След. оплата</label>
                <input type="date" value={editForm.nextPaymentDate}
                  onChange={e => setEditForm(prev => ({ ...prev, nextPaymentDate: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
            </div>

            {/* Contract, Tariff, Format */}
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 sm:gap-4">
              <div className="col-span-2 sm:col-span-1">
                <label className="block text-sm font-medium text-slate-700 mb-1">Номер договора</label>
                <input type="text" value={editForm.contractNumber}
                  onChange={e => setEditForm(prev => ({ ...prev, contractNumber: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Тариф</label>
                <input type="text" value={editForm.tariff}
                  onChange={e => setEditForm(prev => ({ ...prev, tariff: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Формат</label>
                <select value={editForm.learningFormat}
                  onChange={e => setEditForm(prev => ({ ...prev, learningFormat: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  <option value="Оффлайн">Оффлайн</option>
                  <option value="Онлайн">Онлайн</option>
                </select>
              </div>
            </div>

            {/* Responsible Manager */}
            <div>
              <label className="block text-sm font-medium text-slate-700 mb-1">Ответственный менеджер</label>
              <select
                value={editForm.createdBy || ''}
                onChange={e => {
                  const empId = e.target.value
                  const emp = employees.find(x => String(x.id) === String(empId))
                  setEditForm(prev => ({
                    ...prev,
                    createdBy: empId ? Number(empId) || empId : '',
                    createdByName: emp?.name || '',
                    managerId: emp?.managerId || '',
                  }))
                }}
                className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500"
              >
                <option value="">— не указан —</option>
                {employees
                  .filter(e => e.role === 'sales' || e.role === 'rop' || e.role === 'branch_director')
                  .filter(e => e.status !== 'pending' && e.status !== 'rejected' && e.status !== 'fired' && !e.deleted)
                  .filter(e => editForm.branch === 'all' || !editForm.branch || !e.branch || e.branch === editForm.branch || e.branch === 'all')
                  .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
                  .map(e => (
                    <option key={e.id} value={e.id}>
                      {e.name} · {e.role === 'rop' ? 'РОП' : e.role === 'branch_director' ? 'Руководитель филиала' : 'Менеджер'} · {branches.find(b => b.id === e.branch)?.name || e.branch}
                    </option>
                  ))}
              </select>
              {editForm.createdByName && !editForm.createdBy && (
                <p className="text-[11px] text-amber-600 mt-1">Старая запись: {editForm.createdByName} — выберите из списка для связи с продажами</p>
              )}
            </div>

            {/* Debt & Comment */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 sm:gap-4">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Долг</label>
                <input type="number" value={editForm.debt}
                  onChange={e => setEditForm(prev => ({ ...prev, debt: e.target.value }))}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Комментарий</label>
                <input type="text" value={editForm.comment}
                  onChange={e => setEditForm(prev => ({ ...prev, comment: e.target.value }))}
                  placeholder="Комментарий..."
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
            </div>

            {/* Actions */}
            <div className="form-sticky-footer flex flex-wrap items-center justify-between gap-2 pt-3 sm:pt-4 border-t border-slate-100">
              <div className={confirmDelete ? 'w-full sm:w-auto' : ''}>
                {!confirmDelete ? (
                  <button onClick={() => setConfirmDelete(true)}
                    className="px-3 py-2.5 sm:py-2 text-sm font-medium text-red-600 bg-red-50 rounded-lg hover:bg-red-100 transition-colors flex items-center gap-1.5">
                    <Trash2 size={14} /> Удалить
                  </button>
                ) : (
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-red-500 mr-auto sm:mr-0">Удалить продажу?</span>
                    <button onClick={async () => {
                      await deletePayment(editingPayment.id)
                      setEditingPayment(null)
                      setConfirmDelete(false)
                    }}
                      className="px-3 py-1.5 text-xs font-medium text-white bg-red-600 rounded-lg hover:bg-red-700 transition-colors">
                      Да, удалить
                    </button>
                    <button onClick={() => setConfirmDelete(false)}
                      className="px-3 py-1.5 text-xs font-medium text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors">
                      Отмена
                    </button>
                  </div>
                )}
              </div>
              <div className="flex gap-3 flex-1 sm:flex-none">
                <button onClick={() => { setEditingPayment(null); setConfirmDelete(false) }}
                  className="hidden sm:flex px-4 py-2 text-sm font-medium text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors items-center gap-1.5">
                  <X size={14} /> Отмена
                </button>
                <button onClick={saveEditPayment} disabled={editSaving}
                  className="flex-1 sm:flex-none justify-center px-5 py-2.5 sm:py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors disabled:opacity-50 flex items-center gap-1.5 shadow-lg shadow-blue-500/25">
                  {editSaving ? (
                    <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                  ) : (
                    <Save size={14} />
                  )}
                  Сохранить
                </button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* ─── Manager Detail Modal (Sales + KPI) ─────────────────────────── */}
      <Modal
        isOpen={!!editingKpi}
        onClose={closeKpiEditor}
        title={editingKpi ? editingKpi.name : ''}
        size="xl"
      >
        {editingKpi && (
          <div className="space-y-4">
            {/* Header info */}
            <div className="flex items-center gap-3 p-3 bg-slate-50 rounded-xl">
              <div className={`w-11 h-11 rounded-full flex items-center justify-center text-white font-bold ${
                editingKpi.role === 'rop' ? 'bg-teal-600' : 'bg-emerald-600'
              }`}>
                {editingKpi.avatar || editingKpi.name?.charAt(0)}
              </div>
              <div className="flex-1">
                <p className="font-semibold text-slate-900 text-sm">{editingKpi.name}</p>
                <p className="text-xs text-slate-500">
                  {editingKpi.role === 'rop' ? t('finance.rop') : t('finance.manager')}
                  {' · '}
                  {branches.find(b => b.id === editingKpi.branch)?.name || editingKpi.branch}
                  {' · '}
                  {MONTH_NAMES[selectedMonth - 1]} {selectedYear}
                </p>
              </div>
              <div className={`px-3 py-1 rounded-full text-sm font-bold ${statusBg(editingKpi.achievedPct)} ${statusColor(editingKpi.achievedPct)}`}>
                {editingKpi.achievedPct}%
              </div>
            </div>

            {/* Tabs */}
            <div className="flex gap-1 bg-slate-100 rounded-lg p-1">
              <button
                onClick={() => setMgrTab('sales')}
                className={`flex-1 px-4 py-2 text-sm font-medium rounded-md transition-all flex items-center justify-center gap-1.5 ${
                  mgrTab === 'sales'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-500 hover:text-slate-700'
                }`}
              >
                <ShoppingCart size={14} />
                Продажи ({(() => {
                  const mgrPayments = payments.filter(p =>
                    p.type === 'income' && (p.date || '').startsWith(monthKey) &&
                    (branchFilter === 'all' || sameBranch(p.branch, branchFilter, branches)) &&
                    matchesManager(p, editingKpi)
                  )
                  return mgrPayments.length
                })()})
              </button>
              {canEditKpi && (
                <button
                  onClick={() => setMgrTab('kpi')}
                  className={`flex-1 px-4 py-2 text-sm font-medium rounded-md transition-all flex items-center justify-center gap-1.5 ${
                    mgrTab === 'kpi'
                      ? 'bg-white text-slate-900 shadow-sm'
                      : 'text-slate-500 hover:text-slate-700'
                  }`}
                >
                  <Target size={14} />
                  Показатели
                </button>
              )}
            </div>

            {/* Tab: Sales */}
            {mgrTab === 'sales' && (() => {
              const mgrPayments = payments
                .filter(p => p.type === 'income' && (p.date || '').startsWith(monthKey) &&
                  (branchFilter === 'all' || sameBranch(p.branch, branchFilter, branches)) &&
                  matchesManager(p, editingKpi))
                .sort((a, b) => (b.date || '').localeCompare(a.date || ''))
              const totalRevenue = mgrPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0)

              return (
                <div className="space-y-3">
                  {/* Summary bar */}
                  <div className="flex items-center justify-between bg-emerald-50 rounded-xl px-4 py-3">
                    <div className="flex items-center gap-4">
                      <div>
                        <p className="text-[11px] text-emerald-700 uppercase font-medium">Продаж</p>
                        <p className="text-lg font-bold text-emerald-800">{mgrPayments.length}</p>
                      </div>
                      <div className="w-px h-8 bg-emerald-200" />
                      <div>
                        <p className="text-[11px] text-emerald-700 uppercase font-medium">Выручка</p>
                        <p className="text-lg font-bold text-emerald-800">{formatRevenue(totalRevenue)}</p>
                      </div>
                    </div>
                    {editingKpi.plan?.revenue > 0 && (
                      <div className="text-right">
                        <p className="text-[11px] text-slate-500 uppercase font-medium">План</p>
                        <p className="text-sm font-semibold text-slate-600">{formatRevenue(editingKpi.plan.revenue)}</p>
                      </div>
                    )}
                  </div>

                  {/* Sales list */}
                  {mgrPayments.length === 0 ? (
                    <div className="text-center py-8 text-slate-400">
                      <ShoppingCart size={32} className="mx-auto mb-2 opacity-50" />
                      <p className="text-sm">Нет продаж за этот период</p>
                    </div>
                  ) : (
                    <div className="max-h-[400px] overflow-y-auto space-y-1.5 pr-1">
                      {mgrPayments.map((p, idx) => (
                        <div key={p.id} className="flex items-center justify-between py-2.5 px-4 bg-white border border-slate-100 rounded-xl hover:border-slate-200 hover:shadow-sm transition-all group">
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="text-xs font-medium text-slate-400 w-5">{idx + 1}.</span>
                              <p className="text-sm font-medium text-slate-900 truncate">{p.student}</p>
                              {(p.trancheNumber || 1) > 1 && (
                                <span className="text-[10px] font-medium bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded-full flex-shrink-0">
                                  Транш {p.trancheNumber}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1 ml-7">
                              <p className="text-xs text-slate-500">
                                {p.date} · {p.course || '—'} · {p.method}
                                {p.group ? ` · ${p.group}` : ''}
                              </p>
                            </div>
                          </div>
                          <div className="flex items-center gap-2 flex-shrink-0 ml-3">
                            <div className="text-right">
                              <span className="text-sm font-bold text-emerald-600">+{formatCurrency(p.amount)}</span>
                              {p.debt > 0 && <p className="text-[10px] text-red-500">Долг: {formatCurrency(p.debt)}</p>}
                            </div>
                            {canPayments && (
                              <button onClick={(e) => { e.stopPropagation(); closeKpiEditor(); setTimeout(() => openEditPayment(p), 100) }}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-blue-600 hover:bg-blue-50 opacity-0 group-hover:opacity-100 transition-all"
                                title="Редактировать">
                                <Pencil size={14} />
                              </button>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )
            })()}

            {/* Tab: KPI */}
            {mgrTab === 'kpi' && canEditKpi && kpiForm && (
              <div className="space-y-5">
                {/* Plan section */}
                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2 flex items-center gap-1.5">
                    <Target size={12} className="text-blue-600" />
                    {t('finance.edit_kpi_plan_section')}
                  </h4>
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                    <KpiField label={t('finance.leads')}         value={kpiForm.planLeads}         onChange={v => setKpiForm(p => ({ ...p, planLeads: v }))} />
                    <KpiField label={t('finance.conversations')} value={kpiForm.planConversations} onChange={v => setKpiForm(p => ({ ...p, planConversations: v }))} />
                    <KpiField label={t('finance.signups') || 'Записи'} value={kpiForm.planSignups} onChange={v => setKpiForm(p => ({ ...p, planSignups: v }))} />
                    <KpiField label={t('finance.visited_off')}   value={kpiForm.planVisited}      onChange={v => setKpiForm(p => ({ ...p, planVisited: v }))} />
                    <KpiField label={t('finance.sales_short')}   value={kpiForm.planSales}        onChange={v => setKpiForm(p => ({ ...p, planSales: v }))} />
                    <KpiField label={t('finance.revenue')}       value={kpiForm.planRevenue}      onChange={v => setKpiForm(p => ({ ...p, planRevenue: v }))} isMoney />
                  </div>
                </div>

                {/* Actual section */}
                <div>
                  <h4 className="text-xs font-semibold uppercase tracking-wide text-slate-500 mb-2 flex items-center gap-1.5">
                    <TrendingUp size={12} className="text-emerald-600" />
                    {t('finance.edit_kpi_actual_section')}
                  </h4>
                  <div className="grid grid-cols-2 md:grid-cols-3 gap-3">
                    <KpiField label={t('finance.leads')}         value={kpiForm.actLeads}         onChange={v => setKpiForm(p => ({ ...p, actLeads: v }))} />
                    <KpiField label={t('finance.conversations')} value={kpiForm.actConversations} onChange={v => setKpiForm(p => ({ ...p, actConversations: v }))} />
                    <KpiField label={t('finance.signups') || 'Записи'} value={kpiForm.actSignups} onChange={v => setKpiForm(p => ({ ...p, actSignups: v }))} />
                    <KpiField label={t('finance.visited_off')}   value={kpiForm.actVisited}      onChange={v => setKpiForm(p => ({ ...p, actVisited: v }))} />
                    <KpiField label={t('finance.sales_short')}   value={kpiForm.actSales}        onChange={v => setKpiForm(p => ({ ...p, actSales: v }))} />
                    <KpiField label={t('finance.revenue')}       value={kpiForm.actRevenue}      onChange={v => setKpiForm(p => ({ ...p, actRevenue: v }))} isMoney />
                  </div>
                  <p className="text-[11px] text-amber-700 bg-amber-50 border border-amber-200 rounded-lg px-3 py-2 mt-3 flex items-start gap-1.5">
                    <span className="mt-0.5">⚠</span>
                    <span>{t('finance.edit_kpi_override_note')}</span>
                  </p>
                </div>

                {/* Actions */}
                <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={closeKpiEditor}
                    disabled={kpiSaving}
                    className="px-4 py-2 text-sm font-medium text-slate-600 bg-white border border-slate-200 rounded-lg hover:bg-slate-50 transition-colors"
                  >
                    {t('finance.cancel') || 'Отмена'}
                  </button>
                  <button
                    type="button"
                    onClick={saveKpiEditor}
                    disabled={kpiSaving}
                    className="px-5 py-2 text-sm font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors flex items-center gap-2 disabled:opacity-50"
                  >
                    <Save size={14} />
                    {kpiSaving ? (t('finance.saving') || 'Сохранение...') : (t('finance.save') || 'Сохранить')}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>

      {/* ─── Debts tab: full expected-installments list ────────────────── */}
      {pageTab === 'debts' && (
      <div className="glass-card rounded-2xl p-4 md:p-6">
        <h3 className="text-base md:text-lg font-semibold text-slate-900 mb-4 flex flex-wrap items-center gap-x-2 gap-y-1">
          <CreditCard size={20} className="text-amber-600" />
          {isSales ? 'Мои ожидаемые доплаты' : 'Ожидаемые доплаты'}
          <span className="w-full sm:w-auto sm:ml-auto text-sm font-bold text-amber-600">
            {formatRevenue(pendingDoplataList.reduce((s, d) => s + d.debt, 0))} сум · {pendingDoplataList.length} учеников
          </span>
        </h3>
        {pendingDoplataList.length === 0 ? (
          <div className="text-center py-12 text-slate-400">
            <CheckCircle size={32} className="mx-auto mb-2 opacity-50" />
            <p>Нет ожидаемых доплат</p>
          </div>
        ) : (
          <div className="space-y-2">
            <div className="hidden md:grid grid-cols-6 gap-2 text-[10px] font-semibold text-slate-400 uppercase tracking-wide px-3 py-1 sticky top-0 bg-white z-10 border-b border-slate-100">
              <span className="col-span-2">Студент</span>
              <span>Долг</span>
              <span>Оплачено</span>
              <span>Следующий платёж</span>
              <span>Менеджер</span>
            </div>
            {pendingDoplataList.map(s => {
              const isOverdue = s.daysUntil < 0
              const isToday = s.daysUntil === 0
              const isUrgent = s.daysUntil <= 3 && s.daysUntil >= 0
              const urgencyColor = isOverdue ? 'border-l-red-500 bg-red-50/30' : isToday ? 'border-l-amber-500 bg-amber-50/30' : isUrgent ? 'border-l-amber-400' : 'border-l-slate-200'
              // Phones: a card — name on top, then debt / paid / next payment / manager in two columns
              const cap = 'md:hidden text-[10px] text-slate-400 leading-4'
              return (
                <div key={s.id} className={`grid grid-cols-2 md:grid-cols-6 gap-x-3 gap-y-2 md:gap-2 items-start md:items-center px-3 py-3 rounded-xl border-l-4 bg-slate-50/50 md:bg-transparent ${urgencyColor} hover:bg-slate-50 transition-colors`}>
                  <div className="col-span-2 min-w-0 flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="text-sm font-medium text-slate-900 truncate">{s.name}</p>
                      <p className="text-xs text-slate-400 truncate">{s.course || '—'} · {s.group || '—'}</p>
                    </div>
                    {s.phone && (
                      <a href={`tel:${String(s.phone).replace(/[^\d+]/g, '')}`} onClick={(e) => e.stopPropagation()}
                        className="md:hidden shrink-0 p-2 -m-1 rounded-lg text-emerald-600 bg-emerald-50 active:bg-emerald-100" aria-label={`Позвонить ${s.name}`}>
                        <Phone size={16} />
                      </a>
                    )}
                  </div>
                  <div>
                    <p className={cap}>Долг</p>
                    <p className="text-sm font-bold text-red-600">{formatRevenue(s.debt)}</p>
                    <p className="text-[10px] text-slate-400">из {formatRevenue(s.totalCoursePrice || 0)}</p>
                  </div>
                  <div>
                    <p className={cap}>Оплачено</p>
                    <p className="text-sm font-semibold text-emerald-600">{formatRevenue(s.totalPaid)}</p>
                    <p className="text-[10px] text-slate-400">{s.trancheCount} транш(ей)</p>
                  </div>
                  <div>
                    <p className={cap}>Следующий платёж</p>
                    {s.nextPaymentDate ? (
                      <>
                        <p className={`text-sm font-medium whitespace-nowrap ${isOverdue ? 'text-red-600' : isToday ? 'text-amber-600' : 'text-slate-700'}`}>
                          {s.nextPaymentDate}
                        </p>
                        <p className={`text-[10px] font-semibold ${isOverdue ? 'text-red-500' : isToday ? 'text-amber-500' : isUrgent ? 'text-amber-500' : 'text-slate-400'}`}>
                          {isOverdue ? `просрочено ${Math.abs(s.daysUntil)} дн.` : isToday ? 'сегодня!' : `через ${s.daysUntil} дн.`}
                        </p>
                      </>
                    ) : (
                      <span className="text-xs text-slate-300">не указано</span>
                    )}
                  </div>
                  <div className="min-w-0">
                    <p className={cap}>Менеджер</p>
                    <p className="text-xs text-slate-500 truncate">{s.manager || '—'}</p>
                    <p className="text-[10px] text-slate-400">{s.lastPayDate || ''}</p>
                  </div>
                </div>
              )
            })}
            <div className="border-t border-slate-100 pt-3 px-3 flex items-center justify-between text-sm">
              <span className="text-slate-500">Итого: <b>{pendingDoplataList.length}</b> учеников</span>
              <span className="text-red-600 font-bold">{formatRevenue(pendingDoplataList.reduce((s, d) => s + d.debt, 0))} долга</span>
            </div>
          </div>
        )}
      </div>
      )}

      {/* ─── Debts tab: top overdue debtors ────────────────────────────── */}
      {pageTab === 'debts' && <SalesInsights show={['debtors']} />}

      {/* ─── Analytics tab: owner business summary ─────────────────────── */}
      {pageTab === 'analytics' && isAdmin && (
        <RevenueByCourse
          payments={payments}
          courses={courses}
          branches={branches}
          year={selectedYear}
          month={selectedMonth}
          monthNames={MONTH_NAMES}
          countedSaleIds={countedSaleIds}
          branchFilter={branchFilter}
          matchesBranch={matchesManagerBranch}
          amountForBranch={amountForBranch}
        />
      )}
      {pageTab === 'analytics' && isAdmin && <SalesInsights show={['business']} />}
    </div>
  )
}

// ─── KPI field input ───────────────────────────────────────────────────────
function KpiField({ label, value, onChange, isMoney }) {
  return (
    <div>
      <label className="block text-[11px] font-medium text-slate-500 mb-1 uppercase tracking-wide">
        {label}
      </label>
      <input
        type="number"
        min="0"
        value={value}
        onChange={e => onChange(e.target.value === '' ? 0 : Number(e.target.value))}
        className={`w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 ${isMoney ? 'text-right' : ''}`}
      />
    </div>
  )
}
