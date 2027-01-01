// CRM settings → «Шаблоны»: the quick answers of the whole school, in Russian
// and Uzbek.

import { useState } from 'react'
import { Plus, Pencil, Trash2 } from 'lucide-react'
import { crm } from '../../backend/crm'
import { TOKENS } from '../../utils/chatTemplates'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { Spinner, Failed, inputCls, primaryBtn } from './common'
import { useLive } from './useLive'
import { Dialog, Field } from './PlanDialogs'

export default function TemplateSettings() {
  const { data, error, reload } = useLive(() => crm.templates(), 'templates', ['crm_templates'])
  const [editing, setEditing] = useState(null)
  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  const remove = async (x) => {
    if (!window.confirm(t('crm.tpl.delete_sure', { name: x.name }))) return
    try { await crm.deleteTemplate(x.id) } catch (err) { toast(err.message, 'error') }
    reload()
  }
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start gap-3">
        <p className="flex-1 min-w-[220px] text-sm text-slate-500">{t('crm.tpl.text', { tokens: TOKENS.join(', ') })}</p>
        <button type="button" onClick={() => setEditing({})} className={primaryBtn}><Plus size={16} /> {t('crm.tpl.add')}</button>
      </div>
      {data.length === 0 && <p className="text-sm text-slate-500 text-center py-8">{t('crm.tpl.none')}</p>}
      <ul className="divide-y divide-slate-100">
        {data.map(x => (
          <li key={x.id} className="flex items-start gap-2 py-3" data-template={x.id}>
            <div className="flex-1 min-w-0">
              <p className="text-sm font-medium text-slate-900">{x.name}</p>
              {[x.ru, x.uz].filter(Boolean).map((text, i) => <p key={i} className="text-sm text-slate-600 whitespace-pre-wrap mt-0.5 [overflow-wrap:anywhere]">{text}</p>)}
            </div>
            <button type="button" onClick={() => setEditing(x)} aria-label={`${t('crm.tpl.edit')}: ${x.name}`} title={t('crm.tpl.edit')} className="p-2 rounded-xl text-slate-500 hover:text-slate-900 hover:bg-white"><Pencil size={16} /></button>
            <button type="button" onClick={() => remove(x)} aria-label={`${t('crm.tpl.delete')}: ${x.name}`} title={t('crm.tpl.delete')} className="p-2 rounded-xl text-slate-500 hover:text-red-600 hover:bg-white"><Trash2 size={16} /></button>
          </li>
        ))}
      </ul>
      {editing && <TemplateForm x={editing} onClose={() => setEditing(null)} onSaved={() => { setEditing(null); reload() }} />}
    </div>
  )
}

function TemplateForm({ x, onClose, onSaved }) {
  const [form, setForm] = useState({ name: x.name || '', ru: x.ru || '', uz: x.uz || '' })
  const set = (k) => (e) => setForm(f => ({ ...f, [k]: e.target.value }))
  return (
    <Dialog title={t(x.id ? 'crm.tpl.edit' : 'crm.tpl.add')} submit={t('crm.pay.save')} ready={!!form.name.trim() && !!(form.ru.trim() || form.uz.trim())} onClose={onClose}
      onSave={async () => { await (x.id ? crm.updateTemplate(x.id, form) : crm.createTemplate(form)); onSaved() }}>
      <Field label={t('crm.tpl.name')}><input className={inputCls} value={form.name} onChange={set('name')} maxLength={100} autoFocus /></Field>
      {['ru', 'uz'].map(l => <Field key={l} label={t(`crm.lang.${l}`)}><textarea rows={4} className={inputCls} value={form[l]} onChange={set(l)} maxLength={2000} /></Field>)}
      <p className="text-xs text-slate-500">{t('crm.tpl.tokens', { tokens: TOKENS.join(', ') })}</p>
    </Dialog>
  )
}
