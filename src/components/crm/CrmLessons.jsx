// «Открытые уроки» (docs/ТЗ_CRM.md, 5.2): who comes today and tomorrow, with
// one tap to mark them — made for the administrator's phone at the door.
// Heads and branch administrators plan the lessons here.

import { useState } from 'react'
import { CalendarPlus, CalendarClock, Check, X, Pencil, MoreHorizontal, Users, CircleSlash, Undo2 } from 'lucide-react'
import { useData } from '../../contexts/DataContext'
import { useAuth } from '../../contexts/AuthContext'
import { crm, dataName, formatPhone, formatDue } from '../../backend/crm'
import { LANGUAGES } from '../../utils/stageFields'
import { sameBranch } from '../../utils/branchMatch'
import { isoDaysFromNow, localISO } from '../../utils/dates'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive, useMinute } from './useLive'
import { useCrm, Spinner, Failed, Stale, CallButton, WriteButton, Popover, menuItem, inputCls, primaryBtn } from './common'
import { Dialog, Field } from './PlanDialogs'

const PERIODS = { now: [0, 1], ahead: [0, 30], past: [-30, -1] }

export default function CrmLessons({ period, branchId, onParams, onOpenLead, onNoShow }) {
  const { courses, branches, branchName } = useCrm()
  const [editing, setEditing] = useState(null) // a lesson, or {} for a new one
  const [from, to] = (PERIODS[period] || PERIODS.now).map(isoDaysFromNow)
  const { data, error, loading, reload, setData } = useLive(() => crm.lessons({ from, to }), `lessons:${from}:${to}`, ['crm_open_lessons', 'crm_lesson_bookings'])
  useMinute()

  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  const items = data.items.filter(l => !branchId || sameBranch(l.branchId, branchId, branches))
  if (period === 'past') items.reverse()
  const days = [...new Set(items.map(l => dayOf(l.startsAt)))]

  const mark = async (booking, status) => {
    const put = (b) => setData(d => ({ ...d, items: d.items.map(l => ({ ...l, bookings: l.bookings.map(x => (x.id === b.id ? { ...x, ...b } : x)) })) }))
    put({ id: booking.id, status }) // at once: there is a queue at the door
    try {
      const saved = await crm.markBooking(booking.id, status)
      if (status === 'missed' && saved.misses > 1 && booking.leadId) onNoShow(booking.leadId)
    } catch (err) {
      put({ id: booking.id, status: booking.status })
      toast(err.message, 'error')
    }
    reload()
  }
  const cancel = async (lesson) => {
    if (!window.confirm(t(lesson.taken ? 'crm.lessons.cancel_confirm_n' : 'crm.lessons.cancel_confirm', { n: lesson.taken }))) return
    try { await crm.cancelLesson(lesson.id) } catch (err) { toast(err.message, 'error') }
    reload()
  }
  return (
    <div className={`space-y-3 ${loading ? 'opacity-60' : ''}`}>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-0.5 rounded-xl bg-slate-100 p-1">
          {Object.keys(PERIODS).map(p => (
            <button key={p} type="button" aria-pressed={p === period} onClick={() => onParams({ period: p === 'now' ? '' : p })}
              className={`px-3 py-1.5 rounded-lg text-sm ${p === period ? 'bg-white text-slate-900 font-medium shadow-sm' : 'text-slate-600'}`}>{t(`crm.lessons.${p}`)}</button>
          ))}
        </div>
        {branches.length > 1 && (
          <select value={branchId} onChange={e => onParams({ branch: e.target.value })} aria-label={t('crm.field.branchId')}
            className="h-9 bg-white/70 border border-slate-200 text-sm rounded-xl px-2.5 max-w-[180px]">
            <option value="">{t('crm.lessons.all_branches')}</option>
            {branches.map(b => <option key={b.id} value={b.id}>{dataName(b.name)}</option>)}
          </select>
        )}
        {data.canPlan && (
          <button type="button" onClick={() => setEditing({})} className={`${primaryBtn} ml-auto max-md:w-full`}><CalendarPlus size={16} /> {t('crm.lessons.new')}</button>
        )}
      </div>
      <Stale error={error} onRetry={reload} />
      {items.length === 0 && (
        <div className="glass-card rounded-2xl p-10 text-center">
          <CalendarClock size={28} className="mx-auto text-slate-400 mb-2" />
          <p className="text-sm font-medium text-slate-700">{t('crm.lessons.empty')}</p>
          <p className="text-xs text-slate-500 mt-1">{t(data.canPlan ? 'crm.lessons.empty_plan' : 'crm.lessons.empty_hint')}</p>
        </div>
      )}
      {days.map(day => (
        <section key={day} className="space-y-2">
          <h3 className="text-sm font-semibold text-slate-900 px-1 first-letter:uppercase">{day}</h3>
          {items.filter(l => dayOf(l.startsAt) === day).map(l => (
            <Lesson key={l.id} lesson={l} course={courses.find(c => c.id === l.courseId)?.name} branch={branchName(l.branchId)}
              canPlan={data.canPlan} canMark={data.canMark} onMark={mark} onOpenLead={onOpenLead} onEdit={() => setEditing(l)} onCancel={() => cancel(l)} />
          ))}
        </section>
      ))}
      {editing && <LessonDialog lesson={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload() }} />}
    </div>
  )
}

