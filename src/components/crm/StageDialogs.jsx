// Questions asked on a stage move: which stage (phones), what the stage needs
// filled in, why the deal was lost, and whether to take the payment when won.

import { useState, useEffect } from 'react'
import { XCircle, Trophy, CreditCard, ArrowRight, Check } from 'lucide-react'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { crm, dataName, ruleOf } from '../../backend/crm'
import { useLanguage } from '../../contexts/LanguageContext'
import { FORMATS } from '../../utils/stageFields'
import { tr as t } from '../../i18n'
import { isoDaysFromNow } from '../../utils/dates'
import { useCrm, Spinner, inputCls, primaryBtn } from './common'

const nameOf = (lead) => lead.contact?.name || lead.title || t('crm.no_name')

/** Phones: the stages as a list. */
export function StageSheet({ lead, pipeline, onPick, onClose }) {
  return (
    <Modal isOpen closeOnEscape onClose={onClose} title={t('crm.stage_of', { name: nameOf(lead) })} size="sm">
      <div className="grid gap-1.5">
        {pipeline.stages.map(s => {
          const now = s.id === lead.stageId
          return (
            <button key={s.id} type="button" disabled={now} onClick={() => onPick(s)}
              className={`flex items-center gap-3 text-left px-3 py-3 rounded-xl text-sm border ${now ? 'bg-blue-50 border-blue-200 text-blue-700 font-medium' : 'bg-white/70 border-slate-200 text-slate-700 hover:bg-white'}`}>
              <span className="w-2.5 h-2.5 rounded-full shrink-0" style={{ background: s.color || '#94a3b8' }} />
              <span className="flex-1">{dataName(s.name)}</span>
              {now && <Check size={16} />}
            </button>
          )
        })}
      </div>
    </Modal>
  )
}

/** Only the fields the stage needs and the deal doesn't have yet. */
export function StageFieldsDialog({ lead, stage, missing, onCancel, onConfirm }) {
  const { courses, branches } = useCrm()
  const [form, setForm] = useState({})
  const set = (k) => (e) => setForm(f => ({ ...f, [k]: e.target.value }))
  const ready = missing.every(k => (k === 'amount' ? Number(form.amount) > 0 : form[k]))
  const options = {
    courseId: courses.map(c => [c.id, c.name]),
    branchId: branches.map(b => [b.id, dataName(b.name)]),
    format: FORMATS.map(k => [k, t(`crm.format.${k}`)]),
  }
  return (
    <Modal isOpen closeOnEscape onClose={onCancel} title={t('crm.stage_fields.title', { stage: dataName(stage.name) })} size="sm">
      <form className="space-y-3" onSubmit={e => { e.preventDefault(); if (ready) onConfirm({ ...form, ...(form.amount && { amount: Number(form.amount) }) }) }}>
        <p className="text-sm text-slate-600">{t('crm.stage_fields.text', { name: nameOf(lead) })}</p>
        {missing.map((k, i) => (
          <label key={k} className="block text-xs text-slate-500">{t(`crm.field.${k}`)}
            {k === 'amount' ? (
              <input autoFocus={i === 0} inputMode="numeric" className={inputCls + ' mt-1'} value={form.amount || ''} onChange={e => setForm(f => ({ ...f, amount: e.target.value.replace(/\D/g, '') }))} />
            ) : (
              <select autoFocus={i === 0} className={inputCls + ' mt-1'} value={form[k] || ''} onChange={set(k)}>
                <option value="">{t('crm.not_chosen')}</option>
                {options[k].map(([v, name]) => <option key={v} value={v}>{name}</option>)}
              </select>
            )}
          </label>
        ))}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onCancel} className="px-4 py-2 rounded-xl text-sm text-slate-600 hover:bg-slate-100">{t('crm.cancel')}</button>
          <button type="submit" disabled={!ready} className={primaryBtn}>{t('crm.stage_fields.save')}</button>
        </div>
      </form>
    </Modal>
  )
}

