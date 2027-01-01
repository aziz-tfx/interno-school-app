// «Сегодня»: one queue of what to do now, the most urgent first. Shown as the
// first screen of the CRM and on «Мой день» — the same data in both places.
// The lists come from the server (server/src/routes/crm/today.js); payments we
// are waiting for come from the students the site has already loaded.

import { useState, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { Check, Hand, CreditCard, MessageCircle } from 'lucide-react'
import { useAuth } from '../../contexts/AuthContext'
import { useData } from '../../contexts/DataContext'
import { crm, sourceMeta, ago, formatDue, formatDateTime, formatSum, isPostpay, formatDay, DUE_TEXT, taskText } from '../../backend/crm'
import { expectedPayments } from '../../utils/debts'
import { workMinutes } from '../../utils/workTime'
import { normalizePhone } from '../../utils/phone'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive, useMinute } from './useLive'
import { SkeletonRows, Empty, Failed, Stale, CallButton, WriteButton } from './common'
import { NextTaskDialog } from './TaskDialogs'

const LATE_MIN = 15 // a new request nobody answered for this long is red
const FIRST = 8 // rows of one kind shown at once
const CRM_STAFF = ['owner', 'admin', 'branch_director', 'branch_admin', 'rop', 'sales', 'smm']

/** «Сегодня» of a person ('me' or an id) or of everybody ('all'). */
export const useToday = (who = 'me') =>
  useLive(() => crm.today(who), `today:${who}`, ['crm_leads', 'crm_tasks', 'crm_activities', 'crm_lesson_bookings', 'crm_agent_status', 'crm_conversations'], { delay: 800 })

/** «Перезвонить: … с номера +998…» — a missed call of a number nobody knows yet. */
const numberIn = (text) => /\+(998\d{9})\b/.exec(text || '')?.[1]

