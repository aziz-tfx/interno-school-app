// Dialogs of the payment schedule. `onSave(body)` returns a promise; when the
// server refuses, the dialog stays open and shows why.

import { useState } from 'react'
import Modal from '../Modal'
import PaymentSchedule from '../PaymentSchedule'
import { formatSum, formatDay } from '../../backend/crm'
import { todayISO, isoDaysFromNow } from '../../utils/dates'
import { PROMISE_DAYS, SELF_POSTPONES, SELF_POSTPONE_DAYS, addDays, partsProblem, scheduleParts } from '../../utils/paymentPlan'
import { tr as t } from '../../i18n'
import { inputCls, primaryBtn } from './common'

const digits = (s) => Number(String(s).replace(/\D/g, '')) || 0

export function Dialog({ title, submit, ready, danger, onClose, onSave, children }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const save = async (e) => {
    e.preventDefault()
    e.stopPropagation() // portal: a form around the opener must not get it
    if (busy || !ready) return
    setBusy(true)
    setError('')
    try {
      await onSave()
    } catch (err) {
      setError(err.message)
      setBusy(false)
    }
  }
  return (
    <Modal isOpen closeOnEscape onClose={onClose} title={title} size="sm">
      <form onSubmit={save} className="space-y-3">
        {children}
        {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl text-sm text-slate-600 hover:bg-slate-100">{t('crm.cancel')}</button>
          <button type="submit" disabled={busy || !ready} className={`${primaryBtn} ${danger ? '!bg-red-600 hover:!bg-red-700' : ''}`}>{submit}</button>
        </div>
      </form>
    </Modal>
  )
}
export const Field = ({ label, children }) => <label className="block text-xs text-slate-500">{label}<span className="block mt-1">{children}</span></label>
const DateInput = (props) => <input type="date" className={inputCls} {...props} onChange={e => props.onChange(e.target.value)} />
export const SumInput = ({ value, onChange, ...props }) => (
  <input inputMode="numeric" className={inputCls} value={value ? value.toLocaleString('ru-RU') : ''} onChange={e => onChange(digits(e.target.value))} {...props} />
)
const Reason = ({ value, onChange, label = t('crm.pay.reason') }) => (
  <Field label={label}><textarea rows={2} maxLength={500} className={inputCls} value={value} onChange={e => onChange(e.target.value)} /></Field>
)
const note = 'text-xs text-slate-600 bg-slate-100 rounded-xl px-3 py-2'

export function PromiseDialog({ card, onClose, onSave }) {
  const [date, setDate] = useState(isoDaysFromNow(1))
  const [amount, setAmount] = useState(card.next.amount)
  const [text, setText] = useState('')
  return (
    <Dialog title={t('crm.pay.promise')} submit={t('crm.pay.save')} ready={!!date && amount > 0} onClose={onClose} onSave={() => onSave({ date, amount, note: text.trim() })}>
      <Field label={t('crm.pay.promise_date')}><DateInput value={date} min={todayISO()} max={isoDaysFromNow(PROMISE_DAYS)} onChange={setDate} autoFocus /></Field>
      <Field label={t('crm.pay.promise_sum')}><SumInput value={amount} onChange={setAmount} /></Field>
      <Reason label={t('crm.pay.comment')} value={text} onChange={setText} />
      <p className={note}>{t('crm.pay.promise_hint')}</p>
    </Dialog>
  )
}

export function PostponeDialog({ card, isHead, onClose, onSave }) {
  const open = card.parts.filter(p => p.rest > 0)
  const [partId, setPartId] = useState(card.next.id)
  const [date, setDate] = useState('')
  const [reason, setReason] = useState('')
  const part = open.find(p => p.id === partId)
  // the limits of the nearest part are known here; the server checks every part
  const own = partId === card.next.id
  const limit = own && addDays(card.next.agreed, SELF_POSTPONE_DAYS)
  const asks = !isHead && own && (!card.next.selfMovesLeft || (date && date > limit))
  return (
    <Dialog title={t('crm.pay.postpone')} submit={t(asks ? 'crm.pay.ask' : 'crm.pay.move')} ready={!!date && !!reason.trim()} onClose={onClose} onSave={() => onSave({ partId, date, reason: reason.trim() })}>
      {open.length > 1 ? (
        <Field label={t('crm.pay.which_part')}>
          <select className={inputCls} value={partId} onChange={e => setPartId(e.target.value)}>
            {open.map(p => <option key={p.id} value={p.id}>{formatDay(p.date)} — {formatSum(p.rest)}</option>)}
          </select>
        </Field>
      ) : <p className="text-sm text-slate-700">{formatDay(part.date)} — {formatSum(part.rest)}</p>}
      <Field label={t('crm.pay.new_date')}><DateInput value={date} min={part.date > todayISO() ? addDays(part.date, 1) : todayISO()} onChange={setDate} autoFocus /></Field>
      <Reason value={reason} onChange={setReason} />
      {!isHead && <p className={note}>{asks ? t('crm.pay.postpone_ask') : t('crm.pay.postpone_hint', { n: own ? card.next.selfMovesLeft : SELF_POSTPONES, days: SELF_POSTPONE_DAYS })}</p>}
    </Dialog>
  )
}

export function FreezeDialog({ isHead, onClose, onSave }) {
  const [days, setDays] = useState(14)
  const [reason, setReason] = useState('')
  return (
    <Dialog title={t('crm.pay.freeze')} submit={t(isHead ? 'crm.pay.freeze_do' : 'crm.pay.ask')} ready={days > 0 && days <= 180 && !!reason.trim()} onClose={onClose} onSave={() => onSave({ days, reason: reason.trim() })}>
      <Field label={t('crm.pay.freeze_days')}>
        <span className="flex gap-1.5">
          {[7, 14, 30].map(n => <button key={n} type="button" aria-pressed={days === n} onClick={() => setDays(n)} className={`px-3 py-2 rounded-xl text-sm border ${days === n ? 'bg-blue-600 text-white border-transparent' : 'bg-white/70 border-slate-200 text-slate-700'}`}>{n}</button>)}
          <input inputMode="numeric" aria-label={t('crm.pay.freeze_days')} className={inputCls} value={days || ''} onChange={e => setDays(digits(e.target.value))} />
        </span>
      </Field>
      <Reason value={reason} onChange={setReason} />
      <p className={note}>{t('crm.pay.freeze_hint', { date: formatDay(isoDaysFromNow(Math.min(days, 180))) })}</p>
    </Dialog>
  )
}

export function TerminateDialog({ card, isHead, onClose, onSave }) {
  const [reason, setReason] = useState('')
  const [lastLesson, setLastLesson] = useState(card.attendance?.last || '')
  const [comment, setComment] = useState('')
  const [refund, setRefund] = useState(0)
  return (
    <Dialog danger title={t('crm.pay.terminate')} submit={t(isHead ? 'crm.pay.terminate_do' : 'crm.pay.ask')} ready={!!reason.trim() && refund <= card.paid} onClose={onClose}
      onSave={() => onSave({ reason: reason.trim(), comment: comment.trim(), ...(lastLesson && { lastLesson }), ...(isHead && { refund }) })}>
      <Reason value={reason} onChange={setReason} />
      <Field label={t('crm.pay.last_lesson')}><DateInput value={lastLesson} max={todayISO()} onChange={setLastLesson} /></Field>
      <Reason label={t('crm.pay.comment')} value={comment} onChange={setComment} />
      {isHead && <Field label={t('crm.pay.refund_sum', { sum: formatSum(card.paid) })}><SumInput value={refund} onChange={setRefund} /></Field>}
      {refund > card.paid && <p className="text-xs text-red-600">{t('crm.pay.refund_big')}</p>}
      <p className={note}>{t(isHead ? 'crm.pay.terminate_hint' : 'crm.pay.terminate_ask', { sum: formatSum(card.rest) })}</p>
    </Dialog>
  )
}

/** A first schedule for an old debt, or (heads) another one instead of the agreed. */
export function PlanDialog({ rest, parts = [], total, replace = false, onClose, onSave, name }) {
  const open = parts.filter(p => p.rest > 0)
  const [value, setValue] = useState(open.length ? { mode: 'custom', parts: open.map(p => ({ date: p.date, amount: p.rest })) } : { mode: 'one', parts: [] })
  const [reason, setReason] = useState('')
  const basis = { rest, monthly: Math.round((total || rest) / 3), from: todayISO() }
  const list = scheduleParts(value, basis)
  return (
    <Dialog title={t(replace ? 'crm.pay.change_plan' : 'crm.pay.make_plan')} submit={t('crm.pay.save')} ready={!partsProblem(list, rest) && (!replace || !!reason.trim())} onClose={onClose}
      onSave={() => onSave({ parts: list.map(p => ({ date: p.date, amount: Number(p.amount) })), ...(replace && { reason: reason.trim() }) })}>
      <p className="text-sm text-slate-700">{name ? `${name}: ` : ''}{t('crm.pay.rest', { sum: formatSum(rest) })}</p>
      <PaymentSchedule value={value} onChange={setValue} basis={basis} />
      {replace && <Reason value={reason} onChange={setReason} />}
    </Dialog>
  )
}

/** The head's answer to a request. */
export function DecisionDialog({ request: r, approve, text, onClose, onSave }) {
  const [comment, setComment] = useState('')
  const [refund, setRefund] = useState(0)
  const [date, setDate] = useState(r.payload.date || '')
  const [days, setDays] = useState(r.payload.days || 0)
  const ready = !approve ? !!comment.trim() : r.type === 'postpone' ? !!date : r.type === 'freeze' ? days > 0 && days <= 180 : refund <= r.paid
  const body = { approve, ...(comment.trim() && { comment: comment.trim() }), ...(approve && (r.type === 'postpone' ? { date } : r.type === 'freeze' ? { days } : { refund })) }
  return (
    <Dialog title={t(approve ? 'crm.pay.approve' : 'crm.pay.reject')} submit={t(approve ? 'crm.pay.approve_do' : 'crm.pay.reject_do')} danger={!approve || r.type === 'terminate'} ready={ready} onClose={onClose} onSave={() => onSave(body)}>
      <p className="text-sm text-slate-700"><b>{r.name}</b> · {text}</p>
      {approve && r.type === 'postpone' && <Field label={t('crm.pay.new_date')}><DateInput value={date} min={todayISO()} onChange={setDate} /></Field>}
      {approve && r.type === 'freeze' && <Field label={t('crm.pay.freeze_days')}><input inputMode="numeric" className={inputCls} value={days || ''} onChange={e => setDays(digits(e.target.value))} /></Field>}
      {approve && r.type === 'terminate' && (
        <>
          <Field label={t('crm.pay.refund_sum', { sum: formatSum(r.paid) })}><SumInput value={refund} onChange={setRefund} /></Field>
          <p className={note}>{t('crm.pay.terminate_hint', { sum: formatSum(r.rest) })}</p>
        </>
      )}
      <Reason label={t(approve ? 'crm.pay.comment' : 'crm.pay.reject_why')} value={comment} onChange={setComment} />
    </Dialog>
  )
}

const CASH_METHODS = ['Наличные', 'Перечисление', 'Терминал', 'Payme', 'Click', 'Uzum']
export function RefundDialog({ row, onClose, onSave }) {
  const [method, setMethod] = useState(CASH_METHODS[0])
  const [date, setDate] = useState(todayISO())
  return (
    <Dialog title={t('crm.pay.refund_do')} submit={t('crm.pay.refund_go', { sum: formatSum(row.refund) })} ready={!!date} onClose={onClose} onSave={() => onSave({ method, date })}>
      <p className="text-sm text-slate-700"><b>{row.name}</b> · {row.course}</p>
      <Field label={t('crm.pay.refund_method')}><select className={inputCls} value={method} onChange={e => setMethod(e.target.value)}>{CASH_METHODS.map(m => <option key={m}>{m}</option>)}</select></Field>
      <Field label={t('crm.pay.refund_date')}><DateInput value={date} max={todayISO()} onChange={setDate} /></Field>
      <p className={note}>{t('crm.pay.refund_hint')}</p>
    </Dialog>
  )
}