/** onConfirm gets { lossReasonId, lossComment, returnOn? } — fields of the deal update. `preset` — the code of a reason to offer. */
export function LossReasonDialog({ lead, preset, busy = false, onCancel, onConfirm }) {
  const { language } = useLanguage()
  const { settings } = useCrm()
  const [returnOn, setReturnOn] = useState('')
  const [reasons, setReasons] = useState(null)
  const [reason, setReason] = useState(null)
  const [comment, setComment] = useState('')
  const ready = reason && (!reason.needsComment || comment.trim())

  useEffect(() => {
    crm.lossReasons().then(list => { setReasons(list); if (preset) setReason(r => r || list.find(x => x.code === preset) || null) })
      .catch(err => { toast(err.message, 'error'); setReasons([]) })
  }, [preset])
  // «Нет денег сейчас»: the client may name the day to come back on
  const asksDate = reason?.code === 'money' && ruleOf(settings, 'return_leads')

  return (
    <Modal isOpen closeOnEscape onClose={onCancel} title={t('crm.loss.title')} size="sm">
      <div className="space-y-4">
        <p className="text-sm text-slate-600">
          <XCircle size={16} className="inline text-red-500 mr-1 -mt-0.5" />
          {t('crm.loss.why', { name: nameOf(lead) })}
        </p>
        {reasons === null ? <Spinner className="py-8" /> : (
          <div className="grid md:grid-cols-2 gap-2">
            {reasons.map(r => (
              <button key={r.id} type="button" onClick={() => setReason(r)} aria-pressed={reason?.id === r.id}
                className={`text-left px-3 py-2 rounded-xl text-sm border transition-colors ${
                  reason?.id === r.id ? 'border-red-300 bg-red-50 text-red-700' : 'border-slate-200 bg-white/60 hover:bg-white'
                }`}>
                {(language === 'uz' && r.nameUz) || r.nameRu}
              </button>
            ))}
            {reason && (
              <input key={reason.id} autoFocus={reason.needsComment} value={comment} onChange={e => setComment(e.target.value)} maxLength={300}
                placeholder={t(reason.needsComment ? 'crm.loss.comment_required' : 'crm.loss.comment')} aria-label={t('crm.loss.comment')}
                className={`${inputCls} md:col-span-2`} />
            )}
            {asksDate && (
              <label className="md:col-span-2 text-xs text-slate-500">{t('crm.loss.return_on')}
                <input type="date" className={`${inputCls} mt-1`} min={isoDaysFromNow(1)} value={returnOn} onChange={e => setReturnOn(e.target.value)} />
              </label>
            )}
          </div>
        )}
        <div className="flex gap-2 justify-end">
          <button type="button" onClick={onCancel} className="px-4 py-2 rounded-xl text-sm text-slate-600 hover:bg-slate-100">{t('crm.cancel')}</button>
          <button type="button" disabled={busy || !ready} onClick={() => onConfirm({ lossReasonId: reason.id, lossComment: comment.trim() || null, ...(asksDate && returnOn && { returnOn }) })}
            className="px-4 py-2 rounded-xl text-sm font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-40">
            {t('crm.loss.close')}
          </button>
        </div>
      </div>
    </Modal>
  )
}

/** `auto`: «Бронь» and «Успешно» follow the payments, so there is no moving by hand. */
export function WonDialog({ lead, auto = false, onCancel, onJustMove, onPayment }) {
  return (
    <Modal isOpen closeOnEscape onClose={onCancel} title={t(auto ? 'crm.won.title_auto' : 'crm.won.title')} size="sm">
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <Trophy size={20} className="text-emerald-600 shrink-0 mt-0.5" />
          <p className="text-sm text-slate-600">{t(auto ? 'crm.won.text_auto' : 'crm.won.text', { name: nameOf(lead) })}</p>
        </div>
        <div className="grid gap-2">
          <button type="button" onClick={onPayment}
            className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700">
            <CreditCard size={16} /> {t('crm.won.pay')}
          </button>
          {!auto && (
            <button type="button" onClick={onJustMove}
              className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm text-slate-700 bg-white/70 border border-slate-200 hover:bg-white">
              <ArrowRight size={16} /> {t('crm.won.just_move')}
            </button>
          )}
        </div>
      </div>
    </Modal>
  )
}
