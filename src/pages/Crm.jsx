// CRM on top of the INTERNO server (replaces amoCRM). Only routed when
// VITE_BACKEND=server — see App.jsx.
//
// Where you are lives in the address, so a refresh, the back button and a
// link sent to a colleague all give the same screen:
//   /crm                    «Сегодня»        ?who=
//   /crm/deals              board or list    ?pipeline=&view=&<filters>
//   /crm/leads/:id          a deal as a page
//   /crm/payments/:tab      «Доплаты»        ?month=&branch=   (payment schedules on)
//   /crm/lessons            «Открытые уроки» ?period=&branch=  (rule `lessons` on)
//   /crm/chats              «Чаты»           ?chat=&tab=&q=&channel=  (rule `chats` on)
//   /crm/analytics/:report  ?period=&from=&to=&who=&branch=&course=&source=  (rule `analytics` on)
//   /crm/tasks, /contacts, /settings/:tab
// ?lead= opens a deal in the side panel over any of them, ?contact= a contact.

import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useLocation, useNavigate, Navigate, Link } from 'react-router-dom'
import { Plus, Settings2 } from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import { useData } from '../contexts/DataContext'
import { useLanguage } from '../contexts/LanguageContext'
import { crm, watchCrm, formatPhone, dataName, isPostpay, ruleOf, mainFunnels } from '../backend/crm'
import { sameBranch } from '../utils/branchMatch'
import { missingStageFields } from '../utils/stageFields'
import { toast } from '../components/Toaster'
import Modal from '../components/Modal'
import PaymentForm from '../components/PaymentForm'
import { CrmContext, NavTabs, Spinner, Failed } from '../components/crm/common'
import CrmToday from '../components/crm/CrmToday'
import CrmBoard from '../components/crm/CrmBoard'
import CrmList from '../components/crm/CrmList'
import CrmFilters, { filtersFrom, filtersTo, toQuery } from '../components/crm/CrmFilters'
import CrmContacts from '../components/crm/CrmContacts'
import ContactModal from '../components/crm/ContactModal'
import DealCard, { DealPanel } from '../components/crm/DealCard'
import NewLeadForm from '../components/crm/NewLeadForm'
import CrmTasks from '../components/crm/CrmTasks'
import CrmAnalytics from '../components/crm/CrmAnalytics'
import Reports from '../components/crm/reports/Reports'
import CrmSettings from '../components/crm/CrmSettings'
import CrmPayments, { thisMonth } from '../components/crm/CrmPayments'
import CrmChats from '../components/crm/CrmChats'
import { usePhone } from '../phone/store'
import CrmCalls, { IncomingCall } from '../components/crm/CrmCalls'
import { useLive } from '../components/crm/useLive'
import CrmLessons, { BookLessonDialog } from '../components/crm/CrmLessons'
import { PostponeReturnDialog } from '../components/crm/ReturnBlock'
import { StageSheet, StageFieldsDialog, LossReasonDialog, WonDialog } from '../components/crm/StageDialogs'

// Same lists as the server (server/src/crm/service.js).
export const CRM_ROLES = ['owner', 'admin', 'branch_director', 'branch_admin', 'rop', 'sales', 'smm']
const MANAGER_ROLES = ['owner', 'admin', 'branch_director', 'rop']
// What a person may do; the server decides (GET /api/crm/settings), this is
// only what to show until it answers
const rolePermissions = (role) => {
  const manager = MANAGER_ROLES.includes(role)
  return { write: true, assign: true, configure: manager, editReasons: manager, export: manager, delete: manager, seeMoney: true }
}

const recall = (key, storage = localStorage) => { try { return storage.getItem(key) || '' } catch { return '' } }
const remember = (key, value, storage = localStorage) => { try { storage.setItem(key, value) } catch { /* not critical */ } }
const PIPELINE_KEY = 'interno_crm_pipeline'
const VIEW_KEY = 'interno_crm_view'
const FILTERS_KEY = 'interno_crm_filters' // of this browser tab

const LEGACY_TABS = { board: '/crm/deals', tasks: '/crm/tasks', contacts: '/crm/contacts', analytics: '/crm/analytics' }
const pipelineKey = (p) => p.code || p.id

