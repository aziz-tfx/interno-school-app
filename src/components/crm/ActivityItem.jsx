// One line of a CRM timeline (deal card, contact card): note, call, message,
// stage move, finished task, sale, payment or system event.

import { useState, useEffect } from 'react'
import { Link } from 'react-router-dom'
import {
  PhoneIncoming, PhoneOutgoing, PhoneMissed, MessageCircle, StickyNote, ArrowRight, CheckSquare, DollarSign, Info, Play, Loader, CreditCard,
} from 'lucide-react'
import { crm, formatDateTime, formatSum, dataName, systemText } from '../../backend/crm'
import { tr as t } from '../../i18n'

const LOOK = {
  note: [StickyNote, 'bg-amber-100 text-amber-600'],
  call: [PhoneOutgoing, 'bg-sky-100 text-sky-600'],
  message: [MessageCircle, 'bg-violet-100 text-violet-600'],
  stage_change: [ArrowRight, 'bg-indigo-100 text-indigo-600'],
  task: [CheckSquare, 'bg-emerald-100 text-emerald-600'],
  sale: [DollarSign, 'bg-emerald-100 text-emerald-600'],
  payment: [CreditCard, 'bg-emerald-100 text-emerald-600'],
}

function describe(a, allStages) {
  if (a.type === 'call') {
    const outcome = a.meta?.outcome && a.meta.outcome !== 'reached' ? ` · ${t(`phone.outcome.${a.meta.outcome}`)}` : ''
    if (a.meta?.answered === false) return `${t(a.direction === 'in' ? 'crm.act.missed' : 'crm.act.not_reached')}${a.meta.voicemail ? ` · ${t('phone.voicemail')}` : ''}${a.meta.outcome === 'no_answer' ? '' : outcome}`
    const min = a.meta?.duration ? ` · ${a.meta.duration < 60 ? t('crm.time.sec', { n: a.meta.duration }) : t('crm.time.min', { n: Math.round(a.meta.duration / 60) })}` : ''
    return `${t(a.direction === 'in' ? 'crm.act.call_in' : 'crm.act.call_out')}${min}${outcome}${a.body ? ` — ${a.body}` : ''}`
  }
  if (a.type === 'stage_change') {
    const from = allStages[a.meta?.from]?.name
    const to = dataName(allStages[a.meta?.to]?.name) || '—'
    return from ? `${dataName(from)} → ${to}` : t('crm.act.created', { stage: to })
  }
  if (a.type === 'task') return `${t('crm.act.task_done', { text: a.body })}${a.meta?.result ? ` — ${a.meta.result}` : ''}`
  if (a.type === 'payment') return t('crm.act.payment', { sum: formatSum(a.meta.amount) })
  if (a.type === 'message') return a.unsent ? t('crm.chat.unsent') : a.body || (a.attachments || []).map(f => t(`crm.chat.file.${f.type}`)).join(', ') || t('crm.chat.a_message')
  if (a.type === 'note') return a.body
  return systemText(a.body)
}

export default function ActivityItem({ a, allStages, people, showLead = false, onOpenLead }) {
  const author = people[a.authorId]?.name
  const missed = a.type === 'call' && a.meta?.answered === false
  const [Icon, color] = missed ? [PhoneMissed, 'bg-red-100 text-red-600']
    : a.type === 'call' && a.direction === 'in' ? [PhoneIncoming, LOOK.call[1]]
      : LOOK[a.type] || [Info, 'bg-slate-100 text-slate-500']
  return (
    <div className="flex gap-3">
      <div className={`w-8 h-8 rounded-lg flex items-center justify-center flex-shrink-0 ${color}`}><Icon size={15} /></div>
      <div className="flex-1 min-w-0">
        <p className="text-sm text-slate-700 whitespace-pre-wrap [overflow-wrap:anywhere]">{describe(a, allStages)}</p>
        {a.type === 'call' && (a.meta?.hasRecord ?? (a.meta?.link || a.meta?.uuid)) && (!missed || a.meta.voicemail) && <CallRecord load={() => crm.callRecord(a.id)} />}
        <p className="text-[11px] text-slate-500 mt-0.5">
          {formatDateTime(a.createdAt)}{author ? ` · ${author}` : ''}
          {a.conversationId && <> · <Link to={`/crm/chats?chat=${a.conversationId}`} className="text-blue-600 hover:underline">{t('crm.chat.open')}</Link></>}
          {showLead && a.leadTitle && (
            <> · <button type="button" onClick={() => onOpenLead?.(a.leadId)} className="text-blue-600 hover:underline">{a.leadTitle}</button></>
          )}
        </p>
      </div>
    </div>
  )
}

// The recording is asked from the telephony only when someone wants to listen.
export function CallRecord({ load }) {
  const [state, setState] = useState(null) // null | 'loading' | { url } | { error }
  const url = state?.url
  useEffect(() => () => { if (url?.startsWith('blob:')) URL.revokeObjectURL(url) }, [url])
  if (state?.url) return <audio controls autoPlay src={state.url} className="mt-1 h-8 w-full max-w-xs" />
  if (state?.error) return <p className="text-[11px] text-slate-500 mt-1">{state.error}</p>
  return (
    <button type="button" disabled={state === 'loading'}
      onClick={async () => {
        setState('loading')
        try { setState(await load()) } catch (err) { setState({ error: err.message }) }
      }}
      className="mt-1 text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1 disabled:opacity-50">
      {state === 'loading' ? <Loader size={12} className="animate-spin" /> : <Play size={12} />} {t('crm.act.record')}
    </button>
  )
}
