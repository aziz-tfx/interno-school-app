// New deal. The server matches the phone against existing contacts, so a
// client who writes again from another channel doesn't become a duplicate.

import { useState } from 'react'
import { crm, SOURCES, sourceMeta, dataName } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useCrm, inputCls, primaryBtn } from './common'

export default function NewLeadForm({ pipeline, preset, onCancel, onCreated }) {
  const { me, can, staff, courses } = useCrm()
  const [form, setForm] = useState({
    name: '', phone: '', source: 'manual', amount: '', courseId: '', responsibleId: me || '', note: '', ...preset,
  })
  const [saving, setSaving] = useState(false)
  const [taken, setTaken] = useState(false) // the client is in work with a colleague
  const set = (k) => (e) => setForm(f => ({ ...f, [k]: e.target.value }))

  const submit = async (e) => {
    e.preventDefault()
    if (!form.name.trim()) return
    setSaving(true)
    try {
      const lead = await crm.createLead({
        pipelineId: pipeline.id,
        contact: { name: form.name.trim(), ...(form.phone.trim() && { phone: form.phone.trim() }) },
        source: form.source,
        amount: Number(form.amount.replace(/\s/g, '')) || 0,
        courseId: form.courseId || null,
        responsibleId: form.responsibleId || null,
        note: form.note.trim() || null,
      })
      toast(t(lead.existing ? 'crm.new.existing' : 'crm.new.created'), lead.existing ? 'info' : 'success')
      onCreated(lead)
    } catch (err) {
      if (err.status === 409) setTaken(true)
      else toast(err.message, 'error')
    }
    setSaving(false)
  }

  const askTransfer = async () => {
    setSaving(true)
    try {
      await crm.requestTransfer({ phone: form.phone.trim(), comment: form.note.trim() })
      toast(t('crm.new.asked'), 'success')
      onCancel()
    } catch (err) {
      toast(err.message, 'error')
    }
    setSaving(false)
  }

  return (
    <form onSubmit={submit} className="space-y-3">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
        <label className="text-xs text-slate-500">{t('crm.new.name')} *
          <input autoFocus required className={inputCls + ' mt-1'} value={form.name} onChange={set('name')} />
        </label>
        <label className="text-xs text-slate-500">{t('crm.phone')}
          <input className={inputCls + ' mt-1'} type="tel" value={form.phone} onChange={e => { setTaken(false); set('phone')(e) }} placeholder="+998 90 123 45 67" />
        </label>
        <label className="text-xs text-slate-500">{t('crm.field.source')}
          <select className={inputCls + ' mt-1'} value={form.source} onChange={set('source')}>
            {SOURCES.filter(k => k !== 'amo' && k !== 'return').map(k => <option key={k} value={k}>{sourceMeta(k).label}</option>)}
          </select>
        </label>
        {can.seeMoney && <label className="text-xs text-slate-500">{t('crm.field.amount')}
          <input className={inputCls + ' mt-1'} inputMode="numeric" value={form.amount}
            onChange={e => setForm(f => ({ ...f, amount: e.target.value.replace(/[^\d\s]/g, '') }))} placeholder="0" />
        </label>}
        <label className="text-xs text-slate-500">{t('crm.field.courseId')}
          <select className={inputCls + ' mt-1'} value={form.courseId} onChange={set('courseId')}>
            <option value="">{t('crm.not_chosen')}</option>
            {courses.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <label className="text-xs text-slate-500">{t('crm.field.responsible')}
          <select className={inputCls + ' mt-1'} value={form.responsibleId} onChange={set('responsibleId')}>
            <option value="">{t('crm.nobody')}</option>
            {(can.assign ? staff : staff.filter(e => e._docId === me)).map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
          </select>
        </label>
      </div>
      <label className="block text-xs text-slate-500">{t('crm.kind.note_one')}
        <textarea className={inputCls + ' mt-1'} rows={3} value={form.note} onChange={set('note')}
          placeholder={t('crm.new.note_hint')} />
      </label>
      {taken && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">
          <span className="flex-1 min-w-[180px]">{t('crm.new.taken')}</span>
          <button type="button" onClick={askTransfer} disabled={saving}
            className="px-3 py-1.5 rounded-lg text-sm font-medium bg-white border border-amber-200 hover:bg-amber-100 disabled:opacity-50">{t('crm.new.ask')}</button>
        </div>
      )}
      <p className="text-xs text-slate-500">{t('crm.new.where', { funnel: dataName(pipeline?.name) })}</p>
      <div className="flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="px-4 py-2 rounded-xl text-sm text-slate-600 hover:bg-slate-100">{t('crm.cancel')}</button>
        <button type="submit" disabled={saving || taken || !form.name.trim()}
          className={primaryBtn}>
          {t(saving ? 'crm.saving' : 'crm.new.create')}
        </button>
      </div>
    </form>
  )
}
