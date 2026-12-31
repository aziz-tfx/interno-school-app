// Contact card: details (phones, email, Instagram, Telegram, manager, own
// fields), every deal of the person and the timeline across them. Opened
// with ?contact=<id> (see pages/Crm.jsx).

import { useState } from 'react'
import { Loader, Plus, X, Trash2, Copy, Phone } from 'lucide-react'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { crm, formatPhone, formatSum, formatDateTime, dataName } from '../../backend/crm'
import { tr as t } from '../../i18n'
import ActivityItem from './ActivityItem'
import { StudentSnapshot } from '../ClientCard'
import { TextField, SelectField, CustomField } from './Fields'
import { useLive } from './useLive'
import { useCrm, Spinner, Failed, Stale, inputCls, primaryBtn } from './common'

export default function ContactModal({ contactId, onClose, onOpenLead, onOpenContact }) {
  const { me, can, pipelines, allStages, staff, people, fields } = useCrm()
  const { data, error, reload, setData } = useLive(async () => {
    const [contact, activities] = await Promise.all([crm.contact(contactId), crm.contactActivities(contactId)])
    return { contact, activities }
  }, contactId, ['crm_contacts', 'crm_leads', 'crm_activities'])
  const [newPhone, setNewPhone] = useState('')
  const [conflict, setConflict] = useState(null) // contact that already has a phone being added
  const [creatingLead, setCreatingLead] = useState(false)
  const contact = data?.contact

  /** Rejects when not saved: the field shows why. */
  const save = async (patch) => {
    try {
      const updated = await crm.updateContact(contact.id, patch)
      setData(d => ({ ...d, contact: { ...d.contact, ...updated } }))
    } catch (err) {
      if (err.status === 409 && err.body?.existing) setConflict(err.body.existing)
      throw err
    }
  }
  const attempt = (fn) => fn().catch(err => { if (!err.body?.existing) toast(err.message, 'error') })

  const addPhone = () => {
    const p = newPhone.trim()
    if (p) attempt(() => save({ phones: [...contact.phones, p] }).then(() => setNewPhone('')))
  }
  const mergeConflict = () => attempt(async () => {
    await crm.mergeContacts(contact.id, [conflict.id])
    setConflict(null)
    setNewPhone('')
    toast(t('crm.contacts.merged'), 'success')
    await reload()
  })
  const newLead = async () => {
    if (creatingLead) return
    setCreatingLead(true)
    await attempt(async () => {
      const lead = await crm.createLead({ contactId: contact.id, title: contact.name || '' })
      if (lead.existing) toast(t('crm.new.existing_open'), 'info')
      onOpenLead(lead.id)
    })
    setCreatingLead(false)
  }
  const copy = (text) => navigator.clipboard?.writeText(text).then(() => toast(t('crm.copied'), 'success', 1500)).catch(() => {})
  const remove = () => window.confirm(t('crm.contacts.delete_confirm')) && attempt(() => crm.deleteContact(contact.id).then(onClose))

  const text = (label, key, props) => <TextField label={label} value={contact[key]} onSave={v => save({ [key]: v })} {...props} />
  const owners = can.assign ? staff : staff.filter(e => e._docId === me || e._docId === contact?.responsibleId)

  return (
    <Modal isOpen closeOnEscape onClose={onClose} title={contact?.name || t('crm.contact')} size="xl">
      {!contact ? (
        error?.status === 404 ? <p className="text-sm text-slate-500 text-center py-10">{t('crm.contacts.missing')}</p>
          : error ? <Failed error={error} onRetry={reload} /> : <Spinner />
      ) : (
        <div className="crm grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
          <div className="space-y-5 min-w-0">
            <Stale error={error} onRetry={reload} />
            {/* The same person as a student: payments, debt, attendance, full profile */}
            <StudentSnapshot studentId={contact.studentId} phones={contact.phones} />
            <fieldset disabled={!can.write} className="grid grid-cols-2 gap-3 min-w-0">
              {text(t('crm.contacts.name'), 'name', { wide: true })}
              <div className="col-span-2 space-y-1.5">
                <p className="text-xs text-slate-500">{t('crm.contacts.phones')}</p>
                {contact.phones.map(p => (
                  <div key={p} className="flex items-center gap-2 text-sm">
                    <Phone size={13} className="text-slate-400" />
                    <a href={`tel:+${p}`} className="text-blue-600 hover:underline">{formatPhone(p)}</a>
                    <button type="button" onClick={() => copy(`+${p}`)} title={t('crm.copy')} aria-label={t('crm.copy')} className="p-1.5 -m-1.5 text-slate-400 hover:text-slate-600"><Copy size={13} /></button>
                    {contact.phones.length > 1 && (
                      <button type="button" onClick={() => attempt(() => save({ phones: contact.phones.filter(x => x !== p) }))} title={t('crm.remove')} aria-label={t('crm.contacts.phone_remove')} className="p-1.5 -m-1.5 text-slate-400 hover:text-red-600 ml-auto"><X size={14} /></button>
                    )}
                  </div>
                ))}
                <div className="flex gap-2">
                  <input type="tel" inputMode="tel" autoComplete="tel" value={newPhone} onChange={e => setNewPhone(e.target.value)} onKeyDown={e => e.key === 'Enter' && addPhone()}
                    placeholder={t('crm.contacts.phone_add')} aria-label={t('crm.contacts.phone_add')} className={inputCls + ' min-w-0'} />
                  <button type="button" onClick={addPhone} disabled={!newPhone.trim()} aria-label={t('crm.contacts.phone_add')} className="shrink-0 px-3 rounded-xl bg-white border border-slate-200 text-slate-600 disabled:opacity-40"><Plus size={15} /></button>
                </div>
              </div>
              {text('Email', 'email', { type: 'email' })}
              {text('Instagram', 'instagram', { placeholder: '@username' })}
              {text('Telegram', 'telegramUsername', { placeholder: '@username' })}
              <SelectField label={t('crm.field.responsible')} value={contact.responsibleId} onSave={v => save({ responsibleId: v || null })}
                empty={t('crm.nobody')} options={owners.map(e => [e._docId, e.name])} />
              {fields.filter(f => f.entity === 'contact').map(f => (
                <CustomField key={f.id} field={f} value={contact.custom?.fields?.[f.key]} onSave={v => save({ fields: { [f.key]: v } })} />
              ))}
            </fieldset>

            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <p className="text-sm font-semibold text-slate-800">{t('crm.deals')}</p>
                {can.write && <button type="button" onClick={newLead} disabled={creatingLead} className="py-1 text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1 disabled:opacity-50">{creatingLead ? <Loader size={14} className="animate-spin" /> : <Plus size={14} />} {t('crm.deal')}</button>}
              </div>
              {contact.leads.length === 0 && <p className="text-sm text-slate-500">{t('crm.contacts.no_deals')}</p>}
              {contact.leads.map(l => {
                const stage = allStages[l.stageId]
                const pipe = pipelines.find(p => p.id === l.pipelineId)
                return (
                  <button key={l.id} type="button" onClick={() => onOpenLead(l.id)} className="w-full text-left rounded-xl bg-white/60 border border-slate-100 hover:border-blue-200 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-medium text-slate-800 truncate">{l.title || t('crm.no_name')}</p>
                      {l.amount > 0 && <span className="text-xs font-semibold text-slate-700 whitespace-nowrap shrink-0">{formatSum(l.amount)}</span>}
                    </div>
                    <p className="text-xs text-slate-500 mt-0.5 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full shrink-0" style={{ background: stage?.color || '#94a3b8' }} />
                      {dataName(stage?.name) || '—'}{pipelines.length > 1 && pipe ? ` · ${dataName(pipe.name)}` : ''} · {formatDateTime(l.createdAt)}
                    </p>
                  </button>
                )
              })}
            </div>

            {can.delete && contact.leads.length === 0 && (
              <button type="button" onClick={remove} className="flex items-center gap-2 px-3 py-2 rounded-xl text-sm text-red-600 hover:bg-red-50">
                <Trash2 size={15} /> {t('crm.contacts.delete')}
              </button>
            )}
          </div>

          <div className="space-y-3 min-w-0">
            <p className="text-sm font-semibold text-slate-800">{t('crm.contacts.history')}</p>
            <div className="space-y-3 lg:max-h-[60vh] lg:overflow-y-auto lg:pr-1">
              {data.activities.length === 0 && <p className="text-sm text-slate-500">{t('crm.history_empty')}</p>}
              {data.activities.map(a => (
                <ActivityItem key={a.id} a={a} allStages={allStages} people={people} showLead onOpenLead={onOpenLead} />
              ))}
            </div>
          </div>
        </div>
      )}

      {conflict && (
        <Modal isOpen closeOnEscape onClose={() => setConflict(null)} title={t('crm.contacts.conflict')} size="sm">
          <div className="space-y-3">
            <p className="text-sm text-slate-600">{t('crm.contacts.conflict_text', { name: conflict.name || t('crm.no_name') })}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <button type="button" onClick={() => { const id = conflict.id; setConflict(null); onOpenContact(id) }} className="px-3 py-2 text-sm rounded-xl text-slate-600 hover:bg-white">{t('crm.contacts.open_other')}</button>
              <button type="button" onClick={mergeConflict} className={primaryBtn}>{t('crm.contacts.merge_here')}</button>
            </div>
          </div>
        </Modal>
      )}
    </Modal>
  )
}
