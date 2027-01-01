// The deal: a page of its own (/crm/leads/:id) or a side panel over whatever
// CRM screen it was opened from (?lead=). The same card in both: who, how to
// reach them and the payment always on top; then «Дальше», «История» and
// «О клиенте» — side by side on a computer, three tabs on a phone.

import { useState, useEffect, useRef, useMemo } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft, X, MoreHorizontal, Maximize2, Link2, Trash2, CreditCard, Copy, Check, Plus, Undo2, Hand,
  Paperclip, Download, FileText, Loader, ChevronDown, ChevronRight, StickyNote,
} from 'lucide-react'
import { crm, sourceMeta, formatPhone, formatDateTime, formatDue, dueState, duration, bookingGaps, dataName, isPostpay, ruleOf, writeLinks, DUE_TEXT, taskText } from '../../backend/crm'
import { useAuth } from '../../contexts/AuthContext'
import { useData } from '../../contexts/DataContext'
import { FORMATS, LANGUAGES } from '../../utils/stageFields'
import { normalizePhone } from '../../utils/phone'
import { sameBranch } from '../../utils/branchMatch'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { StudentSnapshot, OpenProfile } from '../ClientCard'
import ActivityItem from './ActivityItem'
import PlanBlock from './PlanBlock'
import ReturnBlock from './ReturnBlock'
import { LessonBlock } from './CrmLessons'
import { TextField, SelectField, CustomField } from './Fields'
import { NextTaskDialog, TaskFields, emptyTask, taskBody, taskReady } from './TaskDialogs'
import { useLive } from './useLive'
import { useCrm, Spinner, Failed, Stale, CallButton, WriteButton, Popover, menuItem, primaryBtn, quietBtn } from './common'

/** The deal over the screen it was opened from. Escape and a click outside close it. */
export function DealPanel({ onClose, ...props }) {
  const panel = useRef(null)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    const before = document.activeElement
    panel.current?.focus()
    const onKey = (e) => {
      // dialogs opened from the deal are on top of it and close first
      if (e.key !== 'Escape' || document.querySelector('.modal-body')) return
      if (/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) document.activeElement.blur()
      else close.current()
    }
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey); before?.focus?.() }
  }, [])
  return createPortal(
    <div className="crm fixed inset-0 z-[45]">
      <div className="absolute inset-0 bg-slate-900/25 max-md:hidden" onClick={onClose} />
      <div ref={panel} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t('crm.deal')} data-testid="deal-panel"
        className="absolute inset-y-0 right-0 w-full md:w-[min(920px,calc(100vw-6rem))] bg-white shadow-2xl flex flex-col outline-none animate-[scaleIn_150ms_ease-out]">
        <DealCard {...props} panel onClose={onClose} />
      </div>
    </div>, document.body)
}

const TABS = ['next', 'history', 'about']