// browsers have no Uzbek names of days and months
const UZ_DAYS = ['yakshanba', 'dushanba', 'seshanba', 'chorshanba', 'payshanba', 'juma', 'shanba']
const UZ_MONTHS = ['yanvar', 'fevral', 'mart', 'aprel', 'may', 'iyun', 'iyul', 'avgust', 'sentabr', 'oktabr', 'noyabr', 'dekabr']
const dayOf = (iso) => {
  const d = new Date(iso)
  const near = [0, 1].find(n => new Date(Date.now() + n * 86400_000).toDateString() === d.toDateString())
  const text = t('crm.locale') === 'uz-UZ' ? `${UZ_DAYS[d.getDay()]}, ${d.getDate()}-${UZ_MONTHS[d.getMonth()]}` : d.toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' })
  return near === undefined ? text : `${t(near ? 'crm.time.tomorrow' : 'crm.time.today')}, ${text}`
}
const timeOf = (iso) => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })

function Lesson({ lesson: l, course, branch, canPlan, canMark, onMark, onOpenLead, onEdit, onCancel }) {
  const { teachers } = useData()
  const started = new Date(l.startsAt) <= new Date()
  const teacher = teachers.find(x => x.id === l.teacherId)?.name
  const came = l.bookings.filter(b => b.status === 'came').length
  const about = [branch, l.language && t(`crm.lang.${l.language}`), teacher].filter(Boolean).join(' · ')
  return (
    <article data-lesson={l.id} className={`glass-card rounded-2xl overflow-hidden ${l.cancelledAt ? 'opacity-60' : ''}`}>
      <header className="flex items-start gap-3 px-3 md:px-4 py-3">
        <span className="text-lg font-bold text-slate-900 tabular-nums leading-6">{timeOf(l.startsAt)}</span>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold text-slate-900 leading-6 truncate">{course || t('crm.lessons.any_course')}</p>
          {about && <p className="text-xs text-slate-500">{about}</p>}
          {l.note && <p className="text-xs text-slate-600 mt-0.5 [overflow-wrap:anywhere]">{l.note}</p>}
        </div>
        <span className={`shrink-0 inline-flex items-center gap-1 text-xs leading-6 ${l.taken >= l.seats && !started ? 'text-amber-700 font-medium' : 'text-slate-500'}`} title={t('crm.lessons.seats_taken')}>
          <Users size={13} /> {started ? t('crm.lessons.came_of', { n: came, total: l.bookings.length }) : `${l.taken}/${l.seats}`}
        </span>
        {canPlan && !started && !l.cancelledAt && (
          <Popover button={<MoreHorizontal size={18} />} buttonProps={{ 'aria-label': t('crm.more_actions'), className: 'shrink-0 p-1.5 -m-1 rounded-lg text-slate-500 hover:text-slate-900' }}>
            {close => (
              <>
                <button type="button" className={menuItem} onClick={() => { close(); onEdit() }}><Pencil size={15} /> {t('crm.lessons.edit')}</button>
                <button type="button" className={`${menuItem} !text-red-600`} onClick={() => { close(); onCancel() }}><CircleSlash size={15} /> {t('crm.lessons.cancel')}</button>
              </>
            )}
          </Popover>
        )}
      </header>
      {l.cancelledAt ? <p className="px-3 md:px-4 pb-3 text-sm text-red-600">{t('crm.lessons.cancelled')}</p>
        : l.bookings.length === 0 ? <p className="px-3 md:px-4 pb-3 text-sm text-slate-500">{t('crm.lessons.nobody')}</p> : (
          <ul className="border-t border-slate-100 divide-y divide-slate-100">
            {l.bookings.map(b => <Visitor key={b.id} b={b} startsAt={l.startsAt} started={started} canMark={canMark} onMark={onMark} onOpenLead={onOpenLead} />)}
          </ul>
        )}
    </article>
  )
}

