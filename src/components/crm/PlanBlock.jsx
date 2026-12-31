// The schedule of payments in a deal of «Контроль постоплат»: what is paid,
// what is next, how the studies go — and the only things a person does here:
// a promise, another date, and asking for a freeze or a termination. The
// stage, the tasks and the status follow by themselves (server/src/crm/plans.js).

import { useState } from 'react'
import { Link2, HandCoins, CalendarClock, CreditCard, Snowflake, FileX2, MoreHorizontal, ListOrdered, Undo2, Check } from 'lucide-react'
import { crm, formatSum, formatDay, daysText, payState } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive } from './useLive'
import { useCrm, Spinner, Failed, Popover, menuItem, quietBtn } from './common'
import { PromiseDialog, PostponeDialog, FreezeDialog, TerminateDialog, PlanDialog } from './PlanDialogs'

const OPEN_MODULES_SHARE = 0.5 // the lessons open in full once half is paid (utils/lessonAccess.js)

export default function PlanBlock({ studentId, onPay, onChanged }) {
  const { can, isHead } = useCrm()
  const [dialog, setDialog] = useState(null)
  const { data: card, error, reload, setData } = useLive(() => crm.payCard(studentId), `plan:${studentId}`, ['payment_plans', 'payment_plan_requests', 'payments', 'crm_leads'], { delay: 500 })
  if (!card) return error ? <Failed error={error} onRetry={reload} /> : <Spinner className="py-8" />

  const money = card.total !== null
  const act = can.write && money
  const share = money ? (card.total > 0 ? Math.min(100, Math.round(card.paid / card.total * 100)) : 0) : card.share
  const toOpen = money ? Math.max(0, Math.round(card.total * OPEN_MODULES_SHARE) - card.paid) : 0
  const frozen = card.student.status === 'frozen'
  const state = payState({ ...card, frozenUntil: card.plan?.frozenUntil }, frozen)
  const pending = card.requests.filter(r => r.status === 'pending')
  const risk = card.state === 'overdue' && !frozen && card.attendance?.missedInRow >= 3
  const promise = card.plan?.promise
  const cancelled = card.plan?.cancelled

  /** Runs from a dialog; rejects so the dialog can show why. */
  const run = async (fn, message) => {
    const next = await fn()
    setData(() => next)
    setDialog(null)
    toast(next.requested ? t('crm.pay.asked') : message, 'success')
    onChanged()
  }
  const copyLink = () => navigator.clipboard?.writeText(card.paymeLink)
    .then(() => toast(t('crm.pay.link_copied', { sum: formatSum(card.next.amount) }), 'success'))
    .catch(() => window.prompt(t('crm.pay.link'), card.paymeLink))

  return (
    <div className="rounded-2xl border border-slate-200 bg-white/70 p-3.5 space-y-3" data-testid="plan-block">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className={`text-xs font-semibold rounded-full px-2.5 py-1 ${state.cls}`} data-testid="plan-state">{state.text}</span>
        {card.plan?.promiseBroken && <span className="text-xs font-medium rounded-full px-2.5 py-1 bg-red-50 text-red-700">{t('crm.pay.broken')}</span>}
        {risk && <span className="text-xs font-medium rounded-full px-2.5 py-1 bg-red-600 text-white">{t('crm.pay.risk')}</span>}
      </div>
      <p className="text-xs text-slate-500">{[card.student.course, card.student.tariff, card.student.group].filter(Boolean).join(' · ')}</p>

      <div className="space-y-1.5">
        <div className="flex items-baseline justify-between gap-2 text-sm text-slate-800">
          <span>{money ? t('crm.pay.paid_of', { paid: formatSum(card.paid), total: formatSum(card.total) }) : t('crm.pay.paid_share')}</span>
          {share !== null && <span className="font-semibold">{share} %</span>}
        </div>
        <div className="h-2 rounded-full bg-slate-200 overflow-hidden" aria-hidden="true"><div className="h-full rounded-full bg-emerald-500" style={{ width: `${share || 0}%` }} /></div>
        {toOpen > 0 && !cancelled && card.rest > 0 && <p className="text-xs text-slate-500">{t('crm.pay.to_open', { sum: formatSum(toOpen) })}</p>}
      </div>

      {cancelled && (
        <p className="text-sm text-slate-700 bg-slate-100 rounded-xl px-3 py-2">
          {t('crm.pay.cancelled_on', { date: formatDay(cancelled.on), reason: cancelled.reason })}{' '}
          {cancelled.refund > 0 ? t(cancelled.refundPaymentId ? 'crm.pay.refund_done' : 'crm.pay.refund_due', { sum: formatSum(cancelled.refund) }) : t('crm.pay.no_refund')}
        </p>
      )}
      {!cancelled && card.parts.length > 0 && <Parts card={card} money={money} />}
      {!card.plan && card.rest > 0 && <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('crm.pay.no_schedule_text', { sum: formatSum(card.rest) })}</p>}
      {promise && (
        <p className="text-sm text-slate-700 bg-blue-50 rounded-xl px-3 py-2">
          {promise.amount ? t('crm.pay.promised', { sum: formatSum(promise.amount), date: formatDay(promise.date) }) : t('crm.pay.promised_date', { date: formatDay(promise.date) })}
          {promise.note && <span className="text-slate-500"> · {promise.note}</span>}
        </p>
      )}
      {pending.map(r => (
        <p key={r.id} className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('crm.pay.waiting', { what: requestText(r) })}</p>
      ))}

      {act && card.rest > 0 && !cancelled && (
        <div className="grid grid-cols-2 gap-1.5">
          {onPay && (
            <button type="button" onClick={onPay} className="col-span-2 inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700">
              <CreditCard size={15} /> {t('crm.pay.take')}
            </button>
          )}
          {!card.plan ? (
            <button type="button" onClick={() => setDialog('plan')} className={`${quietBtn} col-span-2`}><ListOrdered size={15} /> {t('crm.pay.make_plan')}</button>
          ) : (
            <>
              <button type="button" onClick={() => setDialog('promise')} className={quietBtn}><HandCoins size={15} /> {t('crm.pay.promise')}</button>
              <button type="button" onClick={() => setDialog('postpone')} className={quietBtn}><CalendarClock size={15} /> {t('crm.pay.postpone')}</button>
              {card.paymeLink && <button type="button" onClick={copyLink} className={quietBtn}><Link2 size={15} /> {t('crm.pay.link')}</button>}
              <Popover button={<><MoreHorizontal size={15} /> {t('crm.more')}</>} buttonProps={{ className: `${quietBtn} ${card.paymeLink ? '' : 'col-span-2'}` }} width={260}>
                {close => {
                  const item = (id, Icon, text) => <button type="button" className={menuItem} onClick={() => { close(); setDialog(id) }}><Icon size={15} className="shrink-0" /> {text}</button>
                  return (
                    <>
                      {isHead && item('plan', ListOrdered, t('crm.pay.change_plan'))}
                      {frozen
                        ? isHead && <button type="button" className={menuItem} onClick={() => { close(); run(() => crm.payAction(studentId, 'unfreeze'), t('crm.pay.unfrozen')).catch(err => toast(err.message, 'error')) }}><Undo2 size={15} /> {t('crm.pay.unfreeze')}</button>
                        : item('freeze', Snowflake, t(isHead ? 'crm.pay.freeze' : 'crm.pay.ask_freeze'))}
                      {item('terminate', FileX2, t(isHead ? 'crm.pay.terminate' : 'crm.pay.ask_terminate'))}
                    </>
                  )
                }}
              </Popover>
            </>
          )}
        </div>
      )}

      <p className="text-xs text-slate-600">
        {card.attendance
          ? t('crm.pay.attendance', { visited: card.attendance.visited, total: card.attendance.total }) + (card.attendance.last ? t('crm.pay.attendance_last', { date: formatDay(card.attendance.last, true) }) : '')
          : t('crm.pay.no_attendance')}
        {' '}{t(card.contractSigned ? 'crm.pay.signed' : 'crm.pay.not_signed')}{' '}{t(card.student.lmsAccess ? 'crm.pay.lms_on' : 'crm.pay.lms_off')}
      </p>

      {dialog === 'promise' && <PromiseDialog card={card} onClose={() => setDialog(null)} onSave={(b) => run(() => crm.payAction(studentId, 'promise', b), t('crm.pay.promise_saved'))} />}
      {dialog === 'postpone' && <PostponeDialog card={card} isHead={isHead} onClose={() => setDialog(null)} onSave={(b) => run(() => crm.payAction(studentId, 'postpone', b), t('crm.pay.postponed'))} />}
      {dialog === 'freeze' && <FreezeDialog isHead={isHead} onClose={() => setDialog(null)} onSave={(b) => run(() => crm.payAction(studentId, 'freeze', b), t('crm.pay.frozen_done'))} />}
      {dialog === 'terminate' && <TerminateDialog card={card} isHead={isHead} onClose={() => setDialog(null)} onSave={(b) => run(() => crm.payAction(studentId, 'terminate', b), t('crm.pay.terminated'))} />}
      {dialog === 'plan' && <PlanDialog rest={card.rest} parts={card.parts} paid={card.paid} total={card.total} replace={!!card.plan} onClose={() => setDialog(null)} onSave={(b) => run(() => crm.savePlan(studentId, b), t('crm.pay.plan_saved'))} />}
    </div>
  )
}