export default function DealCard({ leadId, panel = false, reloadKey, onClose, onOpenPage, onOpenLead, onOpenContact, onMove, onPickStage, stageLocked, onSale, canPay, onChanged, onNoShow }) {
  const { me, can, pipelines, allStages, people, settings, staff } = useCrm()
  const { hasPermission } = useAuth()
  const { students, getStudentById, getStudentIncome, payments } = useData()
  const [tab, setTab] = useState('next')
  const [closing, setClosing] = useState(null) // the task being closed

  const withChats = !!ruleOf(settings, 'chats') && can.chat
  const { data, error, reload, setData } = useLive(async () => {
    const lead = await crm.lead(leadId)
    const [activities, files, chats] = await Promise.all([
      lead.contactId ? crm.contactActivities(lead.contactId) : crm.activities(leadId),
      crm.files(leadId),
      withChats && lead.contactId ? crm.chats({ contactId: lead.contactId }).then(r => r.items).catch(() => []) : [],
    ])
    return { lead, activities, files, chats }
  }, `${leadId}:${withChats}`, ['crm_leads', 'crm_activities', 'crm_tasks', 'crm_files', 'crm_contacts', 'crm_lesson_bookings'], { delay: 300 })
  useEffect(() => { if (reloadKey) reload() }, [reloadKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const lead = data?.lead?.id === leadId ? data.lead : null
  // The same person as a student: linked at the sale, else found by phone
  const student = useMemo(() => {
    if (!lead) return null
    const linked = getStudentById(lead.studentId || lead.contact?.studentId)
    if (linked) return linked
    const phones = lead.contact?.phones || []
    return phones.length ? students.find(s => s.status !== 'archived' && phones.includes(normalizePhone(s.phone))) || null : null
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [lead, students])
  const studentPayments = useMemo(
    () => (student && can.seeMoney && hasPermission('students') ? getStudentIncome(student.id).filter(p => !p.cancelled) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [student, can.seeMoney, payments]
  )

  const head = (children) => (
    <header className="shrink-0 px-3 md:px-5 pt-3 pb-2.5 border-b border-slate-200 space-y-2.5">{children}</header>
  )
  const back = (
    <button type="button" onClick={onClose} aria-label={t(panel ? 'crm.close' : 'crm.back')} title={t(panel ? 'crm.close' : 'crm.back')} className="shrink-0 p-2 -ml-2 rounded-xl text-slate-500 hover:text-slate-900 hover:bg-white/70">
      {panel ? <X size={20} className="max-md:hidden" /> : null}
      <ArrowLeft size={20} className={panel ? 'md:hidden' : ''} />
    </button>
  )
  if (!lead) {
    return (
      <>
        {head(<div className="flex items-center gap-2">{back}<h2 className="text-lg font-bold text-slate-900">{t('crm.deal')}</h2></div>)}
        {error ? (error.status === 404
          ? <p className="text-sm text-slate-600 text-center py-14 px-4">{t('crm.deal_missing')}</p>
          : <Failed error={error} onRetry={reload} />) : <Spinner />}
      </>
    )
  }

  const { activities, files, chats } = data
  const contact = lead.contact
  const pipeline = pipelines.find(p => p.id === lead.pipelineId)
  const stage = allStages[lead.stageId]
  const openTasks = (lead.tasks || []).filter(x => !x.doneAt)
  const isOpen = stage?.kind === 'open'
  const name = contact?.name || lead.title || t('crm.no_name')
  // the schedule moves this deal and sets its tasks
  const plan = !!settings?.paymentPlans && isPostpay(lead) && !!lead.studentId
  const pay = can.write && (!plan || canPay) ? () => onSale(lead) : null

  /** Rejects when not saved: the field shows why. */
  const save = async (patch) => {
    const updated = await crm.updateLead(lead.id, patch)
    setData(d => ({ ...d, lead: { ...d.lead, ...updated, contact: d.lead.contact, tasks: d.lead.tasks } }))
    onChanged()
  }
  const attempt = (fn, message) => fn().then(() => { if (message) toast(message, 'success', 2000) }).catch(err => toast(err.message, 'error')).finally(reload)
  const take = () => {
    const next = stage?.code === 'inbox' && pipeline.stages.find(s => s.code === 'new')
    return attempt(() => save({ responsibleId: me, ...(next && { stageId: next.id }) }), t('crm.today.taken'))
  }
  const finishTask = (task) => {
    if (isOpen && !plan && openTasks.length === 1) setClosing(task)
    else attempt(() => crm.updateTask(task.id, { done: true }), t('crm.task.closed'))
  }
  const remove = () => {
    if (!window.confirm(t('crm.deal_delete_confirm'))) return
    crm.deleteLead(lead.id).then(() => { onChanged(); onClose() }).catch(err => toast(err.message, 'error'))
  }
  const copy = (text) => navigator.clipboard?.writeText(text).then(() => toast(t('crm.copied'), 'success', 1500)).catch(() => {})
  const move = (s) => onMove(lead, s)

  const blocks = {
    next: <NextBlock {...{ lead, stage, openTasks, student, staff, me, can, people, plan }} onPay={pay} onChanged={onChanged} onMove={move} onOpenLead={onOpenLead} onNoShow={onNoShow} funnel={pipeline?.code} onFinish={finishTask} reload={reload}
      onUndo={(task) => attempt(() => crm.updateTask(task.id, { done: false }))} />,
    history: <HistoryBlock {...{ lead, activities, studentPayments, allStages, people, can }} reload={reload} onOpenLead={onOpenLead} />,
    about: <AboutBlock {...{ lead, files, save, copy, reload }} onOpenContact={onOpenContact} />,
  }
  return (
    <>
      {head(
        <>
          <div className="flex flex-wrap md:flex-nowrap items-center gap-x-2 gap-y-2.5">
            {back}
            <div className="flex-1 min-w-0">
              <h2 className="text-base md:text-lg font-bold text-slate-900 truncate leading-tight">{name}</h2>
              <p className="text-xs text-slate-500 truncate">
                {contact?.phones?.[0] && <button type="button" onClick={() => copy(`+${contact.phones[0]}`)} title={t('crm.copy')} className="hover:text-slate-900">{formatPhone(contact.phones[0])}</button>}
                {contact?.phones?.[0] && ' · '}{lead.source && `${sourceMeta(lead.source).label} · `}{formatDateTime(lead.createdAt)}
              </p>
            </div>
            <div className="flex gap-2 max-md:order-last max-md:w-full">
              <CallButton contact={contact} look="head" />
              <WriteButton contact={contact} source={lead.source} look="head" chats={chats} />
              {pay && !plan && (
                <button type="button" onClick={pay} className="inline-flex items-center justify-center gap-1.5 rounded-xl text-sm font-medium px-3.5 py-2 max-md:flex-1 max-md:px-2 bg-emerald-600 text-white hover:bg-emerald-700">
                  <CreditCard size={16} className="shrink-0" /> <span>{t('crm.pay')}</span>
                </button>
              )}
            </div>
            <Popover button={<MoreHorizontal size={20} />} buttonProps={{ 'aria-label': t('crm.more_actions'), title: t('crm.more_actions'), className: 'shrink-0 p-2 rounded-xl text-slate-500 hover:text-slate-900 hover:bg-white/70' }}>
              {close => (
                <>
                  {panel && <button type="button" className={menuItem} onClick={() => { close(); onOpenPage(lead.id) }}><Maximize2 size={15} /> {t('crm.open_page')}</button>}
                  <button type="button" className={menuItem} onClick={() => { close(); copy(`${window.location.origin}/crm/leads/${lead.id}`) }}><Link2 size={15} /> {t('crm.copy_link')}</button>
                  {can.delete && <button type="button" className={`${menuItem} !text-red-600`} onClick={() => { close(); remove() }}><Trash2 size={15} /> {t('crm.deal_delete')}</button>}
                </>
              )}
            </Popover>
          </div>
          <div className="flex items-center gap-2">
            {can.write && !lead.responsibleId && isOpen && (
              <button type="button" onClick={take} className={`${primaryBtn} !py-1.5 !px-3 shrink-0`}><Hand size={15} /> {t('crm.take')}</button>
            )}
            <StageStrip pipeline={pipeline} lead={lead} stage={stage} disabled={!can.write} locked={(s) => !!stageLocked?.(lead, s)} onMove={move} onPick={() => onPickStage(lead)} />
          </div>
          <div role="tablist" className="md:hidden flex gap-1 bg-slate-100 rounded-xl p-1">
            {TABS.map(id => (
              <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => setTab(id)}
                className={`flex-1 py-2 text-sm rounded-lg ${tab === id ? 'bg-white text-slate-900 font-medium shadow-sm' : 'text-slate-500'}`}>{t(`crm.block.${id}`)}</button>
            ))}
          </div>
        </>
      )}
      <div className="flex-1 min-h-0 overflow-y-auto overscroll-contain px-3 md:px-5 py-4">
        {error && <div className="mb-3"><Stale error={error} onRetry={reload} /></div>}
        <div className={`grid gap-x-6 gap-y-5 items-start md:grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] md:grid-rows-[auto_1fr] ${panel ? '' : 'lg:grid-cols-[minmax(0,280px)_minmax(0,1fr)_minmax(0,300px)] lg:grid-rows-1'}`}>
          {TABS.map(id => (
            <section key={id} data-block={id} aria-label={t(`crm.block.${id}`)} className={`min-w-0 space-y-3 ${tab === id ? '' : 'max-md:hidden'} ${
              id === 'history' ? `md:col-start-2 md:row-start-1 md:row-span-2 ${panel ? '' : 'lg:row-span-1'}`
                : id === 'about' ? `md:col-start-1 md:row-start-2 ${panel ? '' : 'lg:row-start-1'}`
                  : `md:col-start-1 md:row-start-1 ${panel ? '' : 'lg:col-start-3'}`}`}>
              <h3 className="max-md:hidden text-sm font-semibold text-slate-900">{t(`crm.block.${id}`)}</h3>
              {blocks[id]}
            </section>
          ))}
        </div>
      </div>
      {closing && (
        <NextTaskDialog leadId={lead.id} name={name} task={closing} required={!!settings?.nextTask} me={me} staff={staff} assigneeId={closing.assigneeId}
          onClose={() => setClosing(null)} onDone={() => { setClosing(null); reload() }}
          onCloseDeal={() => { setClosing(null); move(pipeline.stages.find(s => s.kind === 'lost')) }} />
      )}
    </>
  )
}

// ─── Stage strip ────────────────────────────────────────────────────────
function StageStrip({ pipeline, lead, stage, disabled, locked, onMove, onPick }) {
  const strip = useRef(null)
  useEffect(() => {
    const now = strip.current?.querySelector('[aria-current]')
    if (now) strip.current.scrollTo({ left: now.offsetLeft - strip.current.offsetLeft - 80 })
  }, [lead.stageId])
  if (!pipeline) return null
  const fixed = pipeline.stages.every(s => s.id === lead.stageId || locked(s))
  const at = pipeline.stages.findIndex(s => s.id === lead.stageId)
  return (
    <>
      <button type="button" onClick={onPick} disabled={disabled || fixed} title={fixed ? t('crm.pay.stage_locked') : undefined}
        className="md:hidden flex-1 min-w-0 flex items-center gap-2 px-3 py-2 rounded-xl text-sm bg-white/70 border border-slate-200 text-slate-800">
        <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: stage?.color || '#94a3b8' }} />
        <span className="flex-1 min-w-0 truncate text-left"><span className="text-slate-500">{t('crm.stage')}: </span>{dataName(stage?.name) || '—'}</span>
        {!fixed && <ChevronDown size={16} className="shrink-0 text-slate-400" />}
      </button>
      <div ref={strip} role="group" aria-label={t('crm.stages')} title={fixed ? t('crm.pay.stage_locked') : undefined} className="max-md:hidden flex-1 min-w-0 flex gap-1 overflow-x-auto no-scrollbar">
        {pipeline.stages.map((s, i) => {
          const now = s.id === lead.stageId
          const passed = i < at && s.kind === 'open' && stage?.kind !== 'lost'
          const tone = now ? 'text-white border-transparent font-medium'
            : passed ? 'bg-blue-50 text-blue-700 border-transparent'
              : `bg-white/70 border-slate-200 ${locked(s) ? '' : 'hover:bg-white'} ${s.kind === 'won' ? 'text-emerald-700' : s.kind === 'lost' ? 'text-red-600' : 'text-slate-600'}`
          return (
            <button key={s.id} type="button" disabled={disabled || now || locked(s)} aria-current={now ? 'step' : undefined} onClick={() => onMove(s)}
              className={`flex-1 shrink-0 whitespace-nowrap px-2.5 py-1.5 !rounded-md text-xs border transition-colors ${tone}`}
              style={now ? { background: s.color || '#6161ff' } : undefined}>
              {dataName(s.name)}
            </button>
          )
        })}
      </div>
    </>
  )
}

// ─── «Дальше»: tasks, payment and contract ──────────────────────────────
function NextBlock({ lead, stage, openTasks, student, staff, me, can, people, plan, funnel, onPay, onChanged, onMove, onOpenLead, onNoShow, onFinish, onUndo, reload }) {
  const { reasonName, settings } = useCrm()
  const [form, setForm] = useState(null)
  const [busy, setBusy] = useState(false)
  const done = (lead.tasks || []).filter(x => x.doneAt)
  const gaps = bookingGaps(lead, stage)
  const add = async () => {
    if (busy || !taskReady(form)) return
    setBusy(true)
    try {
      await crm.createTask({ leadId: lead.id, ...taskBody(form) })
      setForm(null)
      await reload()
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }
  return (
    <>
      {plan && <PlanBlock studentId={lead.studentId} onPay={onPay} onChanged={() => { reload(); onChanged() }} />}
      {gaps.length > 0 && <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('crm.deal_gaps', { list: gaps.join(', ') })}</p>}
      {stage?.kind === 'lost' && lead.lossReason && <p className="text-sm text-red-600 bg-red-50 rounded-xl px-3 py-2">{t('crm.deal_lost', { reason: reasonName(lead.lossReason) })}</p>}

      {ruleOf(settings, 'return_leads') && <ReturnBlock lead={lead} stage={stage} isReturn={funnel === 'return'} canWrite={can.write} onMove={onMove} onOpenLead={onOpenLead} />}
      {ruleOf(settings, 'lessons') && funnel === 'sales' && stage?.kind === 'open' && (
        <LessonBlock lead={lead} canWrite={can.write} onChanged={() => { reload(); onChanged() }} onNoShow={onNoShow} />
      )}

      {openTasks.length === 0 && !form && !plan && (
        <p className={`text-sm rounded-xl px-3 py-2 ${stage?.kind === 'open' ? 'text-red-600 bg-red-50' : 'text-slate-500 bg-white/50'}`}>{t('crm.no_task')}</p>
      )}
      {openTasks.map(x => {
        const due = dueState(x.dueAt)
        return (
          <div key={x.id} className="flex items-start gap-2 rounded-xl bg-white/70 border border-slate-200 p-3">
            <div className="flex-1 min-w-0">
              <p className="text-sm text-slate-800 [overflow-wrap:anywhere]">{taskText(x.text)}</p>
              <p className="text-xs text-slate-500 mt-0.5"><span className={DUE_TEXT[due]} title={t(`crm.due.${due}`)}>{formatDue(x.dueAt)}</span> · {people[x.assigneeId]?.name || '—'}</p>
            </div>
            {(can.write || x.assigneeId === me) && (
              <button type="button" onClick={() => onFinish(x)} className="shrink-0 inline-flex items-center gap-1 rounded-lg text-xs font-medium px-2.5 py-2 bg-emerald-50 text-emerald-700 hover:bg-emerald-100"><Check size={14} /> {t('crm.done')}</button>
            )}
          </div>
        )
      })}
      {form ? (
        <div className="rounded-xl border border-blue-200 bg-blue-50/50 p-3 space-y-3">
          <TaskFields value={form} onChange={setForm} staff={staff} onEnter={add} />
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setForm(null)} className="px-3 py-2 text-sm rounded-xl text-slate-600 hover:bg-white">{t('crm.cancel')}</button>
            <button type="button" onClick={add} disabled={busy || !taskReady(form)} className={primaryBtn}>{t('crm.task.set')}</button>
          </div>
        </div>
      ) : can.write && (
        <button type="button" onClick={() => setForm(emptyTask(lead.responsibleId || me))} className={`${quietBtn} w-full`}><Plus size={15} /> {t('crm.task.add')}</button>
      )}
      {done.length > 0 && (
        <details className="group text-sm">
          <summary className="cursor-pointer list-none flex items-center gap-1 text-xs text-slate-500 hover:text-slate-800"><ChevronRight size={13} className="group-open:rotate-90 transition-transform" /> {t('crm.task.done_list', { n: done.length })}</summary>
          <ul className="mt-2 space-y-1.5">
            {done.map(x => (
              <li key={x.id} className="flex items-center gap-2 text-slate-500">
                <span className="flex-1 min-w-0 truncate line-through" title={taskText(x.text)}>{taskText(x.text)}</span>
                {can.write && <button type="button" onClick={() => onUndo(x)} aria-label={t('crm.task.undo')} title={t('crm.task.undo')} className="p-1.5 text-slate-400 hover:text-slate-700"><Undo2 size={14} /></button>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {/* payment, debt and contract of the same person as a student */}
      {plan ? <OpenProfile student={student} /> : <StudentSnapshot studentId={student?.id} phones={lead.contact?.phones} />}
    </>
  )
}

// ─── «История»: everything that happened with this client ───────────────
const KINDS = { note: ['note'], call: ['call'], message: ['message'], stage: ['stage_change'], money: ['payment', 'sale'] }

function HistoryBlock({ lead, activities, studentPayments, allStages, people, can, reload, onOpenLead }) {
  const [note, setNote] = useState('')
  const [posting, setPosting] = useState(false)
  const [noteError, setNoteError] = useState('')
  const [kind, setKind] = useState('')
  const items = useMemo(() => [
    ...activities,
    ...studentPayments.map(p => ({ id: `pay-${p.id}`, type: 'payment', leadId: lead.id, createdAt: p.createdAt || `${p.date}T12:00:00`, meta: { amount: p.amount } })),
  ].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)), [activities, studentPayments, lead.id])
  // a filter only for what there is
  const kinds = Object.keys(KINDS).filter(k => items.some(a => KINDS[k].includes(a.type)))
  const shown = kind && kinds.includes(kind) ? items.filter(a => KINDS[kind].includes(a.type)) : items

  const add = async () => {
    const body = note.trim()
    if (!body || posting) return
    setPosting(true)
    setNoteError('')
    try {
      await crm.addNote(lead.id, body)
      setNote('')
      await reload()
    } catch (err) {
      setNoteError(err.message)
    }
    setPosting(false)
  }
  return (
    <>
      {can.write && (
        <div className="space-y-2">
          <textarea value={note} onChange={e => setNote(e.target.value)} rows={2} maxLength={5000} aria-label={t('crm.note.add')} placeholder={t('crm.note.placeholder')}
            onKeyDown={e => e.key === 'Enter' && (e.ctrlKey || e.metaKey) && add()}
            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm resize-y focus:outline-none focus:ring-2 focus:ring-blue-500" />
          {noteError && <p role="alert" className="text-xs text-red-600">{t('crm.not_saved')}: {noteError}</p>}
          {note.trim() && (
            <div className="flex justify-end">
              <button type="button" onClick={add} disabled={posting} className={primaryBtn}>{posting ? <Loader size={14} className="animate-spin" /> : <StickyNote size={14} />} {t('crm.note.add')}</button>
            </div>
          )}
        </div>
      )}
      {kinds.length > 1 && (
        <div className="flex flex-wrap gap-1.5">
          {['', ...kinds].map(k => (
            <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}
              className={`px-2.5 py-1.5 rounded-lg text-xs ${kind === k ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-500 hover:text-slate-800 hover:bg-white/70'}`}>{t(`crm.kind.${k || 'all'}`)}</button>
          ))}
        </div>
      )}
      <div className="space-y-3">
        {shown.length === 0 && <p className="text-sm text-slate-500">{t('crm.history_empty')}</p>}
        {shown.map(a => <ActivityItem key={a.id} a={a} allStages={allStages} people={people} showLead={a.leadId !== lead.id} onOpenLead={onOpenLead} />)}
      </div>
    </>
  )
}

// ─── «О клиенте»: contact, what they want, files ────────────────────────
function AboutBlock({ lead, files, save, copy, reload, onOpenContact }) {
  const { me, can, staff, courses, branches, fields, tags } = useCrm()
  const contact = lead.contact
  // Without the right to hand deals out a free deal can only be taken
  const owners = can.assign ? staff : staff.filter(e => e._docId === me || e._docId === lead.responsibleId)
  // a branch may be stored in another spelling than the list has
  const branchId = branches.find(b => b.id === lead.branchId)?.id || branches.find(b => sameBranch(b.id, lead.branchId, branches))?.id || lead.branchId
  const responseMin = lead.firstResponseAt && !lead.createdBy
    ? lead.firstResponseMin ?? Math.max(0, Math.round((Date.parse(lead.firstResponseAt) - Date.parse(lead.createdAt)) / 60000)) : null
  const set = (key) => (v) => save({ [key]: v || null })
  return (
    <>
      <div className="space-y-1.5 text-sm">
        {contact ? (
          <button type="button" onClick={() => onOpenContact(contact.id)} className="font-medium text-blue-700 hover:underline text-left">{contact.name || t('crm.no_name')}</button>
        ) : <p className="text-slate-500">{t('crm.no_contact')}</p>}
        {contact?.phones?.map(p => (
          <p key={p} className="flex items-center gap-2 text-slate-700">
            {formatPhone(p)}
            <button type="button" onClick={() => copy(`+${p}`)} title={t('crm.copy')} aria-label={t('crm.copy')} className="p-1.5 -m-1 text-slate-400 hover:text-slate-700"><Copy size={13} /></button>
          </p>
        ))}
        {writeLinks(contact).filter(l => l.label.includes('@')).map(l => <p key={l.id}><a href={l.href} target="_blank" rel="noreferrer" className="text-slate-700 hover:underline">{l.label}</a></p>)}
      </div>
      <fieldset disabled={!can.write} className="grid grid-cols-2 gap-3 min-w-0">
        <SelectField wide label={t('crm.field.courseId')} value={lead.courseId} onSave={set('courseId')} empty={t('crm.not_chosen')} options={courses.map(c => [c.id, c.name])} />
        <SelectField label={t('crm.field.branchId')} value={branchId} onSave={set('branchId')} empty={t('crm.not_chosen')} options={branches.map(b => [b.id, dataName(b.name)])} />
        <SelectField label={t('crm.field.format')} value={lead.format} onSave={set('format')} empty={t('crm.not_chosen')} options={FORMATS.map(k => [k, t(`crm.format.${k}`)])} />
        <SelectField label={t('crm.field.language')} value={lead.language} onSave={set('language')} empty={t('crm.not_chosen')} options={LANGUAGES.map(k => [k, t(`crm.lang.${k}`)])} />
        {can.seeMoney && (
          <TextField label={t('crm.field.amount')} value={lead.amount ? lead.amount.toLocaleString('ru-RU') : ''} inputMode="numeric" clean={s => s.replace(/[^\d\s]/g, '')} parse={s => Number(s.replace(/\s/g, '')) || 0} onSave={v => save({ amount: v })} />
        )}
        <SelectField wide label={t('crm.field.responsible')} value={lead.responsibleId} onSave={set('responsibleId')}
          empty={can.assign || !lead.responsibleId ? t('crm.nobody') : null} options={owners.map(e => [e._docId, e.name])} />
        {fields.filter(f => f.entity === 'lead').map(f => (
          <CustomField key={f.id} field={f} value={lead.custom?.fields?.[f.key]} onSave={v => save({ fields: { [f.key]: v } })} />
        ))}
        <TextField wide label={t('crm.field.title')} value={lead.title} onSave={v => save({ title: v })} />
      </fieldset>
      <Tags value={lead.tags || []} known={tags} disabled={!can.write} onSave={v => save({ tags: v })} />
      <Files lead={lead} files={files} reload={reload} />
      <p className="text-xs text-slate-500">
        {t('crm.created_at', { date: formatDateTime(lead.createdAt) })}
        {responseMin !== null && ` · ${t('crm.first_response', { time: duration(responseMin) })}`}
      </p>
    </>
  )
}

function Tags({ value, known, disabled, onSave }) {
  const [text, setText] = useState('')
  const change = (next) => onSave(next).catch(err => toast(err.message, 'error'))
  const add = () => {
    const tag = text.trim()
    setText('')
    if (tag && !value.includes(tag)) change([...value, tag])
  }
  if (disabled && !value.length) return null
  return (
    <div>
      <p className="text-xs text-slate-500 mb-1.5">{t('crm.tags')}</p>
      <div className="flex flex-wrap items-center gap-1.5">
        {value.map(x => (
          <span key={x} className="flex items-center gap-1 text-xs bg-slate-100 text-slate-700 rounded-lg pl-2.5 pr-1.5 py-1">
            {x}{!disabled && <button type="button" onClick={() => change(value.filter(y => y !== x))} aria-label={t('crm.tag_remove', { tag: x })} className="p-1 -m-0.5 text-slate-400 hover:text-slate-700"><X size={12} /></button>}
          </span>
        ))}
        {!disabled && (
          <>
            <input value={text} onChange={e => setText(e.target.value)} list="crm-tag-suggestions" aria-label={t('crm.tag_add')} placeholder={t('crm.tag_add')}
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add() } }} onBlur={add}
              className="text-xs bg-transparent border border-dashed border-slate-300 rounded-lg focus:border-blue-500 focus:outline-none px-2.5 py-1.5 w-28" />
            <datalist id="crm-tag-suggestions">{known.map(x => <option key={x.name} value={x.name} />)}</datalist>
          </>
        )}
      </div>
    </div>
  )
}