function Visitor({ b, startsAt, started, canMark, onMark, onOpenLead }) {
  const { people } = useCrm()
  const name = b.contact?.name || b.title || t('crm.no_name')
  const owner = people[b.responsibleId]?.name
  return (
    <li data-booking={b.id} className="px-3 md:px-4 py-2.5 flex flex-col gap-2 md:flex-row md:items-center md:gap-4">
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium text-slate-900 truncate">
          {b.leadId ? <button type="button" onClick={() => onOpenLead(b.leadId)} className="max-w-full truncate hover:text-blue-700 hover:underline align-bottom">{name}</button> : name}
          {b.status === 'confirmed' && <span className="ml-2 text-xs font-medium text-emerald-700">{t('crm.lessons.st.confirmed')}</span>}
        </p>
        <p className="text-xs text-slate-500 truncate">
          {[formatPhone(b.contact?.phones?.[0]), owner].filter(Boolean).join(' · ')}
          {b.misses > (b.status === 'missed' ? 1 : 0) && <span className="text-amber-700"> · {t('crm.lessons.missed_before', { n: b.status === 'missed' ? b.misses - 1 : b.misses })}</span>}
        </p>
      </div>
      <div className="flex gap-1.5 md:shrink-0">
        {!started && <><CallButton contact={b.contact} /><WriteButton contact={b.contact} source={b.source} /></>}
        {canMark && <BookingButtons b={b} startsAt={startsAt} onMark={onMark} />}
      </div>
    </li>
  )
}

