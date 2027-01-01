import { useState, useEffect, useRef, useMemo } from 'react'
import { useData } from '../contexts/DataContext'
import { useAuth } from '../contexts/AuthContext'
import { formatCurrency } from '../data/mockData'
import { Receipt, Printer, Paperclip, X, FileText, Image, FileDown, Monitor, Search, ChevronDown, Check, ChevronLeft, ChevronRight, History, UserCheck } from 'lucide-react'
import { listTemplates, renderTemplateBlob, renderTemplateAndDownload } from '../utils/contractTemplates'
import { DEFAULT_TENANT_ID } from '../utils/tenancy'
import { pushSaleToTelegram } from '../utils/telegram'
import { branchToSlug } from '../utils/branchSlug'
import { sameBranch, branchKey } from '../utils/branchMatch'
import { isMyStudent, studentIdsWithMyPayments } from '../utils/studentAccess'
import { getPromoCourses } from '../utils/lessonAccess'
import { crossesThreshold, computeCountedSaleIds, isContractSigned } from '../utils/countedSales'
import { db, storage } from '../firebase'
import { doc, setDoc, getDoc, increment } from '../backend/firestore'
import { ref as storageRef, uploadBytes, getDownloadURL } from 'firebase/storage'
import Logo from './Logo'
import Modal from './Modal'
import SaleCelebration from './SaleCelebration'
import { toast } from './Toaster'
import { useLanguage } from '../contexts/LanguageContext'
import { fileSrc, fileLinkProps } from '../utils/paymentFiles'
import { usePlansStatus } from '../backend/paymentPlans'
import { todayISO } from '../utils/dates'
import { EMPTY_SCHEDULE, hasSchedule, isDate, isFreeOfCharge, paidTotal, partsProblem, scheduleParts, sortParts } from '../utils/paymentPlan'
import PaymentSchedule from './PaymentSchedule'

// The contract builder pulls in the .docx library — loaded on first use
const generateContract = (data) => import('../utils/generateContract').then(m => m.generateContract(data))
const buildContractBlob = (data) => import('../utils/generateContract').then(m => m.buildContractBlob(data))

const METHODS = ['Наличные', 'Терминал', 'Payme', 'Click', 'Uzum', 'Alif', 'Paynet', 'Перечисление', 'Рассрочка (Uzum)', 'Рассрочка (Paylater)', 'Рассрочка (Alif)']
const MAX_FILES = 5
const TARIFF_OPTIONS = [
  { tKey: 'paymentForm.tariff_standard', value: 'standard' },
  { tKey: 'paymentForm.tariff_vip', value: 'vip' },
  { tKey: 'paymentForm.tariff_premium', value: 'premium' },
  { tKey: 'paymentForm.tariff_individual', value: 'individual' },
  { tKey: 'paymentForm.tariff_budget', value: 'budget' },
]
const DISCOUNT_OPTIONS = [
  { tKey: 'paymentForm.discount_none', value: 'full' },
  { tKey: 'paymentForm.discount_10', value: 'd10' },
  { tKey: 'paymentForm.discount_15', value: 'd15' },
  { tKey: 'paymentForm.discount_20', value: 'd20' },
]
const BRANCH_TO_REGION = {
  tashkent: 'tashkent',
  samarkand: 'fergana',
  fergana: 'fergana',
  bukhara: 'fergana',
  online: 'online',
}
// Pricing region for any branch reference (slug, random Firestore id or
// branch doc) — collapses the id to its canonical slug first, so a branch
// created through the UI still resolves to the right price list.
const regionFor = (branchRef, branches) => BRANCH_TO_REGION[branchKey(branchRef, branches)] || 'tashkent'
const BRANCH_OPTIONS = [
  { slug: 'tashkent', name: 'Ташкент' },
  { slug: 'samarkand', name: 'Самарканд' },
  { slug: 'fergana', name: 'Фергана' },
  { slug: 'bukhara', name: 'Бухара' },
]
const FORMAT_OPTIONS = [
  { value: 'Оффлайн', tKey: 'paymentForm.format_offline' },
  { value: 'Онлайн', tKey: 'paymentForm.format_online' },
]

// ─── A new sale is filled in four steps ─────────────────────────────────
// The form used to be one screen two thousand pixels long. Now: who buys →
// what and at which price → the money → the contract. Доплата and expenses
// are short and stay on one screen.
const STEPS = [
  { id: 'client', tKey: 'pay.step_client' },
  { id: 'course', tKey: 'pay.step_course' },
  { id: 'payment', tKey: 'pay.step_payment' },
  { id: 'contract', tKey: 'pay.step_contract' },
]
const LAST_STEP = STEPS.length - 1

// ─── Draft of an unfinished sale ────────────────────────────────────────
// A closed tab, a dropped connection or a click outside the dialog used to
// lose everything typed. The form is now saved in this browser as it is
// filled in (per employee and per deal / student it was opened for) and
// offered back the next time; it is deleted once the sale is saved.
// Attached files cannot be kept — they are attached again.
const DRAFT_TTL_MS = 3 * 24 * 60 * 60 * 1000
const draftStorageKey = (user, draftKey) =>
  `interno_pay_draft:${user?.tenantId || DEFAULT_TENANT_ID}:${user?._docId || user?.id || 'anon'}:${draftKey || 'new'}`

function readDraft(key) {
  try {
    const d = JSON.parse(localStorage.getItem(key) || 'null')
    if (!d?.form || !d.savedAt || Date.now() - d.savedAt > DRAFT_TTL_MS) {
      if (d) localStorage.removeItem(key)
      return null
    }
    // nothing worth restoring
    const f = d.form
    if (!f.clientName && !f.phone && !f.groupId && !f.amount && !f.passport && !f.comment) return null
    return d
  } catch {
    return null
  }
}
function writeDraft(key, draft) {
  try { localStorage.setItem(key, JSON.stringify(draft)) } catch { /* private mode / quota: no draft */ }
}
function dropDraft(key) {
  try { localStorage.removeItem(key) } catch { /* nothing to drop */ }
}