function Files({ lead, files, reload }) {
  const { me, can } = useCrm()
  const input = useRef(null)
  const [uploading, setUploading] = useState(false)
  if (!can.write && !files.length) return null
  const upload = async (list) => {
    setUploading(true)
    for (const file of list) {
      try { await crm.uploadFile(lead.id, file) } catch (err) { toast(`${file.name}: ${err.message}`, 'error') }
    }
    setUploading(false)
    if (input.current) input.current.value = ''
    reload()
  }
  const remove = (f) => {
    if (!window.confirm(t('crm.file.delete_confirm', { name: f.name }))) return
    crm.deleteFile(f.id).then(reload).catch(err => toast(err.message, 'error'))
  }
  const download = (f) => crm.downloadFile(f).catch(err => toast(err.message, 'error'))
  return (
    <div>
      <div className="flex items-center justify-between">
        <p className="text-xs text-slate-500">{t('crm.files')}</p>
        {can.write && (
          <button type="button" onClick={() => input.current?.click()} disabled={uploading} title={t('crm.file.limit')} className="text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1 py-1 disabled:opacity-50">
            {uploading ? <Loader size={14} className="animate-spin" /> : <Paperclip size={14} />} {t('crm.file.attach')}
          </button>
        )}
        <input ref={input} type="file" multiple hidden onChange={e => upload([...e.target.files])} />
      </div>
      {files.map(f => (
        <div key={f.id} className="flex items-center gap-2 text-sm py-1">
          <FileText size={15} className="text-slate-400 shrink-0" />
          <button type="button" onClick={() => download(f)} className="flex-1 min-w-0 text-left truncate text-blue-600 hover:underline">{f.name}</button>
          <span className="text-xs text-slate-500 shrink-0">{f.size > 1048576 ? t('crm.file.mb', { n: (f.size / 1048576).toFixed(1) }) : t('crm.file.kb', { n: Math.max(1, Math.round(f.size / 1024)) })}</span>
          <button type="button" onClick={() => download(f)} aria-label={t('crm.file.download')} title={t('crm.file.download')} className="p-1.5 -m-1 text-slate-400 hover:text-slate-700 shrink-0"><Download size={14} /></button>
          {(can.delete || (can.write && f.uploadedBy === me)) && (
            <button type="button" onClick={() => remove(f)} aria-label={t('crm.file.delete')} title={t('crm.file.delete')} className="p-1.5 -m-1 text-slate-400 hover:text-red-600 shrink-0"><Trash2 size={14} /></button>
          )}
        </div>
      ))}
    </div>
  )
}