export default function Crm() {
  const { user, employees, hasPermission } = useAuth()
  const { courses, branches } = useData()
  const { t, language } = useLanguage()
  const navigate = useNavigate()
  const location = useLocation()
  const params = useMemo(() => new URLSearchParams(location.search), [location.search])
  const [section = '', sub = ''] = location.pathname.replace(/^\/crm\/?/, '').split('/')

  const [pipelines, setPipelines] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [counts, setCounts] = useState({}) // open deals per funnel
  const [fields, setFields] = useState([])
  const [settings, setSettings] = useState(null) // switches and permissions
  const [settingsError, setSettingsError] = useState(null)
  const [tags, setTags] = useState([])
  const [reasons, setReasons] = useState([])
  const [newLeadOpen, setNewLeadOpen] = useState(false) // true, or what is known already: { phone, source }
  // Stage moves that need a question first
  // «Создать сделку» from the phone's window: /crm?newCall=998…
  const newCall = params.get('newCall')
  useEffect(() => {
    if (!newCall || !pipelines) return
    setNewLeadOpen({ phone: `+${newCall}`, source: 'call' })
    const rest = new URLSearchParams(params)
    rest.delete('newCall')
    navigate(`${location.pathname}${rest.size ? `?${rest}` : ''}`, { replace: true })
  }, [newCall, !!pipelines]) // eslint-disable-line react-hooks/exhaustive-deps
  const [pendingMove, setPendingMove] = useState(null) // { lead, stage, missing?, ask?, preset? }
  const [stageFor, setStageFor] = useState(null) // the deal whose stage is being chosen (phones)
  const [saleFor, setSaleFor] = useState(null) // { lead, stage? }
  const [payer, setPayer] = useState(null) // a student paying the next part («Сегодня»)
  // Bumped after a change made here: the board and the open deal refresh at once
  const [refreshKey, setRefreshKey] = useState(0)
  const refresh = useCallback(() => setRefreshKey(k => k + 1), [])

  const me = user?._docId
  const { on: phoneOn } = usePhone()
  const can = settings?.can || rolePermissions(user?.role)
  const isOwner = user?.role === 'owner' || user?.role === 'admin'
  const isHead = MANAGER_ROLES.includes(user?.role) && can.write // decides on postponements, freezes, terminations
  const showPayments = !!settings?.paymentPlans && can.seeMoney
  const showLessons = !!ruleOf(settings, 'lessons')
  const showChats = !!ruleOf(settings, 'chats') && !!can.chat
  const { data: waiting } = useLive(async () => (showChats ? crm.chatCounts() : null), `chats:${showChats}`, ['crm_conversations'], { delay: 1500 })
  const showCalls = !!ruleOf(settings, 'calls') && !!can.calls
  const { data: missedCalls } = useLive(async () => (showCalls ? crm.callCounts() : null), `calls:${showCalls}`, ['crm_calls'], { delay: 1500 })

  // People who can own deals, and a lookup for names by employee doc id
  const staff = useMemo(
    () => employees.filter(e => CRM_ROLES.includes(e.role) && e.status !== 'fired' && !e.deleted)
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'ru')),
    [employees]
  )
  const people = useMemo(() => Object.fromEntries(employees.map(e => [e._docId, e])), [employees])

  const loadPipelines = useCallback(
    () => crm.pipelines().then(p => { setPipelines(p); setLoadError(null) }).catch(setLoadError), [])
  const loadSettings = useCallback(
    () => crm.settings().then(s => { setSettings(s); setSettingsError(null) }, setSettingsError), [])
  const loadFields = useCallback(() => crm.fields().then(setFields).catch(() => {}), [])
  useEffect(() => {
    loadPipelines()
    loadFields()
    loadSettings()
  }, [loadPipelines, loadFields, loadSettings])
  // tag list for filters and suggestions; refreshed after changes made here
  useEffect(() => { crm.tags().then(setTags).catch(() => {}) }, [refreshKey])

  useEffect(() => { if (language === 'uz') crm.lossReasons().then(setReasons).catch(() => {}) }, [language])

  // Stage edits by another manager show up live
  const reloadTimer = useRef(null)
  useEffect(() => watchCrm(['crm_stages'], () => {
    clearTimeout(reloadTimer.current)
    reloadTimer.current = setTimeout(loadPipelines, 300)
  }), [loadPipelines])

  const allStages = useMemo(
    () => Object.fromEntries((pipelines || []).flatMap(p => [...(p.mergedStages || []), ...p.stages].map(s => [s.id, s]))),
    [pipelines]
  )
  // The funnel in the address, else the last one used, else the main one
  const wanted = params.get('pipeline')
  const mains = useMemo(() => mainFunnels(pipelines || []), [pipelines])
  const pipeline = useMemo(() => {
    const find = (list, key) => key && list?.find(p => p.id === key || p.code === key)
    return find(pipelines, wanted) || find(mains, recall(PIPELINE_KEY)) || mains.find(p => p.isDefault) || mains[0] || null
  }, [pipelines, mains, wanted])

  const onDeals = section === 'deals'
  const view = params.get('view') || recall(VIEW_KEY) || 'board'
  const filterText = useMemo(() => filtersTo(new URLSearchParams(), filtersFrom(params)).toString(), [params])
  const filters = useMemo(() => filtersFrom(new URLSearchParams(filterText)), [filterText])
  const query = useMemo(() => toQuery(filters, { me, branches }), [filters, me, branches])
  useEffect(() => {
    if (!onDeals || !pipeline || !wanted) return
    remember(PIPELINE_KEY, pipelineKey(pipeline))
    remember(FILTERS_KEY, filterText, sessionStorage)
  }, [onDeals, pipeline, wanted, filterText])

  // Numbers on the funnel tabs for the screens that don't load a board
  const hasPipeline = !!pipeline
  useEffect(() => {
    if (onDeals && view === 'board') return
    if (hasPipeline) crm.board({ pipelineId: pipeline.id, perStage: 1 }).then(b => setCounts(b.openCounts)).catch(() => {})
  }, [onDeals, view, hasPipeline, refreshKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const branchName = useCallback((id) => {
    if (!id) return ''
    const b = branches.find(x => x.id === id) || branches.find(x => sameBranch(x.id, id, branches))
    return b ? dataName(b.name) : ''
  }, [branches])

  // Deals keep the reason as Russian text; its Uzbek name is in the school's list
  const reasonName = useCallback(
    (text) => (language === 'uz' && reasons.find(r => r.nameRu === text)?.nameUz) || dataName(text), [language, reasons])

  const context = useMemo(
    () => ({ me, can, isOwner, isHead, settings, pipelines: pipelines || [], allStages, people, staff, courses, branches, branchName, reasonName, fields, tags }),
    [me, can, isOwner, isHead, settings, pipelines, allStages, people, staff, courses, branches, branchName, reasonName, fields, tags]
  )

  // ─── Getting around ────────────────────────────────────────────────────
  const dealsLink = (p, extra = recall(FILTERS_KEY, sessionStorage)) => {
    const next = new URLSearchParams(extra)
    next.set('pipeline', pipelineKey(p))
    return `/crm/deals?${next}`
  }
  const withParams = (change) => {
    const next = new URLSearchParams(location.search)
    change(next)
    const text = next.toString()
    return `${location.pathname}${text ? `?${text}` : ''}`
  }
  // A deal or a contact lies over the current screen; closing it is one step
  // back, or just takes it off when it was opened by a link
  const openLead = (id) => {
    if (section === 'leads') navigate(`/crm/leads/${id}`, { state: { over: true } })
    else navigate(withParams(p => { p.set('lead', id); p.delete('contact') }), { state: { over: true } })
  }
  const openContact = (id) => navigate(withParams(p => { p.set('contact', id); p.delete('lead') }), { state: { over: true } })
  const closeOver = () => {
    if (location.state?.over) navigate(-1)
    else navigate(withParams(p => { p.delete('lead'); p.delete('contact') }), { replace: true })
  }
  const closePage = () => (location.key !== 'default' ? navigate(-1) : navigate(pipeline ? dealsLink(pipeline) : '/crm', { replace: true }))

  const setFilters = (f) => navigate(withParams(p => filtersTo(p, f)), { replace: true })
  const setView = (v) => {
    remember(VIEW_KEY, v)
    navigate(withParams(p => p.set('view', v)), { replace: true })
  }

  // ─── Stage moves (the board, the list and the deal card share this) ───
  const applyMove = async (lead, stage, extra = {}) => {
    try {
      await crm.updateLead(lead.id, { stageId: stage.id, ...extra })
      refresh()
    } catch (err) {
      toast(err.message, 'error')
      refresh() // undo the optimistic move
    }
  }
  const funnelOf = (lead) => pipelines?.find(p => p.id === lead.pipelineId)
  // «Бронь» and «Успешно» of the sales funnel are set by the server from payments
  const isAuto = (lead) => !!settings?.autoStages && funnelOf(lead)?.code === 'sales'

  // «Контроль постоплат» with schedules on: stages follow the payments. By hand
  // only a deal left from amo, with no schedule behind it, can be closed.
  const stageLocked = (lead, stage) => !!settings?.paymentPlans
    && (isPostpay(lead) || (allStages[stage?.id]?.pipelineId === pipelines?.find(p => p.code === 'postpay')?.id && stage?.kind !== 'lost'))

  // What a rule asks before the move: which lesson, till what day
  const askOf = (lead, stage) => {
    const code = funnelOf(lead)?.code
    if (code === 'sales' && stage.code === 'lesson_booked' && showLessons) return 'lesson'
    if (code === 'return' && stage.code === 'postponed' && ruleOf(settings, 'return_leads')) return 'postpone'
    return null
  }
  const moveLead = (lead, stage, preset) => {
    if (!stage || stage.id === lead.stageId) return
    if (stageLocked(lead, stage)) { toast(t('crm.pay.stage_locked'), 'info'); refresh(); return }
    const missing = settings?.stageFields ? missingStageFields(stage, funnelOf(lead)?.code, lead, { seeMoney: can.seeMoney }) : []
    const ask = askOf(lead, stage)
    // «Вернули в продажу»: the server opens a new deal, there is nothing to ask
    if (stage.kind === 'won' && funnelOf(lead)?.code === 'return' && ruleOf(settings, 'return_leads')) { bringBack(lead, stage); return }
    if (missing.length || ask || stage.kind !== 'open' || (stage.code === 'booking' && isAuto(lead))) setPendingMove({ lead, stage, missing, ask, preset })
    else applyMove(lead, stage)
  }
  const bringBack = async (lead, stage) => {
    try {
      await crm.updateLead(lead.id, { stageId: stage.id })
      const next = (await crm.lead(lead.id)).continuedBy
      if (next) { toast(t('crm.ret.done'), 'success'); openLead(next) }
    } catch (err) { toast(err.message, 'error') }
    refresh()
  }
  // The second lesson missed: offer to close the deal with that reason
  const onNoShow = async (leadId) => {
    try {
      const lead = await crm.lead(leadId)
      const lost = funnelOf(lead)?.stages.find(s => s.kind === 'lost')
      if (lost && allStages[lead.stageId]?.kind === 'open' && window.confirm(t('crm.lessons.offer_close', { name: lead.contact?.name || lead.title }))) moveLead(lead, lost, 'no_show')
    } catch { /* the task to decide is there anyway */ }
  }
  const cancelMove = () => { setPendingMove(null); refresh() }
  const confirmMove = (extra) => { setPendingMove(null); applyMove(pendingMove.lead, pendingMove.stage, extra) }

  // After a payment made from a deal: link the payment and the student to it
  // (and the contact to the student). The stage then follows by itself, or —
  // without automatic stages — the deal is closed as won here.
  const onSaleSaved = async ({ paymentId, studentId }) => {
    const { lead, stage } = saleFor || {}
    if (!lead) return
    const auto = isAuto(lead)
    const code = funnelOf(lead)?.code
    const target = auto || (code && code !== 'sales') ? null
      : stage || Object.values(allStages).find(s => s.pipelineId === lead.pipelineId && s.kind === 'won')
    try {
      await crm.updateLead(lead.id, { ...(target && { stageId: target.id }), paymentId, ...(studentId && { studentId }) })
      if (studentId && lead.contactId && !lead.contact?.studentId) {
        await crm.updateContact(lead.contactId, { studentId }).catch(() => {})
      }
      toast(t(target ? 'crm.sale.closed' : auto ? 'crm.sale.auto' : 'crm.sale.linked'), 'success')
      refresh()
    } catch (err) {
      toast(t('crm.sale.link_failed', { error: err.message }), 'error')
    }
  }
  const closeSale = () => { setSaleFor(null); refresh() }

  // Old addresses: /crm?tab=…, /crm?contact=…
  const legacy = section === '' && (LEGACY_TABS[params.get('tab')] || (params.get('contact') && LEGACY_TABS.contacts))
  if (legacy) {
    const next = new URLSearchParams(params)
    next.delete('tab')
    return <Navigate replace to={`${legacy}${next.size ? `?${next}` : ''}`} />
  }
  if (!pipelines) return loadError ? <Failed error={loadError} onRetry={loadPipelines} /> : <Spinner className="py-24" />
  if (onDeals && pipeline && !wanted) return <Navigate replace to={withParams(p => p.set('pipeline', pipelineKey(pipeline)))} state={location.state} />
  // whether «Доплаты» exists is known only with the settings
  if (['payments', 'lessons', 'chats', 'calls'].includes(section) && !settings) return settingsError ? <Failed error={settingsError} onRetry={loadSettings} /> : <Spinner className="py-24" />
  if (!['', 'deals', 'leads', 'tasks', 'contacts', 'analytics', 'settings', ...(showPayments ? ['payments'] : []), ...(showLessons ? ['lessons'] : []), ...(showChats ? ['chats'] : []), ...(showCalls ? ['calls'] : [])].includes(section) || (section === 'leads' && !sub)) return <Navigate replace to="/crm" />

  const dealProps = {
    reloadKey: refreshKey, onOpenLead: openLead, onOpenContact: openContact, onMove: moveLead, onChanged: refresh,
    onPickStage: setStageFor, stageLocked, onNoShow, onOpenPage: (id) => navigate(`/crm/leads/${id}`),
  }
  // the next part of a student who already studies, not a new sale
  dealProps.onSale = (lead) => (isPostpay(lead) && lead.studentId ? setPayer({ id: lead.studentId }) : setSaleFor({ lead }))
  dealProps.canPay = hasPermission('finance', 'payments')
  const leadId = section !== 'leads' && params.get('lead')
  const contactId = params.get('contact')
  // These fill the window and scroll inside; the others scroll as a page
  const fills = (onDeals && view === 'board') || section === 'leads' || section === 'chats'
  const inChat = section === 'chats' && params.get('chat') // a phone gives the whole screen to it

  return (
    <CrmContext.Provider value={context}>
      {/* The window less the header (56/64px) and the page's own padding */}
      <div className={`crm md:-mt-3 md:-mb-3 flex flex-col gap-2 ${
        fills ? 'h-[calc(100dvh-var(--tabbar-h)-84px)] sm:h-[calc(100dvh-var(--tabbar-h)-88px)] md:h-[calc(100dvh-88px)] min-h-[420px]' : ''}`}>
        {section !== 'leads' && (
          <nav aria-label="CRM" className={`shrink-0 flex items-center gap-2 ${inChat ? 'max-md:hidden' : ''}`}>
            <NavTabs ready={`${Object.values(counts).length}${showChats}${showCalls}${showLessons}${showPayments}`}>
              <NavTab to="/crm" active={section === ''}>{t('crm.nav.today')}</NavTab>
              {showChats && <NavTab to="/crm/chats" active={section === 'chats'} count={waiting?.waiting}>{t('crm.nav.chats')}</NavTab>}
              {showCalls && <NavTab to="/crm/calls" active={section === 'calls'} count={missedCalls?.todo}>{t('crm.nav.calls')}</NavTab>}
              {/* a hidden funnel has its tab only while it is open */}
              {pipelines.filter(p => mains.includes(p) || (onDeals && p === pipeline)).map(p => (
                <NavTab key={p.id} to={dealsLink(p)} active={onDeals && p.id === pipeline?.id} count={counts[p.id]}>{dataName(p.name)}</NavTab>
              ))}
              {showPayments && <NavTab to="/crm/payments" active={section === 'payments'}>{t('crm.nav.payments')}</NavTab>}
              <NavTab to="/crm/contacts" active={section === 'contacts'}>{t('crm.nav.contacts')}</NavTab>
              {showLessons && <NavTab to="/crm/lessons" active={section === 'lessons'}>{t('crm.nav.lessons')}</NavTab>}
              <NavTab to="/crm/analytics" active={section === 'analytics'}>{t('crm.nav.analytics')}</NavTab>
              {(can.configure || can.editReasons || (can.templates && showChats) || (user?.role === 'rop' && settings?.automation)) && (
                <NavTab to="/crm/settings" active={section === 'settings'} title={t('crm.nav.settings')}><Settings2 size={17} className="my-0.5" /></NavTab>
              )}
            </NavTabs>
            {can.write && (
              <button type="button" onClick={() => setNewLeadOpen(true)} disabled={!pipeline} title={t('crm.new_deal')} aria-label={t('crm.new_deal')}
                className="shrink-0 h-9 bg-blue-600 text-white px-3 md:px-4 rounded-xl text-sm font-medium hover:bg-blue-700 flex items-center gap-1.5 disabled:opacity-50">
                <Plus size={17} /> <span className="hidden sm:inline">{t('crm.deal')}</span>
              </button>
            )}
          </nav>
        )}

        {section === 'leads' ? (
          <div className="flex-1 min-h-0 glass-card rounded-2xl flex flex-col overflow-hidden max-md:-mx-1" data-testid="deal-page">
            <DealCard key={sub} leadId={sub} onClose={closePage} {...dealProps} />
          </div>
        ) : !pipeline ? (
          <div className="glass-card rounded-2xl p-10 text-center text-slate-500">{t('crm.no_pipelines')}</div>
        ) : onDeals ? (
          <>
            <div className="shrink-0"><CrmFilters value={filters} onChange={setFilters} view={view} onView={setView} /></div>
            {view === 'list'
              ? <CrmList pipeline={pipeline} query={query} refreshKey={refreshKey} onOpenLead={openLead} onChanged={refresh} />
              : (
                <CrmBoard key={pipeline.id} pipeline={pipeline} query={query} refreshKey={refreshKey}
                  onOpenLead={openLead} onMove={moveLead} onPickStage={setStageFor} stageLocked={stageLocked} onCounts={setCounts} />
              )}
          </>
        ) : section === 'tasks' ? (
          <CrmTasks onOpenLead={openLead} />
        ) : section === 'payments' ? (
          <CrmPayments tab={sub} month={/^\d{4}-\d{2}$/.test(params.get('month')) ? params.get('month') : thisMonth()} branchId={params.get('branch') || ''} onOpenLead={openLead}
            onParams={(change) => navigate(withParams(p => Object.entries(change).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)))), { replace: true })} />
        ) : section === 'lessons' ? (
          <CrmLessons period={params.get('period') || 'now'} branchId={params.get('branch') || ''} onOpenLead={openLead} onNoShow={onNoShow}
            onParams={(change) => navigate(withParams(p => Object.entries(change).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)))), { replace: true })} />
        ) : section === 'chats' ? (
          <CrmChats params={params} onOpenLead={openLead} onOpenContact={openContact} onChanged={refresh} refreshKey={refreshKey}
            onParams={(change, options) => navigate(withParams(p => Object.entries(change).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)))), options)} />
        ) : section === 'calls' ? (
          <CrmCalls params={params} todo={missedCalls?.todo} onOpenLead={openLead} onOpenContact={openContact} onNewLead={setNewLeadOpen}
            onParams={(change) => navigate(withParams(p => Object.entries(change).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)))), { replace: true })} />
        ) : section === 'contacts' ? (
          <CrmContacts onOpenContact={openContact} />
        ) : section === 'analytics' && ruleOf(settings, 'analytics') ? (
          <Reports tab={sub} params={params} onOpenLead={openLead}
            onParams={(change) => navigate(withParams(p => Object.entries(change).forEach(([k, v]) => (v ? p.set(k, v) : p.delete(k)))), { replace: true })} />
        ) : section === 'analytics' && !settings && !settingsError ? (
          <Spinner className="py-24" />
        ) : section === 'analytics' ? (
          <CrmAnalytics pipeline={pipeline} onSelect={(p) => navigate(`/crm/analytics?pipeline=${pipelineKey(p)}`, { replace: true })} />
        ) : section === 'settings' ? (
          <CrmSettings tab={sub} pipeline={pipeline} openCounts={counts} dealsLink={dealsLink} onSettings={setSettings} onChanged={loadPipelines} onFields={loadFields}
            onMapped={() => { loadPipelines(); refresh() }} onOpenLead={openLead}
            onSelect={(id) => navigate(`/crm/settings/stages?pipeline=${id}`, { replace: true })} />
        ) : (
          <CrmToday who={params.get('who') || 'me'} onWho={(w) => navigate(withParams(p => (w === 'me' ? p.delete('who') : p.set('who', w))), { replace: true })}
            refreshKey={refreshKey} onOpenLead={openLead} onPayment={hasPermission('finance', 'payments') ? setPayer : undefined}
            dealsOf={(id, tasks) => dealsLink(pipelines.find(p => p.code === 'sales') || pipeline, `who=${id}${tasks ? `&tasks=${tasks}` : ''}`)} />
        )}
      </div>

      {leadId && <DealPanel key={leadId} leadId={leadId} onClose={closeOver} {...dealProps} />}
      {contactId && <ContactModal key={contactId} contactId={contactId} onClose={closeOver} onOpenLead={openLead} onOpenContact={openContact} />}

      {/* calls of the school's own telephony ring in their own window when the phone is in the browser */}
      {showCalls && people[me]?.pbxExt && <IncomingCall skipOwn={phoneOn} onOpenLead={openLead} onNewLead={setNewLeadOpen} />}

      {newLeadOpen && (
        <Modal isOpen onClose={() => setNewLeadOpen(false)} title={t('crm.new_deal')}>
          <NewLeadForm preset={newLeadOpen === true ? undefined : newLeadOpen} pipeline={onDeals && mains.includes(pipeline) ? pipeline : pipelines.find(p => p.isDefault) || pipeline}
            onCancel={() => setNewLeadOpen(false)}
            onCreated={(lead) => { setNewLeadOpen(false); refresh(); openLead(lead.id) }} />
        </Modal>
      )}

      {stageFor && funnelOf(stageFor) && (
        <StageSheet lead={stageFor} pipeline={funnelOf(stageFor)} onClose={() => setStageFor(null)}
          onPick={(stage) => { setStageFor(null); moveLead(stageFor, stage) }} />
      )}
      {pendingMove && (pendingMove.missing.length > 0 ? (
        <StageFieldsDialog {...pendingMove} onCancel={cancelMove} onConfirm={async (extra) => {
          if (!pendingMove.ask) { confirmMove(extra); return }
          try {
            await crm.updateLead(pendingMove.lead.id, extra)
            setPendingMove(m => ({ ...m, missing: [], lead: { ...m.lead, ...extra } }))
          } catch (err) { toast(err.message, 'error') }
        }} />
      ) : pendingMove.ask === 'lesson' ? (
        // the booking moves the stage by itself
        <BookLessonDialog lead={pendingMove.lead} onClose={cancelMove} onBooked={() => { setPendingMove(null); toast(t('crm.lessons.booked'), 'success', 2000); refresh() }} onSkip={() => confirmMove()} />
      ) : pendingMove.ask === 'postpone' ? (
        <PostponeReturnDialog name={pendingMove.lead.contact?.name || pendingMove.lead.title} onClose={cancelMove} onSave={async (extra) => confirmMove(extra)} />
      ) : pendingMove.stage.kind === 'lost' ? (
        <LossReasonDialog lead={pendingMove.lead} preset={pendingMove.preset} onCancel={cancelMove} onConfirm={confirmMove} />
      ) : (
        <WonDialog lead={pendingMove.lead} auto={isAuto(pendingMove.lead)} onCancel={cancelMove} onJustMove={() => confirmMove()}
          onPayment={() => { setSaleFor(pendingMove); setPendingMove(null) }} />
      ))}

      <Modal isOpen={!!saleFor} onClose={closeSale} title={t('crm.sale.title')} size="xl">
        {saleFor && (
          <PaymentForm
            onClose={closeSale}
            preselectedStudentId={saleFor.lead.studentId || saleFor.lead.contact?.studentId || undefined}
            prefill={{
              clientName: saleFor.lead.contact?.name || saleFor.lead.title,
              phone: formatPhone(saleFor.lead.contact?.phones?.[0]),
              course: courses.find(c => c.id === saleFor.lead.courseId)?.name || '',
              branch: saleFor.lead.branchId || undefined,
            }}
            // each deal keeps its own unfinished sale
            draftKey={`lead:${saleFor.lead.id}`}
            onSaved={onSaleSaved}
          />
        )}
      </Modal>
      <Modal isOpen={!!payer} onClose={() => setPayer(null)} title={t('crm.pay_next')} size="xl">
        {payer && <PaymentForm mode="doplata" preselectedStudentId={payer.id} onClose={() => { setPayer(null); refresh() }} />}
      </Modal>
    </CrmContext.Provider>
  )
}

function NavTab({ to, active, count, title, children }) {
  return (
    <Link to={to} title={title} aria-label={title} aria-current={active ? 'page' : undefined}
      className={`shrink-0 h-9 flex items-center gap-1.5 px-3 rounded-xl text-sm whitespace-nowrap transition-colors ${
        active ? 'bg-white text-slate-900 font-semibold shadow-sm' : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'}`}>
      {children}
      {count > 0 && <span className={`text-xs font-normal ${active ? 'text-blue-700' : 'text-slate-400'}`}>{count}</span>}
    </Link>
  )
}