// prefill: { clientName, phone, course, branch } — e.g. from a CRM deal.
// draftKey: what the form was opened for ('lead:<id>'), so each deal keeps its own draft.
// onSaved({ paymentId, studentId }) — called once the payment is stored.
export default function PaymentForm({ onClose, preselectedStudentId, mode = 'new', prefill, onSaved, draftKey }) {
  const isDoplata = mode === 'doplata'
  const { branches, students, payments, addPayment, updatePayment, addStudent, updateStudent, groups, courses, getSalesPlan } = useData()
  const { user, hasPermission, employees } = useAuth()
  const { t } = useLanguage()

  // Sales-capable accounts available for splitting a payment between managers.
  const splitCandidates = (employees || []).filter(e =>
    !e.deleted &&
    e.status !== 'pending' &&
    e.status !== 'rejected' &&
    e.status !== 'fired' &&
    (e.role === 'sales' || e.role === 'rop' || e.role === 'branch_director')
  )
  // Effective managerId: some accounts (created before managerId existed, or
  // whose backfill write was blocked during a quota outage) have no managerId
  // yet. Fall back to the SAME deterministic id the AuthContext backfill
  // assigns (`mgr_<id>`) so the split stays correct once the backfill runs.
  const effManagerId = (e) => e.managerId || `mgr_${e.id ?? e._docId}`

  const canExpenses = hasPermission('finance', 'expenses')
  const fileInputRef = useRef(null)

  const [form, setForm] = useState({
    type: 'income',
    studentId: preselectedStudentId ? String(preselectedStudentId) : '',
    clientName: prefill?.clientName || '',
    phone: prefill?.phone || '',
    groupId: '',
    course: prefill?.course || '',
    paymentDate: new Date().toISOString().split('T')[0],
    courseStartDate: '',
    method: 'Наличные',
    amount: '',
    contractNumber: '',
    tariff: 'standard',
    discount: 'full',
    learningFormat: 'Оффлайн',
    comment: '',
    // a deal knows the branch the client is going to study in
    branch: prefill?.branch || (user?.branch !== 'all' ? user.branch : 'tashkent'),
    nextPaymentDate: '',
    expenseDescription: '',
    passport: '',
    durationMonths: '3',
    schedule: '',
    // ─── Three-party contract (company pays for student) ───
    isCompanyPayer: false,
    payerCompanyName: '',
    payerCompanyInn: '',
    payerCompanyAddress: '',
    payerCompanyDirector: '',
    payerCompanyBank: '',
    payerCompanyPhone: '',
  })

  // True for the one render in which a saved draft is put back: the
  // auto-fill effects below must not overwrite what the draft holds.
  const restoringRef = useRef(false)
  // Set by anything the person does in the form — only then is a draft saved
  // (opening and closing the form must not leave an empty draft behind).
  const touchedRef = useRef(false)

  // Optional split between multiple sales-capable managers.
  // [] means no split (legacy single-manager attribution applies).
  const [splits, setSplits] = useState([])

  // «График доплат» (switched on in the CRM settings): how the rest is paid
  const { enabled: plansOn } = usePlansStatus()
  const [schedule, setSchedule] = useState(EMPTY_SCHEDULE)

  // ─── Promo: VIP/Premium tariff grants free bonus courses ────────────
  // Manager sees a gift block with pre-selected Финансы + Граф.дизайн
  // (matched by name so renames don't break it); confirmed courses are
  // written to the student's bonusCourses on save and open in their LMS.
  const isPromoTariff = ['vip', 'premium'].includes(form?.tariff)
  const [bonusCourses, setBonusCourses] = useState([])
  const promoDefaults = useMemo(() => getPromoCourses(courses).map(c => c.name), [courses])
  useEffect(() => {
    if (isDoplata || restoringRef.current) return
    if (isPromoTariff) {
      setBonusCourses(prev => prev.length ? prev : promoDefaults.filter(n => n !== form.course))
    } else {
      setBonusCourses([])
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPromoTariff, form.course])
  const splitsTotal = splits.reduce((s, sp) => s + (Number(sp.amount) || 0), 0)
  const splitsValid = splits.length === 0 || (splits.length >= 2
    && splits.every(s => s.managerId && Number(s.amount) > 0)
    && splitsTotal === Number(form.amount || 0))

  const addSplitRow = () => {
    touchedRef.current = true
    if (splits.length === 0) {
      // Initialize with the current user as the first split (full amount).
      const me = splitCandidates.find(e => e.id === user?.id)
      setSplits([
        { managerId: me?.managerId || user?.managerId || '', name: me?.name || user?.name || '', amount: Number(form.amount) || 0 },
        { managerId: '', name: '', amount: 0 },
      ])
    } else {
      setSplits([...splits, { managerId: '', name: '', amount: 0 }])
    }
  }
  const updateSplit = (i, patch) => {
    touchedRef.current = true
    setSplits(prev => prev.map((s, idx) => idx === i ? { ...s, ...patch } : s))
  }
  const removeSplit = (i) => {
    touchedRef.current = true
    setSplits(prev => {
      const next = prev.filter((_, idx) => idx !== i)
      return next.length < 2 ? [] : next
    })
  }

  const [files, setFiles] = useState([])

  // Searchable group picker
  const [groupSearch, setGroupSearch] = useState('')
  const [groupOpen, setGroupOpen] = useState(false)
  const groupDropdownRef = useRef(null)
  useEffect(() => {
    if (!groupOpen) return
    const onClickAway = (e) => {
      if (groupDropdownRef.current && !groupDropdownRef.current.contains(e.target)) {
        setGroupOpen(false)
        setGroupSearch('')
      }
    }
    document.addEventListener('mousedown', onClickAway)
    return () => document.removeEventListener('mousedown', onClickAway)
  }, [groupOpen])

  // Searchable student picker (doplata mode — the list can be huge)
  const [studentSearch, setStudentSearch] = useState('')
  const [studentOpen, setStudentOpen] = useState(false)
  const studentDropdownRef = useRef(null)
  useEffect(() => {
    if (!studentOpen) return
    const onClickAway = (e) => {
      if (studentDropdownRef.current && !studentDropdownRef.current.contains(e.target)) {
        setStudentOpen(false)
        setStudentSearch('')
      }
    }
    document.addEventListener('mousedown', onClickAway)
    return () => document.removeEventListener('mousedown', onClickAway)
  }, [studentOpen])
  const [duplicateWarning, setDuplicateWarning] = useState(null) // { matches: [] }
  const bypassDuplicateRef = useRef(false)
  const [submitting, setSubmitting] = useState(false)
  const submittingRef = useRef(false)
  const [showReceipt, setShowReceipt] = useState(false)
  const [savedPayment, setSavedPayment] = useState(null)
  // Victory overlay data ({amount, salesCount, planRevenue, prevRevenue, newRevenue})
  const [celebration, setCelebration] = useState(null)
  const [generatingContract, setGeneratingContract] = useState(false)
  const [customTemplates, setCustomTemplates] = useState([])
  const [selectedTemplateId, setSelectedTemplateId] = useState('') // '' = INTERNO default (only allowed for default tenant)

  // Only the default (INTERNO) tenant can use the hardcoded INTERNO contract.
  // Other schools must upload their own template.
  const tenantIdForTemplates = user?.tenantId || DEFAULT_TENANT_ID
  const isDefaultTenant = tenantIdForTemplates === DEFAULT_TENANT_ID

  // Загружаем кастомные шаблоны договоров текущей школы
  useEffect(() => {
    listTemplates(tenantIdForTemplates).then(items => {
      setCustomTemplates(items)
      const def = items.find(t => t.isDefault)
      if (def) setSelectedTemplateId(def.id)
      else if (!isDefaultTenant && items.length > 0) {
        // Non-default tenant: auto-select first template (INTERNO default is forbidden)
        setSelectedTemplateId(items[0].id)
      }
    }).catch(e => console.warn('listTemplates failed:', e))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [signatureData, setSignatureData] = useState(null)
  const [signing, setSigning] = useState(false)
  const canvasRef = useRef(null)
  const isDrawingRef = useRef(false)

  // A manager sees their own branch's students, students they created or
  // already took payments for (cross-branch sales — e.g. a Tashkent manager
  // adding a доплата for their Samarkand client), and — when they pick
  // another branch in the form — that branch's students too.
  const myPaidStudentIds = useMemo(() => studentIdsWithMyPayments(payments, user), [payments, user])
  const branchStudents = students.filter(s =>
    user?.branch !== 'all'
      ? (isMyStudent(s, user, branches, myPaidStudentIds)
        || sameBranch(s.branch, form.branch, branches))
      : sameBranch(s.branch, form.branch, branches)
  )

  // Calculate student's previous payments and remaining debt
  const selectedStudent = form.studentId ? students.find(s => String(s.id) === String(form.studentId)) : null
  const studentPayments = form.studentId
    ? payments.filter(p => p.type === 'income' && String(p.studentId) === String(form.studentId))
    : []
  const totalPaid = studentPayments.reduce((sum, p) => sum + p.amount, 0)
  const currentAmount = Number(form.amount) || 0

  // Branch choices for the sale: every manager can pick any branch (cross-
  // branch sales are allowed). Canonical slugs first, then any tenant branch
  // that doesn't collapse to a known slug (branches created through the UI).
  const branchOptions = useMemo(() => {
    const opts = BRANCH_OPTIONS.map(b => ({ ...b }))
    for (const b of branches || []) {
      const key = branchKey(b.id, branches)
      if (!opts.some(o => o.slug === key)) opts.push({ slug: b.id, name: b.name || b.id })
    }
    return opts
  }, [branches])

  // Show all groups (not filtered by branch)
  const branchGroups = groups.filter(g => g.status !== 'archived')

  // ─── Auto-calculate course price from course + tariff + discount + region ───
  const selectedCourse = courses.find(c => c.name === form.course)
  const region = form.learningFormat === 'Онлайн' ? 'online' : regionFor(form.branch, branches)
  const coursePricing = selectedCourse?.pricing?.[region]?.[form.tariff]
  const courseFullPrice = coursePricing?.[form.discount] || coursePricing?.full || 0
  // Build tariff list: include all keys present in course pricing, plus resolve labels
  // from either the standard TARIFF_OPTIONS or from custom `label` stored on the price entry.
  const availableTariffs = (() => {
    const regionPricing = selectedCourse?.pricing?.[region]
    if (!regionPricing) return TARIFF_OPTIONS
    const keys = Object.keys(regionPricing)
    return keys.map(key => {
      const std = TARIFF_OPTIONS.find(to => to.value === key)
      const customLabel = regionPricing[key]?.label
      if (std && !customLabel) return std
      return { value: key, label: customLabel || key, tKey: std?.tKey || null }
    })
  })()
  // Build discount options dynamically from the tariff: 'full' + every dN key
  // present (standard 10/15/20 and custom like d30, d50), sorted by percent.
  const availableDiscounts = (() => {
    if (!coursePricing) return DISCOUNT_OPTIONS
    const opts = [{ value: 'full', label: t('paymentForm.discount_none') }]
    Object.keys(coursePricing)
      .filter(k => /^d\d+$/.test(k) && Number(coursePricing[k]) > 0)
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
      .forEach(k => opts.push({ value: k, label: `−${k.slice(1)}%` }))
    return opts
  })()

  // Use course price from selection, or fallback to student's saved totalCoursePrice
  // (with schedules on — the other way round: the debt is counted from the price agreed with the student)
  const totalCoursePrice = (plansOn && selectedStudent?.totalCoursePrice) || courseFullPrice || selectedStudent?.totalCoursePrice || 0
  const autoDebt = totalCoursePrice > 0 ? Math.max(0, totalCoursePrice - totalPaid - currentAmount) : 0

  // ─── Порог зачёта продажи: стоимость одного месяца курса ───
  // Продажей считается платёж, с которым суммарная оплата ученика впервые
  // достигает месячной цены; меньшая предоплата — бронь, а не продажа.
  const monthlyCoursePrice = Number(coursePricing?.monthly) > 0
    ? Number(coursePricing.monthly)
    : (totalCoursePrice > 0 ? totalCoursePrice / (Number(form.durationMonths) || 3) : 0)
  const reachesSaleThreshold = form.type === 'income' &&
    crossesThreshold(totalPaid, currentAmount, monthlyCoursePrice)
  // Продажа засчитывается только после подписания онлайн-договора учеником.
  // Если договор уже подписан по одному из прежних платежей (например, по
  // брони) — продажа засчитывается сразу; иначе — ждёт подписи
  // (см. utils/countedSales: computeCountedSaleIds).
  const contractAlreadySigned = studentPayments.some(isContractSigned)
  const countsAsSale = reachesSaleThreshold && contractAlreadySigned
  const awaitingContract = reachesSaleThreshold && !contractAlreadySigned

  // ─── График остатка ───
  // booking   меньше месяца: достаточно одной даты
  // schedule  остаток разбивается на части
  // agreed    у ученика уже есть график, платёж закроет его ближайшие части
  const paidBefore = paidTotal(studentPayments)
  const planRest = Math.max(0, Math.round(totalCoursePrice - paidBefore - currentAmount))
  const planMonth = Number(studentPayments.find(p => Number(p.monthlyPrice) > 0)?.monthlyPrice) || monthlyCoursePrice
  const planStep = !plansOn || form.type !== 'income' || planRest <= 0 || paidBefore + currentAmount <= 0
    || isFreeOfCharge(selectedStudent, paidBefore + currentAmount) ? null
    : hasSchedule(selectedStudent) && (paidBefore >= planMonth || paidBefore + currentAmount < planMonth) ? 'agreed'
      : paidBefore + currentAmount < planMonth ? 'booking' : 'schedule'
  const planBasis = { rest: planRest, monthly: planMonth, from: isDate(form.paymentDate) ? form.paymentDate : todayISO() }
  const planParts = planStep === 'schedule' ? sortParts(scheduleParts(schedule, planBasis)) : null
  const planError = () => {
    if (planStep === 'booking' && !isDate(form.nextPaymentDate)) return t('plan.err_booking')
    const problem = planStep === 'schedule' && partsProblem(planParts, planRest)
    return problem ? t(`plan.err_${problem}`) : null
  }
  const nextPaymentDate = planStep === 'schedule' ? planParts[0]?.date || '' : planStep === 'agreed' ? '' : plansOn && !planRest ? '' : form.nextPaymentDate

  // Auto-fill from selected student
  useEffect(() => {
    if (form.studentId) {
      const student = students.find(s => String(s.id) === String(form.studentId))
      if (student) {
        const studentGroup = groups.find(g => g.name === student.group)
        setForm(prev => ({
          ...prev,
          clientName: student.name,
          phone: student.phone,
          course: student.course,
          contractNumber: student.contractNumber || prev.contractNumber,
          groupId: studentGroup?.id || prev.groupId,
          schedule: studentGroup?.schedule || prev.schedule,
        }))
      }
    }
  }, [form.studentId, students, groups])

  // Auto-fill from selected group (course, schedule, startDate, duration).
  // The branch is only suggested from the group when the group itself
  // changes AND the manager hasn't picked a branch by hand — otherwise a
  // Tashkent manager selling to Samarkand would see their choice reset to
  // the group's branch (e.g. on every tariff change).
  const branchTouchedRef = useRef(false)
  const lastGroupIdRef = useRef(form.groupId)
  useEffect(() => {
    if (restoringRef.current) return
    if (form.groupId) {
      const group = groups.find(g => g.id === form.groupId)
      const groupChanged = lastGroupIdRef.current !== form.groupId
      lastGroupIdRef.current = form.groupId
      if (group) {
        const groupCourse = courses.find(c => c.name === group.course)
        const groupRegion = regionFor(group.branch, branches)
        // Per-tariff duration override beats per-region beats global course duration.
        const tariffDur = groupCourse?.pricing?.[groupRegion]?.[form.tariff]?.durationMonths
        const regionDur = groupCourse?.durationByRegion?.[groupRegion]
        const courseDuration = tariffDur
          ? Number(tariffDur)
          : (regionDur
            ? parseInt(regionDur)
            : (groupCourse?.duration ? parseInt(groupCourse.duration) : null))
        setForm(prev => ({
          ...prev,
          course: group.course,
          schedule: group.schedule || prev.schedule,
          ...(groupChanged && !branchTouchedRef.current && group.branch ? { branch: group.branch } : {}),
          courseStartDate: group.startDate || prev.courseStartDate,
          contractLang: group.language || 'uz',
          ...(courseDuration ? { durationMonths: String(courseDuration) } : {}),
        }))
      }
    }
  }, [form.groupId, form.tariff, groups, courses])

  // When the user picks a tariff (without changing group), still update
  // durationMonths if the chosen tariff has its own per-tariff override.
  useEffect(() => {
    if (restoringRef.current) return
    if (!form.course || !form.tariff) return
    const c = courses.find(cc => cc.name === form.course)
    const tariffDur = c?.pricing?.[region]?.[form.tariff]?.durationMonths
    if (tariffDur && Number(tariffDur) > 0) {
      setForm(prev => ({ ...prev, durationMonths: String(Number(tariffDur)) }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.tariff, form.course, region])

  // Reset discount to "full" if the selected discount isn't offered by the new tariff
  useEffect(() => {
    if (form.discount === 'full') return
    const tariffPricing = selectedCourse?.pricing?.[region]?.[form.tariff]
    if (tariffPricing && !(form.discount in tariffPricing)) {
      setForm(prev => ({ ...prev, discount: 'full' }))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.tariff, form.course, region])

  // Auto-generate unique contract number
  const nextContractNumber = () => {
    const now = new Date()
    const month = String(now.getMonth() + 1).padStart(2, '0')
    const year = String(now.getFullYear()).slice(-2)
    // Count existing contracts this month to get next sequential number
    const prefix = `${month}/${year}`
    const existingThisMonth = payments.filter(p =>
      p.contractNumber && p.contractNumber.includes(`/${year}`)
    )
    const maxNum = existingThisMonth.reduce((max, p) => {
      const match = p.contractNumber.match(/^(\d+)\//)
      return match ? Math.max(max, parseInt(match[1])) : max
    }, 0)
    return `${maxNum + 1}/${prefix}`
  }
  useEffect(() => {
    if (!form.contractNumber) {
      const number = nextContractNumber()
      setForm(prev => prev.contractNumber ? prev : { ...prev, contractNumber: number })
    }
  }, [payments])

  // Declared after the auto-fill effects on purpose: effects run in order,
  // so they have all seen the flag by the time this clears it.
  useEffect(() => { restoringRef.current = false })

  const set = (field, value) => {
    touchedRef.current = true
    setForm(prev => ({ ...prev, [field]: value }))
  }

  // ─── Steps (new sale only) ────────────────────────────────────────────
  const stepped = form.type === 'income' && !isDoplata
  const [step, setStep] = useState(0)
  const formTopRef = useRef(null)
  const showStep = (n) => !stepped || step === n

  /** What is still missing on a step, as a message for the person — or null. */
  const stepError = (n) => {
    if (n === 0) {
      if (!form.clientName.trim()) return t('pay.err_name')
      if (!String(form.phone || '').trim()) return t('pay.err_phone')
    } else if (n === 1) {
      if (!form.course) return t('pay.err_course')
      if (!form.groupId || !groups.some(g => g.id === form.groupId)) return t('pay.err_group')
    } else if (n === 2) {
      if (!form.paymentDate) return t('pay.err_date')
      if (form.amount === '' || Number.isNaN(Number(form.amount)) || Number(form.amount) < 0) return t('pay.err_amount')
      if (planError()) return planError()
      if (splits.length > 0 && !splitsValid) return t('pay.err_splits')
      if (files.length === 0) return t('pay.err_files')
    }
    return null
  }
  const scrollToTop = () => formTopRef.current?.closest('.overflow-y-auto')?.scrollTo({ top: 0 })
  const goToStep = (target) => {
    // back — freely; forward — only past steps that are filled in
    for (let i = 0; i < target; i++) {
      const err = stepError(i)
      if (err) {
        setStep(i)
        if (i >= step) toast.error(err)
        scrollToTop()
        return false
      }
    }
    setStep(target)
    scrollToTop()
    return true
  }
  const goNext = () => goToStep(Math.min(LAST_STEP, step + 1))
  const goBack = () => { setStep(n => Math.max(0, n - 1)); scrollToTop() }
  // «Сохранить» appears where «Далее» was: a double click on «Далее» must
  // not land on it and save the sale by accident.
  const [saveArmed, setSaveArmed] = useState(true)
  useEffect(() => {
    if (step !== LAST_STEP) return
    setSaveArmed(false)
    const timer = setTimeout(() => setSaveArmed(true), 600)
    return () => clearTimeout(timer)
  }, [step])
  // Enter in a field goes on to the next step (on the last one it saves, as a form does)
  const onFormKeyDown = (e) => {
    if (!stepped || step >= LAST_STEP || e.key !== 'Enter' || e.target.tagName !== 'INPUT') return
    if (groupOpen || studentOpen) return // typing in a picker's search box
    e.preventDefault()
    goNext()
  }

  // ─── Draft ───────────────────────────────────────────────────────────
  const draftStore = draftStorageKey(user, draftKey || (preselectedStudentId ? `student:${preselectedStudentId}` : ''))
  const [draftOffer, setDraftOffer] = useState(() => (isDoplata ? null : readDraft(draftStore)))
  const [draftSavedAt, setDraftSavedAt] = useState(null)
  const discardDraft = () => {
    dropDraft(draftStore)
    setDraftOffer(null)
    setDraftSavedAt(null)
  }

  // Opened for a known client (from the student's card or a CRM deal): start
  // at the first step that still needs something instead of «Клиент».
  const autoStepDoneRef = useRef(false)
  useEffect(() => {
    if (autoStepDoneRef.current || !stepped || draftOffer) return
    if (!preselectedStudentId && !prefill) { autoStepDoneRef.current = true; return }
    if (preselectedStudentId && !form.clientName) return // the student's data is still being filled in
    autoStepDoneRef.current = true
    let first = 0
    while (first < 2 && !stepError(first)) first++
    if (first > 0) setStep(first)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.clientName, form.groupId, form.course, draftOffer, stepped])

  // A client typed in by hand who is already in the base (same phone)
  const knownByPhone = useMemo(() => {
    if (isDoplata || form.studentId) return null
    const tail = String(form.phone || '').replace(/\D/g, '').slice(-9)
    if (tail.length < 9) return null
    return students.find(s => s.status !== 'archived' && String(s.phone || '').replace(/\D/g, '').slice(-9) === tail) || null
  }, [form.phone, form.studentId, students, isDoplata])

  const restoreDraft = () => {
    const d = draftOffer
    if (!d) return
    restoringRef.current = true
    branchTouchedRef.current = !!d.branchTouched
    lastGroupIdRef.current = d.form.groupId || ''
    // someone may have taken the draft's contract number since
    const numberTaken = !!d.form.contractNumber && payments.some(p => p.contractNumber === d.form.contractNumber)
    setForm(prev => ({
      ...prev, ...d.form, type: 'income',
      contractNumber: numberTaken ? nextContractNumber() : (d.form.contractNumber || prev.contractNumber),
    }))
    setSplits(Array.isArray(d.splits) ? d.splits : [])
    setBonusCourses(Array.isArray(d.bonusCourses) ? d.bonusCourses : [])
    setSchedule(Array.isArray(d.schedule?.parts) ? d.schedule : EMPTY_SCHEDULE)
    if (typeof d.selectedTemplateId === 'string' && (d.selectedTemplateId === '' ? isDefaultTenant : customTemplates.some(tpl => tpl.id === d.selectedTemplateId))) {
      setSelectedTemplateId(d.selectedTemplateId)
    }
    setStep(Math.min(LAST_STEP, Math.max(0, Number(d.step) || 0)))
    touchedRef.current = true
    autoStepDoneRef.current = true
    setDraftOffer(null)
  }

  // Save as the form is filled in (not while an older draft is still on offer —
  // it would be overwritten before the person decided what to do with it)
  useEffect(() => {
    if (!stepped || !touchedRef.current || draftOffer || showReceipt) return
    const timer = setTimeout(() => {
      const savedAt = Date.now()
      writeDraft(draftStore, {
        savedAt, form, splits, schedule, bonusCourses, step, selectedTemplateId, branchTouched: branchTouchedRef.current,
      })
      setDraftSavedAt(savedAt)
    }, 500)
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form, splits, schedule, bonusCourses, step, selectedTemplateId, draftOffer, stepped, showReceipt])

  const handleFileAdd = (e) => {
    const selectedFiles = Array.from(e.target.files)
    const remainingSlots = MAX_FILES - files.length
    if (remainingSlots <= 0) {
      toast.error(t('paymentForm.file_limit_reached').replace('{max}', MAX_FILES))
      e.target.value = ''
      return
    }
    const toAdd = selectedFiles.slice(0, remainingSlots)
    if (selectedFiles.length > remainingSlots) {
      toast.error(t('paymentForm.file_limit_exceeded').replace('{max}', MAX_FILES).replace('{added}', remainingSlots))
    }
    toAdd.forEach(file => {
      if (file.size > 10 * 1024 * 1024) {
        toast.error(t('paymentForm.file_too_large').replace('{name}', file.name))
        return
      }
      // Store the raw File object — will be uploaded to Storage on submit
      setFiles(prev => {
        if (prev.length >= MAX_FILES) return prev
        return [...prev, {
          id: Date.now() + Math.random(),
          name: file.name,
          type: file.type,
          size: file.size,
          rawFile: file,
          preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
        }]
      })
    })
    e.target.value = ''
  }

  const removeFile = (fileId) => {
    setFiles(prev => prev.filter(f => f.id !== fileId))
  }

  const formatFileSize = (bytes) => {
    if (bytes < 1024) return bytes + ' B'
    if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' KB'
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB'
  }

  const getFileIcon = (type) => {
    if (type.startsWith('image/')) return <Image size={14} className="text-blue-500" />
    return <FileText size={14} className="text-orange-500" />
  }

  // Detect potential duplicate payments (same client + amount + date or close)
  const findDuplicates = () => {
    if (form.type !== 'income') return []
    const amount = Number(form.amount) || 0
    if (!amount) return []
    const date = form.paymentDate
    const phoneClean = (form.phone || '').replace(/\D/g, '')
    const nameClean = (form.clientName || '').trim().toLowerCase()
    if (!nameClean && !phoneClean) return []

    return payments.filter(p => {
      if (p.type !== 'income') return false
      // Exclude existing tranches (those are intentionally separate)
      // Match by name OR phone
      const pName = (p.student || '').trim().toLowerCase()
      const pPhone = (p.phone || '').replace(/\D/g, '')
      const nameMatch = nameClean && pName && pName === nameClean
      const phoneMatch = phoneClean && pPhone && pPhone === phoneClean
      if (!nameMatch && !phoneMatch) return false
      // Same amount
      if (Number(p.amount) !== amount) return false
      // Same date or within 1 day
      if (date && p.date) {
        const d1 = new Date(date)
        const d2 = new Date(p.date)
        const diffDays = Math.abs(d1 - d2) / (1000 * 60 * 60 * 24)
        if (diffDays > 1) return false
      }
      return true
    })
  }

  const handleSubmit = async (e) => {
    e.preventDefault()

    // ─── Guard against double-submit (ref is synchronous, state is async) ───
    if (submittingRef.current) {
      console.warn('PaymentForm: ignoring duplicate submit while previous is in progress')
      return
    }

    // New sale in steps: Enter in a field moves on; saving checks every
    // step and opens the first one that is not filled in (the browser's own
    // "required" check can't point at a field on a hidden step).
    if (stepped) {
      if (step < LAST_STEP) { goNext(); return }
      for (let i = 0; i <= LAST_STEP; i++) {
        const err = stepError(i)
        if (err) {
          setStep(i)
          toast.error(err)
          scrollToTop()
          return
        }
      }
    }

    if (planError()) {
      toast.error(planError())
      return
    }

    // Duplicate check (only for new income payments, not for explicit "doplata" mode)
    if (form.type === 'income' && !isDoplata && !bypassDuplicateRef.current) {
      const dupes = findDuplicates()
      if (dupes.length > 0) {
        setDuplicateWarning({ matches: dupes })
        return
      }
    }
    bypassDuplicateRef.current = false

    // Student is required for doplata (the picker is a custom combobox,
    // so the native select `required` no longer covers it)
    if (form.type === 'income' && isDoplata && !form.studentId) {
      toast.error('Выберите ученика для доплаты')
      return
    }

    // Group is required for new sales (not doplata)
    if (form.type === 'income' && !isDoplata && !form.groupId) {
      toast.error('Выберите группу для ученика')
      return
    }

    // Block save when splits are enabled but invalid (no manager picked,
    // duplicate manager, or shares don't sum to the payment total).
    if (splits.length > 0 && !splitsValid) {
      toast.error('Проверьте разделение продажи: каждому менеджеру нужна сумма, и сумма долей должна совпадать с общей.')
      return
    }

    // Lock out further submits immediately
    submittingRef.current = true
    setSubmitting(true)

    try {
    const selectedGroup = groups.find(g => g.id === form.groupId)
    let studentId = form.type === 'income' ? form.studentId || null : null

    // ─── Auto-create student if new client (no studentId selected) ───
    if (form.type === 'income' && !studentId && form.clientName) {
      // First: check if a student with the same phone already exists
      // (covers race condition where state hasn't refreshed yet OR repeated clicks)
      const phoneClean = (form.phone || '').replace(/\D/g, '')
      const nameClean = form.clientName.trim().toLowerCase()
      const existingStudent = students.find(s => {
        const sPhone = (s.phone || '').replace(/\D/g, '')
        const sName = (s.name || '').trim().toLowerCase()
        if (phoneClean && sPhone && sPhone === phoneClean) return true
        if (nameClean && sName && sName === nameClean && (sameBranch(s.branch, form.branch, branches) || !s.branch)) return true
        return false
      })
      if (existingStudent) {
        studentId = existingStudent.id
      } else try {
        const tariffOption = TARIFF_OPTIONS.find(to => to.value === form.tariff)
        const customTariffLabel = selectedCourse?.pricing?.[region]?.[form.tariff]?.label
        const tariffLabel = customTariffLabel || (tariffOption ? t(tariffOption.tKey) : form.tariff)
        const newStudent = await addStudent({
          name: form.clientName,
          phone: form.phone || '',
          course: form.course || '',
          branch: form.branch || 'tashkent',
          group: selectedGroup?.name || '',
          groupId: selectedGroup?.id || '',
          status: 'active',
          balance: 0,
          totalCoursePrice: courseFullPrice || 0,
          learningFormat: form.learningFormat || 'Оффлайн',
          tariff: tariffLabel,
          discount: form.discount || 'full',
          contractNumber: form.contractNumber || '',
          createdBy: user?.id || null,
          createdByName: user?.name || '',
          createdAt: new Date().toISOString(),
        })
        studentId = newStudent.id
      } catch (err) {
        console.error('Failed to auto-create student:', err)
      }
    }

    // ─── Update existing student's group if changed ───
    if (form.type === 'income' && studentId && selectedGroup) {
      try {
        const existingStudent = students.find(s => String(s.id) === String(studentId))
        if (existingStudent && existingStudent.group !== selectedGroup.name) {
          await updateStudent(studentId, {
            group: selectedGroup.name,
            groupId: selectedGroup.id,
            course: form.course || existingStudent.course,
            branch: form.branch || existingStudent.branch,
            learningFormat: form.learningFormat || existingStudent.learningFormat || 'Оффлайн',
            tariff: form.tariff || existingStudent.tariff || '',
          })
        }
      } catch (err) {
        console.error('Failed to update student group:', err)
      }
    }

    const tariffOpt = TARIFF_OPTIONS.find(to => to.value === form.tariff)
    const customLbl = selectedCourse?.pricing?.[region]?.[form.tariff]?.label
    const tariffLbl = customLbl || (tariffOpt ? t(tariffOpt.tKey) : form.tariff)
    const discountLbl = form.discount === 'full' || !form.discount
      ? t('paymentForm.discount_none')
      : `−${String(form.discount).replace(/^d/, '')}%`
    const paymentData = {
      type: form.type,
      student: form.type === 'income' ? form.clientName : form.expenseDescription,
      studentId,
      branch: form.branch,
      amount: Number(form.amount),
      method: form.method,
      date: form.paymentDate,
      course: form.course,
      group: selectedGroup?.name || '',
      courseStartDate: form.courseStartDate,
      debt: autoDebt,
      totalCoursePrice: totalCoursePrice || 0,
      contractNumber: form.contractNumber,
      tariff: tariffLbl,
      discount: discountLbl,
      learningFormat: form.learningFormat,
      comment: form.comment,
      phone: form.phone,
      nextPaymentDate,
      ...(planParts && { planParts: planParts.map(p => ({ date: p.date, amount: Number(p.amount) })) }),
      durationMonths: Number(form.durationMonths) || 3,
      schedule: form.schedule || '',
      passport: form.passport || '',
      contractLang: form.contractLang || 'uz',
      // Three-party contract
      isCompanyPayer: !!form.isCompanyPayer,
      payerCompanyName: form.payerCompanyName || '',
      payerCompanyInn: form.payerCompanyInn || '',
      payerCompanyAddress: form.payerCompanyAddress || '',
      payerCompanyDirector: form.payerCompanyDirector || '',
      payerCompanyBank: form.payerCompanyBank || '',
      payerCompanyPhone: form.payerCompanyPhone || '',
      templateId: selectedTemplateId || '',
      files: [], // placeholder — will be populated with Storage URLs after upload
      trancheNumber: studentPayments.length + 1,
      // Порог зачёта и итог: продажа засчитана, только если суммарная оплата
      // ученика этим платежом достигла месячной стоимости курса.
      monthlyPrice: monthlyCoursePrice || 0,
      countsAsSale,
      // Порог пройден, но договор ещё не подписан: продажа засчитается после подписи
      awaitingContract,
      managerId: user?.managerId || null,
      createdBy: user?.id || null,
      createdByName: user?.name || '',
      createdAt: new Date().toISOString(),
      // splits = [{ managerId, name, amount }] when this sale is shared
      // between several managers; revenue is then credited per share.
      splits: splits.length >= 2 ? splits.map(s => ({
        managerId: s.managerId,
        name: s.name,
        amount: Number(s.amount) || 0,
      })) : null,
      // 🎁 Promo bonus courses granted with this sale (VIP/Premium)
      bonusCourses: (!isDoplata && isPromoTariff && bonusCourses.length > 0) ? bonusCourses : null,
    }

    const saved = await addPayment(paymentData)

    // The sale is stored — its draft is no longer needed
    touchedRef.current = false
    dropDraft(draftStore)

    // LMS credentials returned directly from addPayment if account was created
    const lmsCredentials = saved?.lmsCredentials || null

    // 🎁 Grant promo bonus courses to the student (additive, non-fatal)
    if (!isDoplata && isPromoTariff && bonusCourses.length > 0 && studentId) {
      try {
        const existing = students.find(st => String(st.id) === String(studentId))
        const merged = [...new Set([...(existing?.bonusCourses || []), ...bonusCourses])]
        await updateStudent(String(studentId), { bonusCourses: merged })
      } catch (err) {
        console.warn('Bonus courses grant failed (sale still saved):', err)
      }
    }

    // ─── Show the receipt IMMEDIATELY — the sale is saved ───
    // Everything below (report stats, file uploads, notifications, contract)
    // is enrichment and runs in the background. Keeping the save button
    // spinning through a multi-MB Storage upload read as "app hangs".
    setSavedPayment({ ...paymentData, id: saved.id, lmsCredentials, files: [] })
    setShowReceipt(true)
    if (form.type === 'income') onSaved?.({ paymentId: saved.id, studentId: studentId ? String(studentId) : null })

    // Auto-update reports (background, best-effort)
    if (form.type === 'income') {
      const updateDailyReport = async () => {
        try {
          const paymentDate = new Date(form.paymentDate)
          const year = paymentDate.getFullYear()
          const month = paymentDate.getMonth() + 1
          const day = paymentDate.getDate()
          const monthKey = `${year}-${String(month).padStart(2, '0')}`
          const managerName = user?.name || ''

          if (managerName) {
            const tenantId = user?.tenantId || 'default'
            const docId = `${monthKey}_${tenantId}_${managerName}_${day}`
            const dailyRef = doc(db, 'reportDaily', docId)
            await setDoc(dailyRef, {
              monthKey,
              tenantId,
              manager: managerName,
              day,
              // Бронь (до месячного порога) и доплата не увеличивают продажи,
              // но деньги всегда попадают в выручку.
              sales: increment(countsAsSale ? 1 : 0),
              revenue: increment(Number(form.amount) || 0),
            }, { merge: true })
          }
        } catch (err) {
          console.error('Failed to update report:', err)
        }
      }
      updateDailyReport()
    }

    // ─── Upload attached files to Firebase Storage (background) ───
    // Patches the payment doc and the on-screen receipt when done.
    if (files.length > 0) {
      const uploadFiles = async () => {
        try {
          const tenantPath = user?.tenantId || 'default'
          const uploadedFiles = await Promise.all(files.map(async (f) => {
            if (!f.rawFile) return { id: f.id, name: f.name, type: f.type, size: f.size }
            const path = `${tenantPath}/payments/${saved.id}/${Date.now()}_${f.name}`
            const fileRef = storageRef(storage, path)
            await uploadBytes(fileRef, f.rawFile, { contentType: f.type })
            const url = await getDownloadURL(fileRef)
            return { id: f.id, name: f.name, type: f.type, size: f.size, url }
          }))
          updatePayment(saved.id, { files: uploadedFiles }).catch(() => {})
          setSavedPayment(prev => (prev && prev.id === saved.id) ? { ...prev, files: uploadedFiles } : prev)
        } catch (err) {
          console.warn('File upload failed, payment saved without attachments:', err)
        }
      }
      uploadFiles()
    }

    // ─── Notifications: fire IMMEDIATELY after saving ───
    // Decoupled from contract upload so they reliably go out for both new
    // sales and doplata, even if Firebase Storage hangs / fails / is missing.
    // The contract URL is enriched in a follow-up edit once the upload
    // finishes (best-effort; the manager already has the notification).
    if (form.type === 'income') {
      // Build manager sales fact for this month
      const now = new Date()
      const monthStart = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-01`
      const managerSalesThisMonth = payments.filter(p =>
        p.type === 'income' &&
        (p.managerId === user?.managerId || p.createdBy === user?.id) &&
        p.date >= monthStart
      )
      // «N-я продажа» считает только зачтённые продажи (месячный порог),
      // брони и доплаты дают деньги, но не номер продажи.
      const countedIds = computeCountedSaleIds(payments)
      const countedBefore = managerSalesThisMonth.filter(p => countedIds.has(p.id)).length
      const thisMonthCount = countedBefore + (countsAsSale ? 1 : 0)
      const thisMonthRevenue = managerSalesThisMonth.reduce((s, p) => s + (Number(p.amount) || 0), 0) + Number(form.amount)
      const fmtRev = (n) => Number(n).toLocaleString('ru-RU').replace(/,/g, ' ')
      const salesFact = countsAsSale
        ? `${thisMonthCount}-я продажа | ${fmtRev(thisMonthRevenue)} сум за месяц`
        : awaitingContract
        ? `Продажа будет засчитана после подписания договора | ${fmtRev(thisMonthRevenue)} сум за месяц`
        : `${isDoplata ? 'Доплата' : 'Предоплата (бронь), в продажи не зачтена'} | ${fmtRev(thisMonthRevenue)} сум за месяц`

      // 🎉 Victory moment: confetti + jackpot count-up + plan progress + sound
      setCelebration({
        amount: Number(form.amount) || 0,
        salesCount: countsAsSale ? thisMonthCount : 0,
        title: countsAsSale ? null
          : awaitingContract ? 'Оплата принята! Продажа засчитается после подписания договора'
          : (isDoplata ? 'Доплата принята!' : 'Предоплата принята!'),
        planRevenue: user?.managerId ? getSalesPlan(user.managerId) : 0,
        prevRevenue: thisMonthRevenue - (Number(form.amount) || 0),
        newRevenue: thisMonthRevenue,
      })

      // Resolve a canonical slug for the manager's branch — branch docs in
      // new tenants have random Firestore ids, but the Telegram chat config
      // is keyed by canonical slugs (tashkent / samarkand / fergana / …).
      const managerBranchId = (user?.branch && user.branch !== 'all') ? user.branch : form.branch
      const managerBranchObj = branches.find(b => b.id === managerBranchId)
      const managerBranchSlug = branchToSlug(managerBranchObj) || branchToSlug(managerBranchId)

      // Push to Telegram group (non-blocking, contractUrl filled in later)
      try {
        pushSaleToTelegram({
          clientName: form.clientName,
          phone: form.phone,
          course: form.course,
          group: selectedGroup?.name || '',
          amount: Number(form.amount),
          method: form.method,
          date: form.paymentDate,
          courseStartDate: form.courseStartDate,
          branch: managerBranchId,
          branchKey: managerBranchSlug,
          tariff: tariffLbl,
          discount: discountLbl,
          contractNumber: form.contractNumber,
          debt: autoDebt,
          totalCoursePrice: courseFullPrice || 0,
          trancheNumber: studentPayments.length + 1,
          // для тега: платёж, прошедший порог, — #Оплата, даже пока договор
          // не подписан (это видно из строки salesFact)
          countsAsSale: countsAsSale || awaitingContract,
          managerName: user?.name || '',
          salesFact,
          comment: form.comment,
          learningFormat: form.learningFormat,
          contractUrl: null,
        }).then(result => {
          if (result.success) {
            console.log('Sale notification sent to Telegram:', result.messageId)
            updatePayment(saved.id, {
              telegramSent: true,
              telegramSentAt: new Date().toISOString(),
              telegramMessageId: result.messageId || null,
            }).catch(e => console.warn('Failed to mark telegramSent:', e))
          } else {
            console.warn('Telegram notification skipped:', result.error)
          }
        }).catch(e => console.error('Telegram push threw:', e))
      } catch (e) {
        console.error('Telegram push sync error:', e)
      }
    }

    // ─── Auto-generate contract & upload (parallel, best-effort) ───
    // Runs in the background. Persists contractUrl on the payment record
    // when it finishes; the Telegram message has already gone out.
    if (form.type === 'income' && !isDoplata) {
      (async () => {
        try {
          const contractData = {
            clientName: form.clientName,
            passport: form.passport || '',
            phone: form.phone,
            course: form.course,
            amount: courseFullPrice || totalCoursePrice || Number(form.amount) || 0,
            tariff: form.tariff,
            contractNumber: form.contractNumber,
            contractDate: form.paymentDate,
            courseStartDate: form.courseStartDate,
            durationMonths: Number(form.durationMonths) || 3,
            schedule: form.schedule || '',
            learningFormat: form.learningFormat,
            lang: form.contractLang || 'uz',
            isCompanyPayer: !!form.isCompanyPayer,
            payerCompanyName: form.payerCompanyName || '',
            payerCompanyInn: form.payerCompanyInn || '',
            payerCompanyAddress: form.payerCompanyAddress || '',
            payerCompanyDirector: form.payerCompanyDirector || '',
            payerCompanyBank: form.payerCompanyBank || '',
            payerCompanyPhone: form.payerCompanyPhone || '',
          }
          const selectedTpl = customTemplates.find(t => t.id === selectedTemplateId)
          if (!selectedTpl && !isDefaultTenant) {
            console.warn('Non-default tenant without custom template — skipping contract generation.')
            return
          }
          const { blob, fileName } = selectedTpl
            ? await renderTemplateBlob(selectedTpl, contractData)
            : await buildContractBlob(contractData)
          const safeNumber = (form.contractNumber || `sale_${saved.id}`).replace(/[^\w-]/g, '_')
          const tenantPath = user?.tenantId || 'default'
          const storagePath = `${tenantPath}/contracts/${safeNumber}_${Date.now()}_${fileName}`
          const fileRef = storageRef(storage, storagePath)
          await uploadBytes(fileRef, blob, {
            contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
            customMetadata: {
              paymentId: saved.id,
              contractNumber: form.contractNumber || '',
              clientName: form.clientName || '',
            },
          })
          const url = await getDownloadURL(fileRef)
          updatePayment(saved.id, { contractUrl: url, contractFileName: fileName })
            .catch(e => console.warn('Failed to persist contractUrl on payment:', e))
        } catch (err) {
          console.error('Contract upload failed:', err)
        }
      })()
    }
    } catch (err) {
      console.error('PaymentForm submit failed:', err)
      const msg = err?.code === 'permission-denied'
        ? 'Нет прав для сохранения. Проверьте App Check / Firestore правила.'
        : err?.message?.includes('bytes')
          ? 'Файл(ы) слишком большие. Попробуйте прикрепить фото меньшего размера.'
          : `Не удалось сохранить продажу: ${err?.message || 'неизвестная ошибка'}`
      toast.error(msg)
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }

  const handlePrint = () => {
    window.print()
  }

  const handleGenerateContract = async () => {
    setGeneratingContract(true)
    try {
      const payment = savedPayment || {}
      const contractData = {
        clientName: payment.student || form.clientName,
        passport: form.passport || '',
        phone: payment.phone || form.phone,
        course: payment.course || form.course,
        courseDetails: '',
        amount: payment.totalCoursePrice || totalCoursePrice || payment.amount || Number(form.amount) || 0,
        tariff: payment.tariff || form.tariff,
        contractNumber: payment.contractNumber || form.contractNumber,
        contractDate: payment.date || form.paymentDate,
        courseStartDate: payment.courseStartDate || form.courseStartDate,
        durationMonths: Number(form.durationMonths) || 3,
        schedule: form.schedule || '',
        learningFormat: payment.learningFormat || form.learningFormat,
        lang: payment.contractLang || form.contractLang || 'uz',
        // Three-party (company payer)
        isCompanyPayer: !!(payment.isCompanyPayer ?? form.isCompanyPayer),
        payerCompanyName: payment.payerCompanyName || form.payerCompanyName || '',
        payerCompanyInn: payment.payerCompanyInn || form.payerCompanyInn || '',
        payerCompanyAddress: payment.payerCompanyAddress || form.payerCompanyAddress || '',
        payerCompanyDirector: payment.payerCompanyDirector || form.payerCompanyDirector || '',
        payerCompanyBank: payment.payerCompanyBank || form.payerCompanyBank || '',
        payerCompanyPhone: payment.payerCompanyPhone || form.payerCompanyPhone || '',
      }
      const selectedTpl = customTemplates.find(t => t.id === (payment.templateId || selectedTemplateId))
      if (selectedTpl) {
        await renderTemplateAndDownload(selectedTpl, contractData)
      } else if (isDefaultTenant) {
        await generateContract(contractData)
      } else {
        toast.error('Для вашей школы не загружен шаблон договора. Добавьте его в разделе «Шаблоны договоров».')
      }
    } catch (err) {
      console.error('Contract generation failed:', err)
      toast.error(t('paymentForm.error_contract'))
    }
    setGeneratingContract(false)
  }

  // ========== Receipt View ==========
  if (showReceipt && savedPayment) {
    return (
      <div className="space-y-4">
        {celebration && (
          <SaleCelebration {...celebration} onClose={() => setCelebration(null)} />
        )}
        <div className="flex items-center gap-2 text-emerald-600 mb-2">
          <Receipt size={20} />
          <span className="font-semibold">{t('paymentForm.receipt_success')}</span>
        </div>

        <div id="payment-receipt" className="border border-slate-200 rounded-xl p-4 sm:p-6 bg-white space-y-3 text-sm">
          <div className="text-center border-b border-slate-200 pb-3 mb-3">
            <Logo size="md" variant="dark" />
            <p className="text-slate-500 text-xs mt-1">{branches.find(b => b.id === savedPayment.branch)?.name} — {t('paymentForm.receipt_title')}</p>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="text-slate-500">{t('paymentForm.receipt_payment_date')}</div>
            <div className="font-medium">{savedPayment.date}</div>

            {savedPayment.courseStartDate && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_course_start')}</div>
                <div className="font-medium">{savedPayment.courseStartDate}</div>
              </>
            )}

            <div className="text-slate-500">{t('paymentForm.receipt_client_name')}</div>
            <div className="font-medium">{savedPayment.student}</div>

            <div className="text-slate-500">{t('paymentForm.receipt_group')}</div>
            <div className="font-medium">{savedPayment.group || '—'}</div>

            <div className="text-slate-500">{t('paymentForm.receipt_course')}</div>
            <div className="font-medium">{savedPayment.course}</div>

            <div className="text-slate-500">{t('paymentForm.receipt_method')}</div>
            <div className="font-medium">{savedPayment.method}</div>

            <div className="text-slate-500">{t('paymentForm.receipt_tranche')}</div>
            <div className="font-medium">{savedPayment.trancheNumber}</div>

            <div className="text-slate-500">{t('paymentForm.receipt_amount')}</div>
            <div className="font-bold text-emerald-600">{formatCurrency(savedPayment.amount)}</div>

            {Array.isArray(savedPayment.bonusCourses) && savedPayment.bonusCourses.length > 0 && (
              <>
                <div className="text-slate-500">🎁 Бонусные курсы</div>
                <div className="font-medium text-violet-600">{savedPayment.bonusCourses.join(' + ')}</div>
              </>
            )}

            {totalCoursePrice > 0 && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_course_price')}</div>
                <div className="font-medium">{formatCurrency(totalCoursePrice)}</div>

                <div className="text-slate-500">{t('paymentForm.receipt_total_paid')}</div>
                <div className="font-medium">{formatCurrency(totalPaid + savedPayment.amount)}</div>
              </>
            )}

            {savedPayment.debt > 0 && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_remaining')}</div>
                <div className="font-bold text-red-500">{formatCurrency(savedPayment.debt)}</div>
              </>
            )}

            {savedPayment.nextPaymentDate && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_next_payment')}</div>
                <div className="font-medium text-blue-600">{savedPayment.nextPaymentDate}</div>
              </>
            )}

            {savedPayment.contractNumber && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_contract')}</div>
                <div className="font-medium">{savedPayment.contractNumber}</div>
              </>
            )}

            {savedPayment.contractNumber && savedPayment.id && (
              <>
                <div className="text-slate-500">Ссылка на договор</div>
                <div className="font-medium">
                  <a href={`${window.location.origin}/contract/${savedPayment.id}`}
                    target="_blank" rel="noopener noreferrer"
                    className="text-blue-600 hover:text-blue-800 underline text-xs break-all">
                    {window.location.origin}/contract/{savedPayment.id}
                  </a>
                </div>
              </>
            )}

            {savedPayment.phone && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_phone')}</div>
                <div className="font-medium">{savedPayment.phone}</div>
              </>
            )}

            {(savedPayment.learningFormat || savedPayment.tariff) && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_format')}</div>
                <div className="font-medium">{savedPayment.learningFormat} ({savedPayment.tariff})</div>
              </>
            )}

            {savedPayment.discount && savedPayment.discount !== t('paymentForm.discount_none') && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_discount')}</div>
                <div className="font-medium text-emerald-600">{savedPayment.discount}</div>
              </>
            )}

            {savedPayment.totalCoursePrice > 0 && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_course_price')}</div>
                <div className="font-bold text-blue-600">{formatCurrency(savedPayment.totalCoursePrice)}</div>
              </>
            )}

            {savedPayment.debt > 0 && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_remaining')}</div>
                <div className="font-bold text-red-500">{formatCurrency(savedPayment.debt)}</div>
              </>
            )}

            {savedPayment.comment && (
              <>
                <div className="text-slate-500">{t('paymentForm.receipt_comment')}</div>
                <div className="font-medium">{savedPayment.comment}</div>
              </>
            )}
          </div>

          {savedPayment.files && savedPayment.files.length > 0 && (
            <div className="border-t border-slate-200 pt-3 mt-3">
              <p className="text-xs text-slate-500 mb-2">{t('paymentForm.receipt_files')} {savedPayment.files.length}</p>
              <div className="flex flex-wrap gap-1">
                {savedPayment.files.map(f => (
                  fileSrc(f)
                    ? <a key={f.id} {...fileLinkProps(f)} className="text-xs bg-slate-100 px-2 py-1 rounded text-blue-600 hover:underline">{f.name}</a>
                    : <span key={f.id} className="text-xs bg-slate-100 px-2 py-1 rounded">{f.name}</span>
                ))}
              </div>
            </div>
          )}

          {/* LMS Account Credentials — shown on first payment */}
          {savedPayment.lmsCredentials && (
            <div className="border-t border-blue-200 bg-blue-50 rounded-xl p-4 mt-3">
              <div className="flex items-center gap-2 mb-2">
                <Monitor size={16} className="text-blue-600" />
                <p className="text-sm font-bold text-blue-800">{t('paymentForm.lms_credentials_title')}</p>
              </div>
              {savedPayment.lmsCredentials.password && <p className="text-xs text-blue-600 mb-3">{t('paymentForm.lms_credentials_note')}</p>}
              <div className="grid grid-cols-2 gap-2 bg-white rounded-lg p-3 border border-blue-200">
                <div className="text-slate-500 text-sm">{t('paymentForm.lms_login')}</div>
                <div className="font-bold text-slate-900 text-sm font-mono">{savedPayment.lmsCredentials.login}</div>
                {savedPayment.lmsCredentials.password && <>
                  <div className="text-slate-500 text-sm">{t('paymentForm.lms_password')}</div>
                  <div className="font-bold text-slate-900 text-sm font-mono">{savedPayment.lmsCredentials.password}</div>
                </>}
              </div>
              <p className="text-xs text-blue-600 mt-2">
                {t(savedPayment.lmsCredentials.password ? 'lmsAccount.shown_once' : 'lmsAccount.has_password')}
              </p>
            </div>
          )}

          <div className="border-t border-dashed border-slate-300 pt-3 mt-3 text-center text-xs text-slate-400">
            Квитанция #{savedPayment.id} &middot; {new Date().toLocaleString('ru-RU')}
          </div>
        </div>

        {/* Contract Link */}
        {savedPayment.contractNumber && savedPayment.id && (
          <div className="bg-blue-50 border border-blue-200 rounded-xl p-4">
            <p className="text-sm font-semibold text-blue-800 mb-2">📋 Ссылка для подписания договора</p>
            <p className="text-xs text-blue-600 mb-3">Отправьте эту ссылку клиенту для электронного подписания договора:</p>
            <div className="flex items-center gap-2">
              <input type="text" readOnly
                value={`${window.location.origin}/contract/${savedPayment.id}`}
                className="flex-1 bg-white border border-blue-300 rounded-lg px-3 py-2 text-xs text-slate-700 font-mono"
              />
              <button onClick={() => {
                navigator.clipboard.writeText(`${window.location.origin}/contract/${savedPayment.id}`)
                const btn = document.getElementById('copy-link-btn')
                if (btn) { btn.textContent = '✓'; setTimeout(() => { btn.textContent = 'Копировать' }, 1500) }
              }}
                id="copy-link-btn"
                className="px-3 py-2 bg-blue-600 text-white text-xs font-medium rounded-lg hover:bg-blue-700 transition-colors whitespace-nowrap">
                Копировать
              </button>
            </div>
          </div>
        )}

        {/* Signature Pad */}
        {savedPayment.contractNumber && !signatureData && (
          <div className="border-t border-slate-200 pt-3 mt-3">
            <p className="text-xs font-semibold text-slate-500 uppercase mb-2">Электронная подпись клиента</p>
            {!signing ? (
              <button onClick={() => {
                setSigning(true)
                setTimeout(() => {
                  const canvas = canvasRef.current
                  if (canvas) {
                    const ctx = canvas.getContext('2d')
                    ctx.lineWidth = 2
                    ctx.lineCap = 'round'
                    ctx.strokeStyle = '#1e40af'
                  }
                }, 100)
              }}
                className="w-full py-3 border-2 border-dashed border-blue-300 rounded-lg text-sm text-blue-600 font-medium hover:bg-blue-50 transition-colors">
                ✍ Нажмите для подписи
              </button>
            ) : (
              <div className="space-y-2">
                <canvas ref={canvasRef} width={400} height={120}
                  className="w-full border border-blue-300 rounded-lg bg-white cursor-crosshair touch-none"
                  onMouseDown={(e) => {
                    isDrawingRef.current = true
                    const canvas = canvasRef.current
                    const rect = canvas.getBoundingClientRect()
                    const ctx = canvas.getContext('2d')
                    ctx.beginPath()
                    ctx.moveTo((e.clientX - rect.left) * (canvas.width / rect.width), (e.clientY - rect.top) * (canvas.height / rect.height))
                  }}
                  onMouseMove={(e) => {
                    if (!isDrawingRef.current) return
                    const canvas = canvasRef.current
                    const rect = canvas.getBoundingClientRect()
                    const ctx = canvas.getContext('2d')
                    ctx.lineTo((e.clientX - rect.left) * (canvas.width / rect.width), (e.clientY - rect.top) * (canvas.height / rect.height))
                    ctx.stroke()
                  }}
                  onMouseUp={() => { isDrawingRef.current = false }}
                  onMouseLeave={() => { isDrawingRef.current = false }}
                  onTouchStart={(e) => {
                    isDrawingRef.current = true
                    const canvas = canvasRef.current
                    const rect = canvas.getBoundingClientRect()
                    const ctx = canvas.getContext('2d')
                    const touch = e.touches[0]
                    ctx.beginPath()
                    ctx.moveTo((touch.clientX - rect.left) * (canvas.width / rect.width), (touch.clientY - rect.top) * (canvas.height / rect.height))
                  }}
                  onTouchMove={(e) => {
                    if (!isDrawingRef.current) return
                    e.preventDefault()
                    const canvas = canvasRef.current
                    const rect = canvas.getBoundingClientRect()
                    const ctx = canvas.getContext('2d')
                    const touch = e.touches[0]
                    ctx.lineTo((touch.clientX - rect.left) * (canvas.width / rect.width), (touch.clientY - rect.top) * (canvas.height / rect.height))
                    ctx.stroke()
                  }}
                  onTouchEnd={() => { isDrawingRef.current = false }}
                />
                <div className="flex gap-2">
                  <button onClick={() => {
                    const canvas = canvasRef.current
                    const ctx = canvas.getContext('2d')
                    ctx.clearRect(0, 0, canvas.width, canvas.height)
                  }}
                    className="px-3 py-1.5 text-xs text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200">Очистить</button>
                  <button onClick={async () => {
                    const canvas = canvasRef.current
                    const data = canvas.toDataURL('image/png')
                    setSignatureData(data)
                    setSigning(false)
                    if (savedPayment?.id) {
                      try {
                        await updatePayment(savedPayment.id, { signatureData: data, contractSigned: true })
                      } catch (err) { console.error('Failed to save signature:', err) }
                    }
                  }}
                    className="px-3 py-1.5 text-xs text-white bg-emerald-600 rounded-lg hover:bg-emerald-700 font-medium">✓ Подтвердить подпись</button>
                </div>
              </div>
            )}
          </div>
        )}

        {signatureData && (
          <div className="border-t border-emerald-200 bg-emerald-50 rounded-lg p-3 mt-3">
            <div className="flex items-center gap-2 mb-2">
              <span className="text-emerald-600 text-sm font-medium">✓ Договор подписан электронно</span>
            </div>
            <img src={signatureData} alt="Подпись" className="h-12 object-contain" />
          </div>
        )}

        <div className="grid grid-cols-2 gap-2 pt-2 sm:flex sm:justify-end sm:gap-3 sm:flex-wrap">
          <button onClick={handleGenerateContract} disabled={generatingContract}
            className="flex items-center justify-center gap-2 px-4 py-2.5 sm:py-2 text-sm font-medium text-purple-700 bg-purple-100 rounded-lg hover:bg-purple-200 transition-colors disabled:opacity-50">
            <FileDown size={16} />
            {generatingContract ? t('paymentForm.btn_generating') : t('paymentForm.btn_generate_contract')}
          </button>
          <button onClick={handlePrint} className="flex items-center justify-center gap-2 px-4 py-2.5 sm:py-2 text-sm font-medium text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors">
            <Printer size={16} />
            {t('paymentForm.btn_print')}
          </button>
          <button onClick={onClose} className="col-span-2 px-4 py-2.5 sm:py-2 text-sm font-medium text-white bg-blue-600 rounded-lg hover:bg-blue-700 transition-colors">
            {t('paymentForm.btn_done')}
          </button>
        </div>
      </div>
    )
  }

  // ========== Form View ==========
  return (
    <>
    <form onSubmit={handleSubmit} onKeyDown={onFormKeyDown} noValidate={stepped} className="space-y-4">
      <div ref={formTopRef} hidden />

      {/* An unfinished sale saved earlier in this browser */}
      {draftOffer && stepped && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5">
          <History size={16} className="text-amber-600 shrink-0" />
          <div className="flex-1 min-w-[12rem]">
            <p className="text-sm font-medium text-amber-900">
              {t('pay.draft_found', { date: new Date(draftOffer.savedAt).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) })}
            </p>
            <p className="text-xs text-amber-700 truncate">
              {[draftOffer.form.clientName, draftOffer.form.course, draftOffer.form.amount && formatCurrency(Number(draftOffer.form.amount))].filter(Boolean).join(' · ') || t('pay.draft_untitled')}
              {' · '}{t('pay.draft_files_note')}
            </p>
          </div>
          <div className="flex gap-2 shrink-0">
            <button type="button" onClick={discardDraft}
              className="px-3 py-1.5 text-xs font-medium text-amber-800 rounded-lg hover:bg-amber-100">
              {t('pay.draft_discard')}
            </button>
            <button type="button" onClick={restoreDraft}
              className="px-3 py-1.5 text-xs font-semibold text-white bg-amber-600 rounded-lg hover:bg-amber-700">
              {t('pay.draft_restore')}
            </button>
          </div>
        </div>
      )}

      {/* Type selector — only show expense tab if user has permission & not doplata */}
      <div hidden={stepped && step > 0}>
      {isDoplata ? (
        <div className="bg-blue-50 rounded-lg py-2.5 px-4 text-sm font-medium text-blue-700 text-center">
          {t('paymentForm.doplata_title')}
        </div>
      ) : canExpenses ? (
        <div className="flex gap-2">
          <button type="button" onClick={() => set('type', 'income')}
            className={`flex-1 py-2.5 rounded-lg text-sm font-medium transition-colors ${form.type === 'income' ? 'bg-emerald-600 text-white shadow-sm' : 'bg-slate-100 text-slate-600'}`}>
            {t('paymentForm.type_income')}
          </button>
          <button type="button" onClick={() => set('type', 'expense')}
            className={`flex-1 py-2.5 rounded-lg text-sm font-medium transition-colors ${form.type === 'expense' ? 'bg-red-600 text-white shadow-sm' : 'bg-slate-100 text-slate-600'}`}>
            {t('paymentForm.type_expense')}
          </button>
        </div>
      ) : (
        <div className="bg-emerald-50 rounded-lg py-2.5 px-4 text-sm font-medium text-emerald-700 text-center">
          {t('paymentForm.type_income')}
        </div>
      )}
      </div>

      {/* Steps of a new sale: where you are, what is done; a click goes there */}
      {stepped && (
        <ol className="flex items-start gap-1" aria-label={t('pay.steps')}>
          {STEPS.map((st, i) => {
            const done = i < step && !stepError(i)
            const current = i === step
            return (
              <li key={st.id} className="flex-1 min-w-0">
                <button type="button" onClick={() => goToStep(i)} aria-current={current ? 'step' : undefined}
                  className="w-full flex flex-col items-center gap-1 group">
                  <span className="flex items-center w-full">
                    <span className={`h-0.5 flex-1 ${i === 0 ? 'opacity-0' : i <= step ? 'bg-emerald-500' : 'bg-slate-200'}`} />
                    <span className={`shrink-0 w-7 h-7 rounded-full flex items-center justify-center text-xs font-bold transition-colors ${
                      current ? 'bg-emerald-600 text-white ring-4 ring-emerald-100'
                        : done ? 'bg-emerald-500 text-white'
                        : 'bg-slate-100 text-slate-500 group-hover:bg-slate-200'
                    }`}>
                      {done ? <Check size={14} /> : i + 1}
                    </span>
                    <span className={`h-0.5 flex-1 ${i === LAST_STEP ? 'opacity-0' : i < step ? 'bg-emerald-500' : 'bg-slate-200'}`} />
                  </span>
                  <span className={`text-[11px] sm:text-xs leading-tight text-center truncate max-w-full ${current ? 'font-semibold text-slate-900' : 'text-slate-500'}`}>
                    {t(st.tKey)}
                  </span>
                </button>
              </li>
            )
          })}
        </ol>
      )}

      {/* What has been chosen so far — stays in sight on the later steps */}
      {stepped && step > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 rounded-lg bg-slate-50 border border-slate-100 px-3 py-2 text-xs text-slate-600">
          <span className="font-semibold text-slate-800">{form.clientName || '—'}</span>
          {form.phone && <span>· {form.phone}</span>}
          {step > 1 && form.course && <span>· {form.course}</span>}
          {step > 1 && form.groupId && <span>· {groups.find(g => g.id === form.groupId)?.name}</span>}
          {step > 1 && courseFullPrice > 0 && <span className="font-semibold text-blue-700">· {formatCurrency(courseFullPrice)}</span>}
          {step > 2 && form.amount !== '' && <span className="font-semibold text-emerald-700">· {t('pay.summary_paying', { sum: formatCurrency(Number(form.amount) || 0) })}</span>}
          {step > 2 && <span>· {form.method}</span>}
          {step > 2 && totalCoursePrice > 0 && autoDebt > 0 && <span className="text-red-600">· {t('pay.summary_debt', { sum: formatCurrency(autoDebt) })}</span>}
          {step > 2 && planParts?.length > 1 && <span>· {t('plan.summary', { n: planParts.length })}</span>}
          {step > 2 && nextPaymentDate && <span>· {t('pay.summary_next', { date: nextPaymentDate })}</span>}
        </div>
      )}

      {form.type === 'income' ? (
        <div className="space-y-4">

          {/* ═══ DOPLATA MODE: simplified — just pick student ═══ */}
          {isDoplata ? (
            <>
              {/* Student selector — required */}
              <div className="bg-blue-50 rounded-lg p-4 space-y-3">
                <h4 className="text-xs font-semibold text-blue-700 uppercase tracking-wide">{t('paymentForm.select_student_doplata')}</h4>
                {(() => {
                  const q = studentSearch.trim().toLowerCase()
                  const visible = !q ? branchStudents : branchStudents.filter(s => {
                    const hay = [s.name, s.course, s.group, s.phone].filter(Boolean).join(' ').toLowerCase()
                    return hay.includes(q)
                  })
                  return (
                    <div className="relative" ref={studentDropdownRef}>
                      <button
                        type="button"
                        onClick={() => { setStudentOpen(o => !o); if (!studentOpen) setStudentSearch('') }}
                        className={`w-full px-3 py-2 bg-white border rounded-lg text-sm flex items-center justify-between gap-2 transition-colors
                          ${studentOpen ? 'border-blue-400 ring-2 ring-blue-100' : 'border-blue-200 hover:border-blue-300'}`}>
                        <span className={`truncate text-left ${selectedStudent ? 'text-slate-900' : 'text-slate-400'}`}>
                          {selectedStudent
                            ? `${selectedStudent.name} — ${selectedStudent.course}${selectedStudent.group ? ` (${selectedStudent.group})` : ''}`
                            : t('paymentForm.select_student')}
                        </span>
                        <ChevronDown size={14} className={`text-slate-400 transition-transform flex-shrink-0 ${studentOpen ? 'rotate-180' : ''}`} />
                      </button>
                      {studentOpen && (
                        <div className="absolute top-full left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-xl z-20 overflow-hidden">
                          <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-100 bg-slate-50">
                            <Search size={14} className="text-slate-400 flex-shrink-0" />
                            <input
                              type="text"
                              autoFocus
                              value={studentSearch}
                              onChange={e => setStudentSearch(e.target.value)}
                              placeholder="Поиск по имени, курсу, группе, телефону…"
                              className="flex-1 bg-transparent outline-none text-sm placeholder:text-slate-400"
                            />
                            {studentSearch && (
                              <button type="button" onClick={() => setStudentSearch('')}
                                className="text-slate-400 hover:text-slate-600">
                                <X size={14} />
                              </button>
                            )}
                          </div>
                          <div className="max-h-72 overflow-y-auto">
                            {visible.length === 0 ? (
                              <div className="px-3 py-6 text-center text-sm text-slate-400">
                                Ничего не найдено
                              </div>
                            ) : visible.map(s => {
                              const isSelected = String(form.studentId) === String(s.id)
                              return (
                                <button
                                  key={s.id}
                                  type="button"
                                  onClick={() => {
                                    set('studentId', String(s.id))
                                    setStudentOpen(false)
                                    setStudentSearch('')
                                  }}
                                  className={`w-full text-left px-3 py-2 hover:bg-blue-50 flex items-start gap-2 border-b border-slate-50 last:border-b-0 transition-colors
                                    ${isSelected ? 'bg-blue-50' : ''}`}>
                                  <div className="flex-1 min-w-0">
                                    <div className="text-sm font-medium text-slate-900 truncate">{s.name}</div>
                                    <div className="text-xs text-slate-500 truncate">
                                      {s.course}
                                      {s.group ? ` · ${s.group}` : ''}
                                      {s.phone ? ` · ${s.phone}` : ''}
                                    </div>
                                  </div>
                                  {isSelected && <Check size={14} className="text-blue-600 flex-shrink-0 mt-1" />}
                                </button>
                              )
                            })}
                          </div>
                          <div className="px-3 py-1.5 bg-slate-50 border-t border-slate-100 text-[10px] text-slate-400 text-center">
                            {visible.length} {visible.length === 1 ? 'ученик' : visible.length >= 2 && visible.length <= 4 ? 'ученика' : 'учеников'}
                            {q && ` · фильтр: "${studentSearch}"`}
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })()}

                {/* Student info card */}
                {selectedStudent && (
                  <div className="bg-white rounded-lg p-3 border border-blue-100 text-sm space-y-1">
                    <div className="flex justify-between"><span className="text-slate-500">{t('paymentForm.student_label')}</span><span className="font-semibold">{selectedStudent.name}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">{t('paymentForm.course_label')}</span><span className="font-medium">{selectedStudent.course}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">{t('paymentForm.group_label')}</span><span className="font-medium">{selectedStudent.group || '—'}</span></div>
                    <div className="flex justify-between"><span className="text-slate-500">{t('paymentForm.phone_label')}</span><span className="font-medium">{selectedStudent.phone || '—'}</span></div>
                  </div>
                )}
              </div>

              {/* Tranche history */}
              {form.studentId && (
                <div className="bg-slate-50 rounded-lg p-4 space-y-3">
                  <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">
                    {t('paymentForm.payment_history')} ({studentPayments.length} {studentPayments.length === 1 ? t('paymentForm.tranche') : studentPayments.length < 5 ? t('paymentForm.tranches_few') : t('paymentForm.tranches_many')})
                  </h4>

                  {studentPayments.length > 0 ? (
                    <div className="space-y-2">
                      {studentPayments
                        .sort((a, b) => (a.date || '').localeCompare(b.date || ''))
                        .map((p, idx) => (
                        <div key={p.id || idx} className="flex items-center justify-between bg-white rounded-lg px-3 py-2 border border-slate-200">
                          <div className="flex items-center gap-3 min-w-0">
                            <span className="w-6 h-6 rounded-full bg-emerald-100 text-emerald-700 text-xs font-bold flex items-center justify-center flex-shrink-0">
                              {idx + 1}
                            </span>
                            <div className="min-w-0">
                              <div className="text-sm font-medium text-slate-700">{formatCurrency(p.amount)}</div>
                              <div className="text-xs text-slate-400">{p.date} · {p.method}</div>
                            </div>
                          </div>
                          {p.files && p.files.length > 0 && (
                            <span className="text-xs text-blue-500 flex items-center gap-1"><Paperclip size={10} />{p.files.length}</span>
                          )}
                        </div>
                      ))}
                    </div>
                  ) : (
                    <p className="text-sm text-slate-400 italic">{t('paymentForm.no_payments_yet')}</p>
                  )}

                  {/* Summary */}
                  <div className="bg-white rounded-lg p-3 border border-emerald-200 space-y-1">
                    <div className="flex justify-between text-sm">
                      <span className="text-slate-500">{t('paymentForm.total_paid')}</span>
                      <span className="font-bold text-emerald-600">{formatCurrency(totalPaid)}</span>
                    </div>
                    {totalCoursePrice > 0 && (
                      <>
                        <div className="flex justify-between text-sm">
                          <span className="text-slate-500">{t('paymentForm.course_price')}</span>
                          <span className="font-medium">{formatCurrency(totalCoursePrice)}</span>
                        </div>
                        <div className="flex justify-between text-sm">
                          <span className="text-slate-500">{t('paymentForm.remaining_debt')}</span>
                          <span className={`font-bold ${totalCoursePrice - totalPaid > 0 ? 'text-red-500' : 'text-emerald-600'}`}>
                            {formatCurrency(Math.max(0, totalCoursePrice - totalPaid))}
                          </span>
                        </div>
                        {/* Progress bar */}
                        <div className="mt-2">
                          <div className="h-2 bg-slate-100 rounded-full overflow-hidden">
                            <div className="h-full bg-emerald-500 rounded-full transition-all"
                              style={{ width: `${Math.min(100, (totalPaid / totalCoursePrice) * 100)}%` }} />
                          </div>
                          <div className="text-xs text-slate-400 mt-1 text-right">
                            {Math.round((totalPaid / totalCoursePrice) * 100)}% {t('paymentForm.paid_percent')}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                </div>
              )}
            </>
          ) : (
            <>
              {/* ═══ NEW SALE MODE: full form ═══ */}
              {/* Section: Client Info */}
              <div hidden={!showStep(0)} className="bg-slate-50 rounded-lg p-4 space-y-3">
                <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">{t('paymentForm.client_info')}</h4>
                <div className="grid grid-cols-2 gap-3">
                  <div className="col-span-2">
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.select_from_db')}</label>
                    <select value={form.studentId} onChange={(e) => set('studentId', e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                      <option value="">{t('paymentForm.or_new_client')}</option>
                      {/* picked by phone from outside this list (another branch) */}
                      {selectedStudent && !branchStudents.some(s => String(s.id) === String(selectedStudent.id)) && (
                        <option value={selectedStudent.id}>{selectedStudent.name} — {selectedStudent.course} ({selectedStudent.group})</option>
                      )}
                      {branchStudents.map(s => (
                        <option key={s.id} value={s.id}>{s.name} — {s.course} ({s.group})</option>
                      ))}
                    </select>
                  </div>
                  {knownByPhone && (
                    <div className="col-span-2 flex flex-wrap items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3 py-2">
                      <UserCheck size={16} className="text-blue-600 shrink-0" />
                      <p className="flex-1 min-w-[10rem] text-xs text-blue-900">
                        {t('pay.known_client')}: <span className="font-semibold">{knownByPhone.name}</span>
                        {[knownByPhone.course, knownByPhone.group].filter(Boolean).length > 0 && ` (${[knownByPhone.course, knownByPhone.group].filter(Boolean).join(', ')})`}
                      </p>
                      <button type="button" onClick={() => set('studentId', String(knownByPhone.id))}
                        className="shrink-0 px-3 py-1.5 text-xs font-semibold text-white bg-blue-600 rounded-lg hover:bg-blue-700">
                        {t('pay.known_client_pick')}
                      </button>
                    </div>
                  )}
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_fullname')}</label>
                    <input type="text" value={form.clientName} onChange={(e) => set('clientName', e.target.value)} required
                      placeholder={t('paymentForm.placeholder_fullname')}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_phone')}</label>
                    <input type="tel" value={form.phone} onChange={(e) => set('phone', e.target.value)} required
                      placeholder={t('paymentForm.placeholder_phone')}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                </div>
              </div>

              {/* Section: Course & Group */}
              <div hidden={!showStep(1)} className="bg-slate-50 rounded-lg p-4 space-y-3">
                <h4 className="text-xs font-semibold text-slate-500 uppercase tracking-wide">{t('paymentForm.payment_details')}</h4>
                <div className="grid grid-cols-2 gap-3">
                  {/* Course selection */}
                  <div className="col-span-2">
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_course')} *</label>
                    <select value={form.course} onChange={(e) => {
                      set('course', e.target.value)
                      // Reset tariff if not available for this course
                      const c = courses.find(cr => cr.name === e.target.value)
                      const r = form.learningFormat === 'Онлайн' ? 'online' : regionFor(form.branch, branches)
                      if (c?.pricing?.[r] && !c.pricing[r][form.tariff]) {
                        const firstTariff = Object.keys(c.pricing[r])[0]
                        if (firstTariff) set('tariff', firstTariff)
                      }
                    }} required
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                      <option value="">— Выберите курс —</option>
                      {courses.map(c => (
                        <option key={c.id || c.name} value={c.name}>{c.icon || '📚'} {c.name} ({c.duration || '—'})</option>
                      ))}
                    </select>
                  </div>

                  {/* Branch (affects pricing per region) */}
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_branch')} *</label>
                    <select value={branchKey(form.branch, branches) || form.branch} onChange={(e) => {
                      const newBranch = e.target.value
                      branchTouchedRef.current = true
                      set('branch', newBranch)
                      // Reset tariff if not available for new region
                      const c = courses.find(cr => cr.name === form.course)
                      const r = form.learningFormat === 'Онлайн' ? 'online' : regionFor(newBranch, branches)
                      if (c?.pricing?.[r] && !c.pricing[r][form.tariff]) {
                        const firstTariff = Object.keys(c.pricing[r])[0]
                        if (firstTariff) set('tariff', firstTariff)
                      }
                    }} required
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                      {branchOptions.map(b => (
                        <option key={b.slug} value={b.slug}>{b.name}</option>
                      ))}
                    </select>
                  </div>

                  {/* Format */}
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_format')}</label>
                    <select value={form.learningFormat} onChange={(e) => set('learningFormat', e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                      {FORMAT_OPTIONS.map(f => <option key={f.value} value={f.value}>{t(f.tKey)}</option>)}
                    </select>
                  </div>

                  {/* Tariff */}
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_tariff')}</label>
                    <select value={form.tariff} onChange={(e) => set('tariff', e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                      {availableTariffs.map(tf => <option key={tf.value} value={tf.value}>{tf.tKey ? t(tf.tKey) : (tf.label || tf.value)}</option>)}
                    </select>
                  </div>

                  {/* Discount */}
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_discount')}</label>
                    <select value={form.discount} onChange={(e) => set('discount', e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                      {availableDiscounts.map(d => <option key={d.value} value={d.value}>{d.tKey ? t(d.tKey) : d.label}</option>)}
                    </select>
                  </div>

                  {/* 🎁 Promo: bonus courses for VIP/Premium */}
                  {isPromoTariff && !isDoplata && (
                    <div className="col-span-2 bg-gradient-to-r from-violet-50 to-fuchsia-50 border border-violet-200 rounded-xl p-4">
                      <p className="text-sm font-semibold text-violet-700 mb-1">
                        🎁 Акция: бесплатные курсы к тарифу {form.tariff === 'vip' ? 'VIP' : 'Premium'}
                      </p>
                      <p className="text-xs text-slate-500 mb-3">
                        Отмеченные курсы откроются у студента в личном кабинете полностью и бесплатно.
                      </p>
                      <div className="flex flex-wrap gap-2">
                        {getPromoCourses(courses)
                          .filter(c => c.name !== form.course)
                          .map(c => {
                            const on = bonusCourses.includes(c.name)
                            return (
                              <button key={c.id} type="button"
                                onClick={() => setBonusCourses(prev => on ? prev.filter(n => n !== c.name) : [...prev, c.name])}
                                className={`px-3 py-1.5 rounded-lg text-xs font-medium border transition-colors ${
                                  on
                                    ? 'bg-violet-600 border-violet-600 text-white'
                                    : 'bg-white border-slate-200 text-slate-600 hover:bg-violet-50'
                                }`}>
                                {on ? '✓ ' : ''}{c.icon ? `${c.icon} ` : ''}{c.name}
                              </button>
                            )
                          })}
                      </div>
                      {bonusCourses.length > 0 && (
                        <p className="text-[11px] text-violet-600 mt-2 font-medium">
                          Будет открыто: {bonusCourses.join(' + ')}
                        </p>
                      )}
                    </div>
                  )}

                  {/* Auto-calculated price display */}
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.calculated_price')}</label>
                    <div className={`w-full px-3 py-2 rounded-lg text-sm font-bold ${courseFullPrice > 0 ? 'bg-blue-50 border border-blue-200 text-blue-700' : 'bg-slate-100 border border-slate-200 text-slate-400'}`}>
                      {courseFullPrice > 0 ? formatCurrency(courseFullPrice) : t('paymentForm.calculated_price')}
                    </div>
                  </div>

                  {/* Group selection — searchable combobox */}
                  <div className="col-span-2">
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_group')} *</label>
                    {(() => {
                      const courseFiltered = branchGroups.filter(g => !form.course || g.course === form.course)
                      const q = groupSearch.trim().toLowerCase()
                      const visible = !q ? courseFiltered : courseFiltered.filter(g => {
                        const hay = [g.name, g.course, g.schedule, g.branch].filter(Boolean).join(' ').toLowerCase()
                        return hay.includes(q)
                      })
                      const selected = form.groupId ? branchGroups.find(g => g.id === form.groupId) : null
                      return (
                        <div className="relative" ref={groupDropdownRef}>
                          <button
                            type="button"
                            onClick={() => { setGroupOpen(o => !o); if (!groupOpen) setGroupSearch('') }}
                            className={`w-full px-3 py-2 bg-white border rounded-lg text-sm flex items-center justify-between gap-2 transition-colors
                              ${groupOpen ? 'border-blue-400 ring-2 ring-blue-100' : 'border-slate-200 hover:border-slate-300'}`}>
                            <span className={`truncate text-left ${selected ? 'text-slate-900' : 'text-slate-400'}`}>
                              {selected
                                ? `${selected.name} — ${selected.course}${selected.schedule ? ` (${selected.schedule})` : ''}`
                                : t('paymentForm.select_group')}
                            </span>
                            <ChevronDown size={14} className={`text-slate-400 transition-transform flex-shrink-0 ${groupOpen ? 'rotate-180' : ''}`} />
                          </button>
                          {groupOpen && (
                            <div className="absolute top-full left-0 right-0 mt-1 bg-white border border-slate-200 rounded-lg shadow-xl z-20 overflow-hidden">
                              <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-100 bg-slate-50">
                                <Search size={14} className="text-slate-400 flex-shrink-0" />
                                <input
                                  type="text"
                                  autoFocus
                                  value={groupSearch}
                                  onChange={e => setGroupSearch(e.target.value)}
                                  placeholder="Поиск по названию, курсу, расписанию…"
                                  className="flex-1 bg-transparent outline-none text-sm placeholder:text-slate-400"
                                />
                                {groupSearch && (
                                  <button type="button" onClick={() => setGroupSearch('')}
                                    className="text-slate-400 hover:text-slate-600">
                                    <X size={14} />
                                  </button>
                                )}
                              </div>
                              <div className="max-h-72 overflow-y-auto">
                                {visible.length === 0 ? (
                                  <div className="px-3 py-6 text-center text-sm text-slate-400">
                                    Ничего не найдено
                                  </div>
                                ) : visible.map(g => {
                                  const branchName = branches.find(b => b.id === g.branch)?.name || g.branch
                                  const isSelected = form.groupId === g.id
                                  return (
                                    <button
                                      key={g.id}
                                      type="button"
                                      onClick={() => {
                                        set('groupId', g.id)
                                        setGroupOpen(false)
                                        setGroupSearch('')
                                      }}
                                      className={`w-full text-left px-3 py-2 hover:bg-blue-50 flex items-start gap-2 border-b border-slate-50 last:border-b-0 transition-colors
                                        ${isSelected ? 'bg-blue-50' : ''}`}>
                                      <div className="flex-1 min-w-0">
                                        <div className="text-sm font-medium text-slate-900 truncate">{g.name}</div>
                                        <div className="text-xs text-slate-500 truncate">
                                          {g.course}
                                          {g.schedule ? ` · ${g.schedule}` : ''}
                                          {branchName ? ` · ${branchName}` : ''}
                                        </div>
                                      </div>
                                      {isSelected && <Check size={14} className="text-blue-600 flex-shrink-0 mt-1" />}
                                    </button>
                                  )
                                })}
                              </div>
                              <div className="px-3 py-1.5 bg-slate-50 border-t border-slate-100 text-[10px] text-slate-400 text-center">
                                {visible.length} {visible.length === 1 ? 'группа' : visible.length >= 2 && visible.length <= 4 ? 'группы' : 'групп'}
                                {q && ` · фильтр: "${groupSearch}"`}
                              </div>
                            </div>
                          )}
                        </div>
                      )
                    })()}
                  </div>

                  {form.groupId && (() => {
                    const selectedGroup = groups.find(g => g.id === form.groupId)
                    const groupCourse = selectedGroup ? courses.find(c => c.name === selectedGroup.course) : null
                    return selectedGroup ? (
                      <div className="col-span-2 bg-white rounded-lg p-3 border border-blue-100 text-sm space-y-1">
                        <div className="flex justify-between"><span className="text-slate-500">{t('paymentForm.course_label')}</span><span className="font-medium">{selectedGroup.course}</span></div>
                        <div className="flex justify-between"><span className="text-slate-500">{t('paymentForm.label_schedule')}:</span><span className="font-medium">{selectedGroup.schedule || '—'}</span></div>
                        {selectedGroup.startDate && <div className="flex justify-between"><span className="text-slate-500">Дата старта:</span><span className="font-medium">{selectedGroup.startDate}</span></div>}
                        {groupCourse?.duration && <div className="flex justify-between"><span className="text-slate-500">Длительность:</span><span className="font-medium">{groupCourse.duration} мес</span></div>}
                        <div className="flex justify-between"><span className="text-slate-500">{t('paymentForm.label_branch')}:</span><span className="font-medium">{branches.find(b => b.id === selectedGroup.branch)?.name || selectedGroup.branch}</span></div>
                      </div>
                    ) : null
                  })()}

                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Номер договора</label>
                    <input type="text" value={form.contractNumber} onChange={(e) => set('contractNumber', e.target.value)}
                      placeholder="25/03"
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                  </div>
                </div>
              </div>

              {/* Section: Contract / Shartnoma Info */}
              <div hidden={!showStep(3)} className="bg-purple-50 rounded-lg p-4 space-y-3">
                <h4 className="text-xs font-semibold text-purple-700 uppercase tracking-wide">Данные для договора (Шартнома)</h4>

                {/* Template selector (custom tenant templates) */}
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">Шаблон договора</label>
                  <select
                    value={selectedTemplateId}
                    onChange={(e) => setSelectedTemplateId(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500"
                  >
                    {isDefaultTenant && <option value="">Стандартный INTERNO</option>}
                    {!isDefaultTenant && customTemplates.length === 0 && (
                      <option value="">— Шаблон не загружен —</option>
                    )}
                    {customTemplates.map(tpl => (
                      <option key={tpl.id} value={tpl.id}>
                        {tpl.name}{tpl.isDefault ? ' (по умолчанию)' : ''}
                      </option>
                    ))}
                  </select>
                  {customTemplates.length === 0 && (
                    <p className="text-xs text-slate-500 mt-1">
                      {isDefaultTenant
                        ? 'Чтобы добавить свои шаблоны, перейдите в «Шаблоны договоров» в меню.'
                        : 'Загрузите шаблон договора вашей школы в разделе «Шаблоны договоров» — без него договор не будет сформирован.'}
                    </p>
                  )}
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_passport')}</label>
                    <input type="text" value={form.passport} onChange={(e) => set('passport', e.target.value)}
                      placeholder="AD 1234567"
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_duration_months')}</label>
                    <input type="number" min="1" max="24" value={form.durationMonths} onChange={(e) => set('durationMonths', e.target.value)}
                      placeholder="3"
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-slate-700 mb-1">Дата старта курса</label>
                    <input type="date" value={form.courseStartDate} onChange={(e) => set('courseStartDate', e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                  </div>
                  <div className="col-span-2">
                    <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_schedule')}</label>
                    <input type="text" value={form.schedule} onChange={(e) => set('schedule', e.target.value)}
                      placeholder={t('paymentForm.placeholder_schedule')}
                      className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                  </div>
                </div>

                {/* ─── Three-party contract toggle ─── */}
                <div className="mt-3 pt-3 border-t border-purple-200">
                  <label className="flex items-start gap-2 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={!!form.isCompanyPayer}
                      onChange={(e) => set('isCompanyPayer', e.target.checked)}
                      className="mt-0.5 w-4 h-4 rounded border-slate-300 text-purple-600 focus:ring-purple-500"
                    />
                    <div>
                      <div className="text-sm font-semibold text-slate-800">Трёхсторонний договор</div>
                      <div className="text-xs text-slate-500">За студента оплачивает компания. В договоре будут три стороны: Исполнитель, Заказчик, Плательщик.</div>
                    </div>
                  </label>

                  {form.isCompanyPayer && (
                    <div className="mt-3 rounded-lg border border-purple-300 bg-white p-3 space-y-3">
                      <h5 className="text-xs font-semibold text-purple-700 uppercase tracking-wide">Плательщик (компания)</h5>
                      <div className="grid grid-cols-2 gap-3">
                        <div className="col-span-2">
                          <label className="block text-xs font-medium text-slate-700 mb-1">Наименование компании *</label>
                          <input type="text" value={form.payerCompanyName} onChange={(e) => set('payerCompanyName', e.target.value)}
                            placeholder='ООО "Название"'
                            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">ИНН / STIR</label>
                          <input type="text" value={form.payerCompanyInn} onChange={(e) => set('payerCompanyInn', e.target.value)}
                            placeholder="123 456 789"
                            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">Телефон</label>
                          <input type="tel" value={form.payerCompanyPhone} onChange={(e) => set('payerCompanyPhone', e.target.value)}
                            placeholder="+998 __ ___ __ __"
                            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                        </div>
                        <div className="col-span-2">
                          <label className="block text-xs font-medium text-slate-700 mb-1">Юридический адрес</label>
                          <input type="text" value={form.payerCompanyAddress} onChange={(e) => set('payerCompanyAddress', e.target.value)}
                            placeholder="г. Ташкент, ул. ..."
                            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">Директор (ФИО, должность)</label>
                          <input type="text" value={form.payerCompanyDirector} onChange={(e) => set('payerCompanyDirector', e.target.value)}
                            placeholder="Иванов И.И., ген. директор"
                            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-700 mb-1">Банковские реквизиты</label>
                          <input type="text" value={form.payerCompanyBank} onChange={(e) => set('payerCompanyBank', e.target.value)}
                            placeholder="р/с, банк, МФО"
                            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-purple-500" />
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}

          {/* ═══ SHARED: Payment Info (both modes) ═══ */}
          <div hidden={!showStep(2)} className="bg-emerald-50 rounded-lg p-4 space-y-3">
            <h4 className="text-xs font-semibold text-emerald-700 uppercase tracking-wide">Информация об оплате</h4>

            {/* Show previous tranches info — only in new sale mode */}
            {!isDoplata && form.studentId && studentPayments.length > 0 && (
              <div className="bg-white rounded-lg p-3 border border-emerald-200">
                <div className="flex items-center justify-between text-xs">
                  <span className="text-slate-500">Предыдущие транши: <span className="font-semibold text-slate-700">{studentPayments.length}</span></span>
                  <span className="text-slate-500">Оплачено: <span className="font-semibold text-emerald-600">{formatCurrency(totalPaid)}</span></span>
                </div>
                {totalCoursePrice > 0 && (
                  <div className="flex items-center justify-between text-xs mt-1">
                    <span className="text-slate-500">Стоимость курса: <span className="font-semibold">{formatCurrency(totalCoursePrice)}</span></span>
                    <span className="text-slate-500">Остаток: <span className={`font-semibold ${totalCoursePrice - totalPaid > 0 ? 'text-red-500' : 'text-emerald-600'}`}>{formatCurrency(Math.max(0, totalCoursePrice - totalPaid))}</span></span>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_payment_date')} *</label>
                <input type="date" value={form.paymentDate} onChange={(e) => set('paymentDate', e.target.value)} required
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_method')} *</label>
                <select value={form.method} onChange={(e) => set('method', e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                  {METHODS.map(m => <option key={m} value={m}>{m}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_amount')}</label>
                <input type="number" min="0" value={form.amount} onChange={(e) => set('amount', e.target.value)} required
                  placeholder="1 200 000"
                  className="w-full px-3 py-2 bg-white border border-emerald-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500 font-semibold" />
              </div>
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.debt_after')}</label>
                <div className={`w-full px-3 py-2 bg-slate-100 border border-slate-200 rounded-lg text-sm font-semibold ${autoDebt > 0 ? 'text-red-500' : 'text-emerald-600'}`}>
                  {totalCoursePrice > 0 ? formatCurrency(autoDebt) : t('paymentForm.calculated_price')}
                </div>
              </div>
              {(!plansOn || planStep === 'booking') && (
                <div>
                  <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_next_payment')}{planStep === 'booking' && ' *'}</label>
                  <input type="date" value={form.nextPaymentDate} onChange={(e) => set('nextPaymentDate', e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-blue-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                </div>
              )}
              <div>
                <label className="block text-sm font-medium text-slate-700 mb-1">Транш №</label>
                <div className="w-full px-3 py-2 bg-slate-100 border border-slate-200 rounded-lg text-sm font-semibold text-slate-700">
                  {studentPayments.length + 1}
                </div>
              </div>
            </div>

            {/* ─── Payment schedule of the rest ─── */}
            {planStep && (
              <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3 space-y-2.5" data-testid="plan-step">
                <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">{t('plan.title')}</p>
                <p className="text-xs text-slate-600">{t(`plan.hint_${planStep}`, { sum: formatCurrency(planRest) })}</p>
                {form.method.startsWith('Рассрочка') && <p className="text-xs text-amber-800 bg-amber-50 rounded-lg px-2.5 py-2">{t('plan.bank_hint')}</p>}
                {planStep === 'schedule' && (
                  <PaymentSchedule value={schedule} basis={planBasis} onChange={(v) => { touchedRef.current = true; setSchedule(v) }} />
                )}
              </div>
            )}

            {/* ─── Optional split between managers ─── */}
            <div className="mt-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="text-xs font-semibold uppercase tracking-wide text-slate-600">Разделить продажу</p>
                  <p className="text-[11px] text-slate-400">Если этой продажей занимались несколько менеджеров — укажи долю каждого.</p>
                </div>
                {splits.length === 0 && (
                  <button type="button" onClick={addSplitRow}
                    className="shrink-0 whitespace-nowrap text-xs font-medium text-blue-600 hover:text-blue-700 px-3 py-2 rounded-lg border border-blue-200 bg-white">
                    + Разделить
                  </button>
                )}
              </div>
              {splits.length > 0 && (
                <div className="mt-3 space-y-3 sm:space-y-2">
                  {splits.map((sp, i) => (
                    // phones: manager on its own row, amount + ✕ below it
                    <div key={i} className="flex flex-wrap sm:flex-nowrap items-center gap-2">
                      <select value={sp.managerId}
                        onChange={(e) => {
                          const id = e.target.value
                          const mgr = splitCandidates.find(m => effManagerId(m) === id)
                          updateSplit(i, { managerId: id, name: mgr?.name || '' })
                        }}
                        className="w-full sm:w-auto sm:flex-1 min-w-0 px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
                        <option value="">— менеджер —</option>
                        {splitCandidates
                          .filter(m => { const mid = effManagerId(m); return mid === sp.managerId || !splits.some(s2 => s2.managerId === mid) })
                          .map(m => {
                            const mid = effManagerId(m)
                            return (
                              <option key={m.id ?? m._docId} value={mid}>
                                {m.name} · {m.role === 'rop' ? 'РОП' : m.role === 'branch_director' ? 'Рук. филиала' : 'Менеджер'}
                              </option>
                            )
                          })}
                      </select>
                      <input type="number" inputMode="numeric" min="0" value={sp.amount || ''}
                        onChange={(e) => updateSplit(i, { amount: Number(e.target.value) || 0 })}
                        placeholder="Сумма"
                        className="flex-1 min-w-0 sm:flex-none sm:w-36 px-3 py-2 bg-white border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
                      <button type="button" onClick={() => removeSplit(i)}
                        className="p-2 -mr-1 shrink-0 text-slate-400 hover:text-red-500" title="Убрать">
                        <X size={14} />
                      </button>
                    </div>
                  ))}
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 pt-2 border-t border-slate-200">
                    <button type="button" onClick={addSplitRow}
                      className="text-xs font-medium text-blue-600 hover:text-blue-700">
                      + Добавить менеджера
                    </button>
                    <div className={`text-xs font-semibold ${splitsTotal === Number(form.amount || 0) ? 'text-emerald-600' : 'text-red-500'}`}>
                      Сумма долей: {formatCurrency(splitsTotal)} {splitsTotal !== Number(form.amount || 0) && form.amount && (
                        <span className="text-slate-400 font-normal"> · должно быть {formatCurrency(Number(form.amount))}</span>
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* ═══ SHARED: File Attachments — MANDATORY ═══ */}
          <div hidden={!showStep(2)} className={`rounded-lg p-4 space-y-3 ${files.length === 0 ? 'bg-red-50 border border-red-200' : 'bg-slate-50'}`}>
            <div className="flex items-center justify-between">
              <h4 className={`text-xs font-semibold uppercase tracking-wide ${files.length === 0 ? 'text-red-600' : 'text-slate-500'}`}>
                {t('paymentForm.label_files')} *
              </h4>
              <span className={`text-xs font-medium ${files.length >= MAX_FILES ? 'text-amber-600' : 'text-slate-400'}`}>
                {files.length} / {MAX_FILES}
              </span>
            </div>
            <p className="text-xs text-slate-400">{t('paymentForm.max_file_size')}</p>

            <input ref={fileInputRef} type="file" multiple accept="image/*,.pdf,.doc,.docx" onChange={handleFileAdd}
              className="hidden" />

            <button type="button" onClick={() => fileInputRef.current?.click()}
              disabled={files.length >= MAX_FILES}
              className="flex items-center gap-2 px-4 py-2 bg-white border border-dashed border-slate-300 rounded-lg text-sm text-slate-600 hover:border-blue-400 hover:text-blue-600 transition-colors w-full justify-center disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:border-slate-300 disabled:hover:text-slate-600">
              <Paperclip size={16} />
              {files.length >= MAX_FILES ? t('paymentForm.file_limit_reached_label') : t('paymentForm.attach_files')}
            </button>

            {files.length > 0 && (
              <div className="space-y-2">
                {files.map(f => (
                  <div key={f.id} className="flex items-center justify-between bg-white rounded-lg px-3 py-2 border border-slate-200">
                    <div className="flex items-center gap-2 min-w-0">
                      {getFileIcon(f.type)}
                      <span className="text-sm text-slate-700 truncate">{f.name}</span>
                      <span className="text-xs text-slate-400 flex-shrink-0">{formatFileSize(f.size)}</span>
                    </div>
                    <button type="button" onClick={() => removeFile(f.id)} className="p-1 hover:bg-red-50 rounded transition-colors flex-shrink-0">
                      <X size={14} className="text-red-400" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Comment */}
          <div hidden={!showStep(2)}>
            <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_comment')}</label>
            <textarea value={form.comment} onChange={(e) => set('comment', e.target.value)}
              rows={2} placeholder="Дополнительная информация..."
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none" />
          </div>
        </div>
      ) : (
        /* Expense form — admin only */
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_branch')}</label>
            <select value={form.branch} onChange={(e) => set('branch', e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
              {branches.map(b => <option key={b.id} value={b.id}>{b.name}</option>)}
            </select>
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_method')}</label>
            <select value={form.method} onChange={(e) => set('method', e.target.value)}
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
              {METHODS.map(m => <option key={m} value={m}>{m}</option>)}
            </select>
          </div>
          <div className="col-span-2">
            <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_expense_desc')}</label>
            <input type="text" value={form.expenseDescription} onChange={(e) => set('expenseDescription', e.target.value)} required
              placeholder="Аренда, зарплата, оборудование..."
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">Дата *</label>
            <input type="date" value={form.paymentDate} onChange={(e) => set('paymentDate', e.target.value)} required
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
          <div>
            <label className="block text-sm font-medium text-slate-700 mb-1">{t('paymentForm.label_amount')}</label>
            <input type="number" min="1000" value={form.amount} onChange={(e) => set('amount', e.target.value)} required
              placeholder="1 500 000"
              className="w-full px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
          </div>
        </div>
      )}

      {/* Footer — on phones it sticks to the bottom of the sheet, so «Сохранить»
          is always under the thumb; «Отмена» there is the sheet's ✕. */}
      <div className="form-sticky-footer flex justify-between items-center gap-2 sm:gap-3 pt-3 sm:pt-4 border-t border-slate-100">
        {stepped ? (
          <>
            <div className="flex items-center gap-2 min-w-0">
              {step > 0 ? (
                <button type="button" onClick={goBack}
                  className="shrink-0 flex items-center gap-1 px-3 py-2.5 sm:py-2 text-sm font-medium text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors">
                  <ChevronLeft size={16} /> <span className="hidden sm:inline">{t('pay.back')}</span>
                </button>
              ) : (
                <button type="button" onClick={onClose} className="hidden sm:block px-4 py-2 text-sm font-medium text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors">
                  {t('paymentForm.btn_cancel')}
                </button>
              )}
              {step === LAST_STEP && (
                <button type="button" onClick={handleGenerateContract} disabled={generatingContract || !form.clientName}
                  title={t('paymentForm.btn_generate_contract')}
                  className="shrink-0 flex items-center justify-center gap-2 px-3 sm:px-4 py-2.5 sm:py-2 text-sm font-medium text-purple-700 bg-purple-50 border border-purple-200 rounded-lg hover:bg-purple-100 transition-colors disabled:opacity-40">
                  <FileDown size={16} />
                  <span className="sm:hidden">{generatingContract ? '…' : 'Договор'}</span>
                  <span className="hidden sm:inline">{generatingContract ? t('paymentForm.btn_generating') : t('paymentForm.btn_generate_contract')}</span>
                </button>
              )}
              {draftSavedAt && step < LAST_STEP && (
                <span className="hidden sm:inline text-[11px] text-slate-400 truncate">{t('pay.draft_saved')}</span>
              )}
            </div>
            {step < LAST_STEP ? (
              <button key="next" type="button" onClick={goNext}
                className="flex-1 sm:flex-none min-w-0 justify-center px-4 py-2.5 sm:py-2 text-sm font-semibold sm:font-medium text-white rounded-lg transition-colors flex items-center gap-1.5 bg-emerald-600 hover:bg-emerald-700">
                <span className="truncate">{t('pay.next')}: {t(STEPS[step + 1].tKey)}</span> <ChevronRight size={16} className="shrink-0" />
              </button>
            ) : (
              <button key="save" type="submit" disabled={submitting || !saveArmed}
                className="flex-1 sm:flex-none min-w-0 justify-center px-4 py-2.5 sm:py-2 text-sm font-semibold sm:font-medium text-white rounded-lg transition-colors flex items-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed bg-emerald-600 hover:bg-emerald-700">
                {submitting ? (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <Receipt size={16} />
                )}
                {submitting ? 'Сохранение...' : t('paymentForm.btn_submit')}
              </button>
            )}
          </>
        ) : (
          <>
            <div className="hidden sm:block" />
            <div className="flex gap-3 flex-1 sm:flex-none min-w-0">
              <button type="button" onClick={onClose} className="hidden sm:block px-4 py-2 text-sm font-medium text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors">
                {t('paymentForm.btn_cancel')}
              </button>
              <button type="submit" disabled={submitting || (form.type === 'income' && (files.length === 0 || (isDoplata && !form.studentId)))}
                className={`flex-1 sm:flex-none min-w-0 justify-center px-4 py-2.5 sm:py-2 text-sm font-semibold sm:font-medium text-white rounded-lg transition-colors flex items-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed ${form.type === 'income' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-red-600 hover:bg-red-700'}`}>
                {submitting ? (
                  <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                ) : (
                  <Receipt size={16} />
                )}
                {submitting
                  ? 'Сохранение...'
                  : form.type === 'income'
                    ? (isDoplata && !form.studentId ? t('paymentForm.select_student') : files.length === 0 ? t('paymentForm.attach_files') : t('paymentForm.btn_submit'))
                    : t('paymentForm.btn_submit_expense')}
              </button>
            </div>
          </>
        )}
      </div>
    </form>

    {/* Duplicate payment warning modal */}
    <Modal
      isOpen={!!duplicateWarning}
      onClose={() => setDuplicateWarning(null)}
      title="Возможный дубликат"
      size="md"
    >
      {duplicateWarning && (
        <div className="space-y-4">
          <div className="bg-amber-50 border border-amber-200 rounded-xl p-4">
            <p className="text-sm text-amber-800 font-medium mb-1">
              ⚠ Найдено похожих продаж: {duplicateWarning.matches.length}
            </p>
            <p className="text-xs text-amber-700">
              Совпадает имя/телефон клиента, сумма и дата. Возможно, эта продажа уже была добавлена.
            </p>
          </div>

          <div className="space-y-2 max-h-64 overflow-y-auto">
            {duplicateWarning.matches.map(p => (
              <div key={p.id} className="bg-slate-50 rounded-xl px-4 py-3 border border-slate-200">
                <div className="flex items-center justify-between mb-1">
                  <p className="text-sm font-semibold text-slate-900">{p.student}</p>
                  <span className="text-sm font-bold text-emerald-600">{formatCurrency(p.amount)}</span>
                </div>
                <p className="text-xs text-slate-500">
                  {p.date} · {p.method} · {p.course || '—'}
                  {p.createdByName ? ` · ${p.createdByName}` : ''}
                </p>
              </div>
            ))}
          </div>

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setDuplicateWarning(null)}
              className="px-4 py-2 text-sm font-medium text-slate-600 bg-slate-100 rounded-lg hover:bg-slate-200 transition-colors"
            >
              Отмена
            </button>
            <button
              type="button"
              onClick={() => {
                bypassDuplicateRef.current = true
                setDuplicateWarning(null)
                handleSubmit({ preventDefault: () => {} })
              }}
              className="px-5 py-2 text-sm font-semibold text-white bg-amber-600 rounded-lg hover:bg-amber-700 transition-colors"
            >
              Всё равно добавить
            </button>
          </div>
        </div>
      )}
    </Modal>
    </>
  )
}