const btn = 'inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium px-3 py-2.5 md:py-2 max-md:flex-1 whitespace-nowrap'
/** What can be said about a booking now: before the lesson — will they come, after — did they. */
export function BookingButtons({ b, startsAt, onMark }) {
  const start = new Date(startsAt)
  const started = start <= new Date()
  const today = start.toDateString() === new Date().toDateString()
  const choice = (status, Icon, on, off) => (
    <button type="button" aria-pressed={b.status === status} onClick={() => b.status !== status && onMark(b, status)}
      className={`${btn} ${b.status === status ? on : off}`}><Icon size={15} /> {t(`crm.lessons.do.${status}`)}</button>
  )
  return (
    <>
      {!started && b.status === 'booked' && choice('confirmed', Check, '', 'bg-blue-50 text-blue-700 hover:bg-blue-100')}
      {(started || (today && b.status !== 'booked')) && choice('came', Check, 'bg-emerald-600 text-white', 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100')}
      {started && choice('missed', X, 'bg-red-600 text-white', 'bg-red-50 text-red-700 hover:bg-red-100')}
      <Popover button={<MoreHorizontal size={16} />} buttonProps={{ 'aria-label': t('crm.more_actions'), className: 'shrink-0 px-2 py-2 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-white/70' }}>
        {close => (
          <>
            {!started && today && b.status === 'booked' && <button type="button" className={menuItem} onClick={() => { close(); onMark(b, 'came') }}><Check size={15} /> {t('crm.lessons.do.came')}</button>}
            {b.status !== 'booked' && <button type="button" className={menuItem} onClick={() => { close(); onMark(b, 'booked') }}><Undo2 size={15} /> {t('crm.lessons.do.booked')}</button>}
            <button type="button" className={`${menuItem} !text-red-600`} onClick={() => { close(); if (window.confirm(t('crm.lessons.unbook_confirm'))) onMark(b, 'cancelled') }}><CircleSlash size={15} /> {t('crm.lessons.do.cancelled')}</button>
          </>
        )}
      </Popover>
    </>
  )
}

const pad = (n) => String(n).padStart(2, '0')

function LessonDialog({ lesson, onClose, onSaved }) {
  const { courses, branches } = useCrm()
  const { teachers } = useData()
  const { user } = useAuth()
  const isNew = !lesson.id
  const start = isNew ? null : new Date(lesson.startsAt)
  const [form, setForm] = useState({
    branchId: isNew ? (branches.find(b => branches.length === 1 || sameBranch(b.id, user?.branch, branches))?.id || '') : branches.find(b => sameBranch(b.id, lesson.branchId, branches))?.id || lesson.branchId,
    courseId: lesson.courseId || '', language: lesson.language || '', teacherId: lesson.teacherId || '',
    date: start ? localISO(start) : isoDaysFromNow(1), time: start ? `${pad(start.getHours())}:${pad(start.getMinutes())}` : '18:00', seats: String(lesson.seats || 15), note: lesson.note || '',
  })
  const set = (k) => (e) => setForm(f => ({ ...f, [k]: e.target.value }))
  const save = async () => {
    const body = {
      branchId: form.branchId, courseId: form.courseId || null, language: form.language || null, teacherId: form.teacherId || null,
      startsAt: new Date(`${form.date}T${form.time}`).toISOString(), seats: Number(form.seats), note: form.note.trim(),
    }
    await (isNew ? crm.createLesson(body) : crm.updateLesson(lesson.id, body))
    onSaved()
  }
  const select = (k, options, empty) => (
    <Field label={t(k === 'teacherId' ? 'crm.lessons.teacher' : `crm.field.${k}`)}>
      <select className={inputCls} value={form[k]} onChange={set(k)}>
        <option value="">{empty}</option>
        {options.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
      </select>
    </Field>
  )
  return (
    <Dialog title={t(isNew ? 'crm.lessons.new' : 'crm.lessons.edit')} submit={t('crm.pay.save')} ready={!!form.branchId && !!form.date && !!form.time && Number(form.seats) > 0} onClose={onClose} onSave={save}>
      {select('branchId', branches.map(b => [b.id, dataName(b.name)]), t('crm.not_chosen'))}
      {select('courseId', courses.map(c => [c.id, c.name]), t('crm.lessons.any_course'))}
      <div className="grid grid-cols-2 gap-3">
        <Field label={t('crm.lessons.date')}><input type="date" className={inputCls} min={isoDaysFromNow(0)} value={form.date} onChange={set('date')} /></Field>
        <Field label={t('crm.lessons.time')}><input type="time" className={inputCls} value={form.time} onChange={set('time')} /></Field>
        <Field label={t('crm.lessons.seats')}><input inputMode="numeric" className={inputCls} value={form.seats} onChange={e => setForm(f => ({ ...f, seats: e.target.value.replace(/\D/g, '').slice(0, 3) }))} /></Field>
        {select('language', LANGUAGES.map(k => [k, t(`crm.lang.${k}`)]), t('crm.lessons.any_language'))}
      </div>
      {select('teacherId', teachers.map(x => [x.id, x.name]), t('crm.lessons.no_teacher'))}
      <Field label={t('crm.lessons.note')}><input className={inputCls} maxLength={500} value={form.note} onChange={set('note')} /></Field>
      {!isNew && lesson.taken > 0 && <p className="text-xs text-slate-600 bg-slate-100 rounded-xl px-3 py-2">{t('crm.lessons.edit_hint', { n: lesson.taken })}</p>}
    </Dialog>
  )
}

/** Which lesson to book the deal on. `onSkip` — move the stage without a booking. */
export function BookLessonDialog({ lead, onClose, onBooked, onSkip }) {
  const { courses, branchName, branches } = useCrm()
  const { data, error, reload } = useLive(() => crm.freeLessons(), 'free', ['crm_open_lessons', 'crm_lesson_bookings'])
  const [all, setAll] = useState(false)
  const [chosen, setChosen] = useState(null)
  // what the client asked for first; the rest on request
  const fits = (l) => (!lead.courseId || !l.courseId || l.courseId === lead.courseId) && (!lead.branchId || sameBranch(l.branchId, lead.branchId, branches))
  const good = (data || []).filter(fits)
  const shown = all || !good.length ? data || [] : good
  return (
    <Dialog title={t('crm.lessons.book')} submit={t('crm.lessons.book_do')} ready={!!chosen} onClose={onClose} onSave={async () => { await crm.bookLesson(chosen, lead.id); onBooked() }}>
      {error && !data ? <Failed error={error} onRetry={reload} /> : !data ? <Spinner className="py-8" /> : data.length === 0 ? (
        <p className="text-sm text-slate-600">{t('crm.lessons.none_free')}</p>
      ) : (
        <>
          {!good.length && <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('crm.lessons.none_fit')}</p>}
          <div role="radiogroup" className="space-y-1.5 max-h-[46vh] overflow-y-auto -mx-1 px-1">
            {shown.map(l => (
              <button key={l.id} type="button" role="radio" aria-checked={chosen === l.id} onClick={() => setChosen(l.id)} data-free={l.id}
                className={`w-full text-left rounded-xl border px-3 py-2.5 ${chosen === l.id ? 'border-blue-500 bg-blue-50' : 'border-slate-200 bg-white/70 hover:bg-white'}`}>
                <span className="flex justify-between gap-2 text-sm font-medium text-slate-900">{formatDue(l.startsAt)}<span className="text-xs font-normal text-slate-500">{t('crm.lessons.left', { n: l.seats - l.taken })}</span></span>
                <span className="block text-xs text-slate-500 mt-0.5">{[courses.find(c => c.id === l.courseId)?.name, branchName(l.branchId), l.language && t(`crm.lang.${l.language}`)].filter(Boolean).join(' · ')}</span>
              </button>
            ))}
          </div>
          {!all && good.length > 0 && good.length < data.length && <button type="button" onClick={() => setAll(true)} className="text-xs font-medium text-blue-600 hover:text-blue-700">{t('crm.lessons.show_all')}</button>}
        </>
      )}
      {onSkip && <button type="button" onClick={onSkip} className="block text-xs text-slate-500 hover:text-slate-800 underline">{t('crm.lessons.skip')}</button>}
    </Dialog>
  )
}

/** The deal card: which lesson the client is on, and the way to book one. */
export function LessonBlock({ lead, canWrite, onChanged, onNoShow }) {
  const { courses, branchName } = useCrm()
  const [booking, setBooking] = useState(false)
  const active = (lead.bookings || []).find(b => ['booked', 'confirmed'].includes(b.status))
  const last = active || (lead.bookings || []).find(b => ['came', 'missed'].includes(b.status))
  const misses = (lead.bookings || []).filter(b => b.status === 'missed').length
  const mark = async (b, status) => {
    try {
      const saved = await crm.markBooking(b.id, status)
      if (status === 'missed' && saved.misses > 1) onNoShow(lead.id)
    } catch (err) { toast(err.message, 'error') }
    onChanged()
  }
  return (
    <div className="rounded-xl bg-white/70 border border-slate-200 p-3 space-y-2" data-testid="lesson-block">
      <p className="text-xs font-medium text-slate-500">{t('crm.lessons.one')}</p>
      {last ? (
        <>
          <p className="text-sm text-slate-800">{formatDue(last.startsAt)}
            <span className="text-slate-500"> · {[courses.find(c => c.id === last.courseId)?.name, branchName(last.branchId), t(`crm.lessons.st.${last.status}`)].filter(Boolean).join(' · ')}</span></p>
          {canWrite && active && <div className="flex flex-wrap gap-1.5"><BookingButtons b={last} startsAt={last.startsAt} onMark={mark} /></div>}
        </>
      ) : <p className="text-sm text-slate-500">{t('crm.lessons.not_booked')}</p>}
      {misses > 1 && <p className="text-xs text-red-600">{t('crm.lessons.misses', { n: misses })}</p>}
      {canWrite && last?.status !== 'came' && (
        <button type="button" onClick={() => setBooking(true)} className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:text-blue-700 py-1"><CalendarPlus size={15} /> {t(active ? 'crm.lessons.rebook' : 'crm.lessons.book')}</button>
      )}
      {booking && <BookLessonDialog lead={lead} onClose={() => setBooking(false)} onBooked={() => { setBooking(false); toast(t('crm.lessons.booked'), 'success', 2000); onChanged() }} />}
    </div>
  )
}