export default function TodayQueue({ live, who = 'me', onOpenLead, onPayment, withPayments = false }) {
  const { user, employees, hasPermission } = useAuth()
  const { courses, students, payments, getStudentIncome, branches } = useData()
  const [dialog, setDialog] = useState(null) // { leadId, name, task?, assigneeId }
  const [busy, setBusy] = useState(null)
  const { data, error, reload } = live
  const me = user?._docId
  useMinute()

  const staff = useMemo(() => employees.filter(e => CRM_STAFF.includes(e.role) && e.status !== 'fired' && !e.deleted), [employees])
  const people = useMemo(() => Object.fromEntries(employees.map(e => [e._docId, e])), [employees])
  const showMoney = withPayments && who === 'me' && hasPermission('finance')
  const due = useMemo(
    () => (showMoney ? expectedPayments({ students, getStudentIncome, user, branches }).filter(e => e.daysUntil !== null && e.daysUntil <= 0) : []),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [showMoney, students, payments, user, branches]
  )

  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <SkeletonRows />
  const { canWrite } = data
  // debts the CRM has already set a task for are not listed twice
  const tasked = new Set([...data.overdue.items, ...data.today.items].filter(x => isPostpay(x.lead)).map(x => x.lead.studentId))
  const unasked = due.filter(e => !tasked.has(e.student.id))

  const run = async (id, fn, message) => {
    if (busy) return
    setBusy(id)
    try {
      await fn()
      if (message) toast(message, 'success', 2000)
    } catch (err) {
      toast(err.message, 'error')
    }
    await reload()
    setBusy(null)
  }
  const take = (item) => run(item.lead.id,
    () => crm.updateLead(item.lead.id, { responsibleId: me, ...(item.takeStageId && { stageId: item.takeStageId }) }), t('crm.today.taken'))
  const finish = (task) => (task.needsNext
    ? setDialog({ leadId: task.leadId, name: nameOf(task.lead), task, assigneeId: task.assigneeId })
    : run(task.id, () => crm.updateTask(task.id, { done: true }), t('crm.task.closed')))
  const plan = (lead) => setDialog({ leadId: lead.id, name: nameOf(lead), assigneeId: lead.responsibleId || me })
  const course = (lead) => courses.find(c => c.id === lead?.courseId)?.name

  const taskRow = (task, state) => (
    <Row key={task.id} tone={DUE_TEXT[state]} when={formatDue(task.dueAt)} name={task.lead ? nameOf(task.lead) : t('crm.today.own_task')}
      what={taskText(task.text)} owner={who !== 'me' && people[task.assigneeId]?.name} lead={task.lead} onOpen={onOpenLead}>
      {task.lead && <><CallButton contact={task.lead.contact} /><WriteButton contact={task.lead.contact} source={task.lead.source} chats={task.lead.chats} /></>}
      {!task.lead && numberIn(task.text) && <CallButton contact={{ phones: [numberIn(task.text)] }} />}
      {onPayment && isPostpay(task.lead) && <PayButton onClick={() => onPayment({ id: task.lead.studentId })} />}
      {(canWrite || !task.leadId) && <DoneButton busy={busy === task.id} onClick={() => finish(task)} />}
    </Row>
  )
  const dealRow = (item, { when, tone, what, canTake = false }) => {
    const free = canTake && !item.lead.responsibleId
    return (
      <Row key={item.lead.id} tone={tone} when={when} name={nameOf(item.lead)} what={what} lead={item.lead} onOpen={onOpenLead}
        owner={free ? t('crm.nobody') : who !== 'me' && people[item.lead.responsibleId]?.name}>
        <CallButton contact={item.lead.contact} /><WriteButton contact={item.lead.contact} source={item.lead.source} chats={item.lead.chats} />
        {canWrite && (free ? (
          <button type="button" disabled={busy === item.lead.id} onClick={() => take(item)}
            className="inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium px-2.5 py-2 max-md:flex-1 bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50">
            <Hand size={14} /> {t('crm.today.take')}
          </button>
        ) : <DoneButton busy={busy === item.lead.id} onClick={() => plan(item.lead)} />)}
      </Row>
    )
  }
  // with the rule on — minutes of working time: a request at night is not late till morning
  const isLate = (at) => (data.answerNorm ? workMinutes(at, Date.now(), data.answerNorm.hours) > data.answerNorm.minutes : Date.now() - Date.parse(at) > LATE_MIN * 60_000)
  const confirm = (item, status) => run(item.bookingId, () => crm.markBooking(item.bookingId, status))
  const about = (lead) => [sourceMeta(lead.source).label, course(lead)].filter(Boolean).join(' · ')

  const groups = [
    ['missed', data.missed.total, data.missed.items.map(i => dealRow(i, {
      when: ago(i.at), tone: 'text-red-600 font-medium', what: `${t('crm.today.missed_call')} · ${formatDateTime(i.at)}`, canTake: true,
    }))],
    ['messages', data.messages?.total || 0, (data.messages?.items || []).map(i => (
      <Row key={i.chatId} tone={isLate(i.at) ? 'text-red-600 font-medium' : 'text-amber-700 font-medium'} when={ago(i.at)} name={i.name || t('crm.no_name')}
        what={[t(`crm.source.${i.channel}`), i.reason, i.text].filter(Boolean).join(' · ')} owner={who !== 'me' && people[i.responsibleId]?.name}>
        {i.phone && <CallButton contact={{ phones: [i.phone] }} />}
        <Link to={`/crm/chats?chat=${i.chatId}`} className="btn inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium px-2.5 py-2 max-md:flex-1 bg-blue-600 text-white hover:bg-blue-700">
          <MessageCircle size={14} /> {t('crm.chat.reply')}
        </Link>
      </Row>
    ))],
    ['leads', data.leads.total, data.leads.items.map(i => dealRow(i, {
      when: ago(i.at), tone: isLate(i.at) ? 'text-red-600 font-medium' : 'text-amber-700 font-medium', what: about(i.lead), canTake: true,
    }))],
    ['overdue', data.overdue.total, data.overdue.items.map(x => taskRow(x, 'overdue'))],
    ['lessons', data.lessons?.total || 0, (data.lessons?.items || []).map(i => {
      const past = Date.parse(i.at) <= Date.now()
      return (
        <Row key={i.bookingId} tone={past ? 'text-red-600 font-medium' : 'text-amber-700 font-medium'} when={formatDue(i.at)} name={nameOf(i.lead)} lead={i.lead} onOpen={onOpenLead}
          what={[t(past ? 'crm.today.lesson_mark' : 'crm.today.lesson_confirm'), courses.find(c => c.id === i.courseId)?.name].filter(Boolean).join(' · ')}
          owner={who !== 'me' && people[i.lead.responsibleId]?.name}>
          {!past && <><CallButton contact={i.lead.contact} /><WriteButton contact={i.lead.contact} source={i.lead.source} chats={i.lead.chats} /></>}
          {canWrite && (past ? ['came', 'missed'] : ['confirmed']).map(s => (
            <button key={s} type="button" disabled={busy === i.bookingId} onClick={() => confirm(i, s)}
              className={`inline-flex items-center justify-center rounded-lg text-xs font-medium px-2.5 py-2 max-md:flex-1 disabled:opacity-50 ${s === 'missed' ? 'border border-red-200 text-red-700 hover:border-red-600' : 'border border-emerald-300 text-emerald-700 hover:border-emerald-600'}`}>{t(`crm.lessons.do.${s}`)}</button>
          ))}
        </Row>
      )
    })],
    ['payments', unasked.length, [...unasked].reverse().map(e => (
      <Row key={e.student.id} tone={DUE_TEXT[e.daysUntil < 0 ? 'overdue' : 'today']}
        when={e.daysUntil === 0 ? t('crm.time.today') : e.nextPaymentDate.split('-').reverse().slice(0, 2).join('.')}
        name={e.student.name} what={[t(e.due < e.debt ? 'crm.today.to_pay' : 'crm.today.left_to_pay', { sum: formatSum(e.due) }), e.student.group].filter(Boolean).join(' · ')}>
        <CallButton contact={contactOf(e.student)} /><WriteButton contact={contactOf(e.student)} />
        {onPayment && <PayButton onClick={() => onPayment(e.student)} />}
      </Row>
    ))],
    ['today', data.today.total, data.today.items.map(x => taskRow(x, 'today'))],
    ['idle', data.idle.total, data.idle.items.map(i => dealRow(i, { when: ago(i.at), tone: 'text-slate-500', what: [t('crm.no_task'), about(i.lead)].join(' · ') }))],
    ['returns', data.returns?.total || 0, (data.returns?.items || []).map(i => dealRow(i, {
      when: formatDay(i.refusedAt), tone: 'text-slate-500', what: [i.reason, course(i.lead)].filter(Boolean).join(' · '), canTake: true,
    }))],
  ].filter(([, total]) => total > 0)

  return (
    <div className="crm space-y-3">
      <Stale error={error} onRetry={reload} />
      {groups.length === 0 ? (
        <div className="glass-card"><Empty title={t('crm.today.empty')} hint={t('crm.today.empty_hint')} /></div>
      ) : (
        <div className="glass-card overflow-hidden" data-testid="today-queue">
          {groups.map(([id, total, rows], i) => <Group key={id} id={id} total={total} rows={rows} i={i} />)}
        </div>
      )}
      {dialog && (
        <NextTaskDialog {...dialog} me={me} staff={staff} required={data.nextTaskRequired}
          onClose={() => setDialog(null)} onDone={() => { setDialog(null); reload() }}
          onCloseDeal={onOpenLead && (() => { const id = dialog.leadId; setDialog(null); onOpenLead(id) })} />
      )}
    </div>
  )
}

