// «Возврат лидов» in the deal card (docs/ТЗ_CRM.md, section 7): why the client
// left, what to come back with, and the two outcomes.

import { useState } from 'react'
import { Undo2, CalendarClock, ArrowRight } from 'lucide-react'
import { formatDay, formatSum, formatDateTime } from '../../backend/crm'
import { isoDaysFromNow } from '../../utils/dates'
import { tr as t } from '../../i18n'
import { useCrm, inputCls, primaryBtn, quietBtn } from './common'
import { Dialog, Field } from './PlanDialogs'

// Reasons of the standard list that have advice of their own
const TIPS = new Set(['price', 'money', 'schedule', 'silent', 'no_show', 'thinking', 'other_school', 'no_interest', 'no_branch'])

export default function ReturnBlock({ lead, stage, isReturn, canWrite, onMove, onOpenLead }) {
  const { courses, pipelines, reasonName, settings } = useCrm()
  const r = lead.returned
  const stages = pipelines.find(p => p.id === lead.pipelineId)?.stages || []
  const open = stage?.kind === 'open'
  const max = settings?.automation?.return_leads?.params.maxAttempts
  if (!r && !lead.continuedBy) return null
  const about = r && [courses.find(c => c.id === r.courseId)?.name, r.amount > 0 && formatSum(r.amount)].filter(Boolean).join(' · ')
  return (
    <div className="rounded-xl bg-white/70 border border-slate-200 p-3 space-y-2.5" data-testid="return-block">
      {r && (
        <>
          <div>
            <p className="text-xs font-medium text-slate-500 flex items-center gap-1.5"><Undo2 size={13} /> {t(isReturn ? 'crm.ret.title' : 'crm.ret.title_back')}</p>
            <p className="text-sm text-slate-800 mt-1">{t('crm.ret.reason', { reason: reasonName(r.reason) || t('crm.ret.no_reason'), date: formatDay(r.closedAt) })}</p>
            {about && <p className="text-xs text-slate-500 mt-0.5">{t('crm.ret.wanted', { what: about })}</p>}
            <p className="text-xs text-slate-500 mt-0.5">
              {[isReturn && open && max && t('crm.ret.attempts', { n: r.attempts || 0, max }), r.times > 0 && t('crm.ret.times', { n: r.times }), lead.returnOn && open && isReturn && t('crm.ret.on', { date: formatDay(lead.returnOn) })].filter(Boolean).join(' · ')}
            </p>
          </div>
          {isReturn && open && TIPS.has(r.reasonCode) && (
            <p className="text-sm text-blue-700 bg-blue-50 rounded-lg px-2.5 py-2"><span className="font-medium">{t('crm.ret.tip')}</span> {t(`crm.ret.tip.${r.reasonCode}`)}</p>
          )}
          {r.notes?.length > 0 && (
            <ul className="space-y-1">{r.notes.map((n, i) => <li key={i} className="text-xs text-slate-600 line-clamp-3 [overflow-wrap:anywhere]"><span className="text-slate-400">{formatDateTime(n.at)}</span> {n.body}</li>)}</ul>
          )}
          <button type="button" onClick={() => onOpenLead(r.leadId)} className="text-xs font-medium text-blue-600 hover:text-blue-700">{t('crm.ret.open_old')}</button>
        </>
      )}
      {isReturn && open && canWrite && (
        <div className="flex gap-2">
          <button type="button" onClick={() => onMove(stages.find(s => s.code === 'won'))} className={`${primaryBtn} flex-1`}><ArrowRight size={15} /> {t('crm.ret.back')}</button>
          {stage.code !== 'postponed' && <button type="button" onClick={() => onMove(stages.find(s => s.code === 'postponed'))} className={quietBtn}><CalendarClock size={15} /> {t('crm.ret.postpone')}</button>}
        </div>
      )}
      {lead.continuedBy && <button type="button" onClick={() => onOpenLead(lead.continuedBy)} className="text-sm font-medium text-blue-600 hover:text-blue-700">{t(isReturn ? 'crm.ret.open_new' : 'crm.ret.open_return')}</button>}
    </div>
  )
}

/** The day the client asked to come back on. */
export function PostponeReturnDialog({ name, onClose, onSave }) {
  const [date, setDate] = useState(isoDaysFromNow(7))
  return (
    <Dialog title={t('crm.ret.postpone')} submit={t('crm.pay.save')} ready={!!date} onClose={onClose} onSave={() => onSave({ returnOn: date })}>
      <p className="text-sm text-slate-600">{t('crm.ret.postpone_text', { name })}</p>
      <Field label={t('crm.ret.date')}><input type="date" autoFocus className={inputCls} min={isoDaysFromNow(1)} value={date} onChange={e => setDate(e.target.value)} /></Field>
      <div className="flex flex-wrap gap-1.5">
        {[[7, 'week'], [14, '2weeks'], [30, 'month'], [90, '3months']].map(([n, k]) => (
          <button key={k} type="button" onClick={() => setDate(isoDaysFromNow(n))} className={`px-2.5 py-1.5 rounded-lg text-xs border ${date === isoDaysFromNow(n) ? 'bg-blue-600 text-white border-transparent' : 'bg-white/70 border-slate-200 text-slate-600'}`}>{t(`crm.ret.in.${k}`)}</button>
        ))}
      </div>
    </Dialog>
  )
}