/** ✓ paid, ! overdue, · ahead */
function Parts({ card, money }) {
  const today = card.next ? card.days : null
  return (
    <ol className="space-y-1" data-testid="plan-parts">
      {money && card.plan?.prepaid > 0 && (
        <li className="flex items-baseline gap-2 text-sm">
          <span className="w-4 shrink-0 text-center text-emerald-600" aria-hidden="true"><Check size={14} className="inline" /></span>
          <span className="flex-1 text-slate-600">{t('crm.pay.prepaid')}</span>
          <span className="font-medium text-slate-800 whitespace-nowrap">{formatSum(card.plan.prepaid)}</span>
        </li>
      )}
      {card.parts.map(p => {
        const done = money ? p.rest === 0 : p.done
        const late = !done && today !== null && p.date <= card.next.date && today < 0
        return (
          <li key={p.id} className="flex flex-wrap items-baseline gap-x-2 text-sm">
            <span className={`w-4 shrink-0 text-center font-bold ${done ? 'text-emerald-600' : late ? 'text-red-600' : 'text-slate-400'}`} aria-hidden="true">{done ? <Check size={14} className="inline" /> : late ? '!' : '·'}</span>
            <span className={`w-12 shrink-0 ${late ? 'text-red-600 font-medium' : 'text-slate-600'}`}>{formatDay(done ? p.paidAt || p.date : p.date, true)}</span>
            <span className={`flex-1 min-w-0 text-xs ${late ? 'text-red-600' : 'text-slate-500'}`}>
              {done ? p.methods.join(', ') || t('crm.pay.part_paid')
                : [late && t('crm.pay.part_late', { days: daysText(card.overdueDays) }), money && p.paid > 0 && t('crm.pay.part_left', { sum: formatSum(p.rest) })].filter(Boolean).join(' · ')}
            </span>
            {money && <span className="font-medium text-slate-800 whitespace-nowrap">{formatSum(p.amount)}</span>}
          </li>
        )
      })}
    </ol>
  )
}

/** What was asked, in words. */
export const requestText = (r) => (r.type === 'postpone' ? t('crm.pay.req_postpone', { from: formatDay(r.payload.from), to: formatDay(r.payload.date) })
  : r.type === 'freeze' ? t('crm.pay.req_freeze', { days: daysText(r.payload.days) })
    : t('crm.pay.req_terminate'))