const nameOf = (lead) => lead?.contact?.name || lead?.title || t('crm.no_name')
const contactOf = (student) => {
  const phone = normalizePhone(student.phone)
  return { phones: phone ? [phone] : [] }
}

function PayButton({ onClick }) {
  return (
    <button type="button" onClick={onClick}
      className="inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium px-2.5 py-2 max-md:flex-1 inked hover:opacity-85">
      <CreditCard size={14} /> {t('crm.pay')}
    </button>
  )
}

function DoneButton({ busy, onClick }) {
  return (
    <button type="button" disabled={busy} onClick={onClick}
      className="inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium px-2.5 py-2 max-md:flex-1 border border-slate-200 text-slate-800 hover:border-emerald-600 hover:text-emerald-700 disabled:opacity-50">
      <Check size={14} /> {t('crm.done')}
    </button>
  )
}

// red is for what is already late; the rest is ink
const HEAD = { missed: 'text-red-600', messages: 'text-red-600', leads: 'text-red-600', overdue: 'text-red-600', payments: 'text-slate-900', today: 'text-slate-900', idle: 'text-slate-400', lessons: 'text-slate-900', returns: 'text-slate-400' }

/** The count stands large at the left, its rows run at the right. */
function Group({ id, total, rows, i }) {
  const [all, setAll] = useState(false)
  const shown = all ? rows : rows.slice(0, FIRST)
  return (
    <section className="rise border-b border-slate-200 last:border-0 lg:grid lg:grid-cols-[200px_minmax(0,1fr)]" style={{ '--i': i }} data-group={id}>
      <h3 className="px-4 pt-4 max-lg:pb-1 lg:py-4 flex items-baseline gap-2.5 lg:block lg:border-r border-slate-100">
        <span className={`display block text-3xl lg:text-[2.75rem] ${HEAD[id]}`}>{total}</span>
        <span className="text-sm text-slate-700 lg:block lg:mt-1.5 lg:leading-snug text-balance">{t(`crm.today.group.${id}`)}</span>
      </h3>
      <div className="min-w-0 lg:py-1.5">
      <ul className="divide-y divide-slate-100">{shown}</ul>
      {rows.length > shown.length && (
        <button type="button" onClick={() => setAll(true)} className="px-3 md:px-4 py-2 text-xs font-medium text-blue-600 hover:text-blue-700">
          {t('crm.show_more', { n: rows.length - shown.length })}
        </button>
      )}
      {all && total > rows.length && <p className="px-3 md:px-4 py-2 text-xs text-slate-500">{t('crm.today.shown_of', { n: rows.length, total })}</p>}
      </div>
    </section>
  )
}

function Row({ when, tone, name, what, owner, lead, onOpen, children }) {
  return (
    <li className="flex flex-col gap-2 px-4 py-3 md:flex-row md:items-center md:gap-4 md:py-2.5 hover:bg-slate-50">
      <div className="flex-1 min-w-0 md:flex md:items-baseline md:gap-4">
        <span className={`block md:w-24 md:shrink-0 text-xs tabular-nums ${tone}`}>{when}</span>
        <span className="block min-w-0 md:w-48 md:shrink-0 truncate text-sm font-medium text-slate-900">
          {lead && onOpen
            ? <button type="button" onClick={() => onOpen(lead.id)} className="max-w-full truncate hover:text-blue-700 hover:underline align-bottom">{name}</button>
            : name}
        </span>
        <span className="block min-w-0 md:flex-1 text-sm text-slate-600 md:truncate" title={what}>
          {what}{owner && <span className="text-slate-500"> · {owner}</span>}
        </span>
      </div>
      <div className="flex gap-1.5 md:shrink-0">{children}</div>
    </li>
  )
}
