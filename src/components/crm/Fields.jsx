// Fields of the deal and contact cards. Each saves by itself — a list at once,
// typed text on leaving the field — and shows its own error, keeping what was
// typed. A live refresh never overwrites the field being edited.

import { useState, useEffect, useRef } from 'react'
import { ExternalLink } from 'lucide-react'
import { tr as t } from '../../i18n'
import { inputCls } from './common'

/** onSave(value) must reject when the value was not saved. */
function useSaved(value, onSave) {
  const [draft, setDraft] = useState(value)
  const [error, setError] = useState('')
  const [saving, setSaving] = useState(false)
  const editing = useRef(false)
  useEffect(() => { if (!editing.current && !error) setDraft(value) }, [value]) // eslint-disable-line react-hooks/exhaustive-deps

  const commit = async (next) => {
    editing.current = false
    if (String(next ?? '') === String(value ?? '')) { setError(''); setDraft(value); return }
    setSaving(true)
    setError('')
    try { await onSave(next) } catch (err) { setError(err.message || t('crm.load_failed')) }
    setSaving(false)
  }
  return { draft, setDraft: (v) => { editing.current = true; setDraft(v) }, commit, error, saving }
}

function Frame({ label, error, saving, wide, extra, children }) {
  return (
    <label className={`block min-w-0 text-xs text-slate-500 ${wide ? 'col-span-2' : ''}`}>
      <span className="flex items-center gap-1.5">{label}{extra}{saving && <span className="text-slate-400">· {t('crm.saving')}</span>}</span>
      {children}
      {error && <span role="alert" className="block text-red-600 mt-1">{t('crm.not_saved')}: {error}</span>}
    </label>
  )
}
const cls = (error) => `${inputCls} mt-1 ${error ? '!border-red-400' : ''}`

export function TextField({ label, value, onSave, type = 'text', multiline = false, wide = false, extra, clean = (s) => s, parse = (s) => s.trim(), ...input }) {
  const f = useSaved(value ?? '', (v) => onSave(parse(String(v))))
  const props = {
    className: cls(f.error), value: f.draft, 'aria-invalid': !!f.error,
    onChange: e => f.setDraft(clean(e.target.value)), onBlur: () => f.commit(String(f.draft).trim()), ...input,
  }
  return (
    <Frame {...{ label, wide, extra }} error={f.error} saving={f.saving}>
      {multiline ? <textarea rows={2} {...props} /> : <input type={type} onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} {...props} />}
    </Frame>
  )
}

/** options: [value, name][]; `empty` — the name of «not chosen», null for none. */
export function SelectField({ label, value, onSave, options, empty = '—', wide = false, disabled }) {
  const f = useSaved(value ?? '', onSave)
  return (
    <Frame {...{ label, wide }} error={f.error} saving={f.saving}>
      <select className={cls(f.error)} value={f.draft} disabled={disabled} aria-invalid={!!f.error} onChange={e => { f.setDraft(e.target.value); f.commit(e.target.value) }}>
        {empty !== null && <option value="">{empty}</option>}
        {options.map(([v, name]) => <option key={v} value={v}>{name}</option>)}
      </select>
    </Frame>
  )
}

/** One of the school's own fields; onSave gets null for an empty value. */
export function CustomField({ field: f, value, onSave }) {
  const save = (v) => onSave(v === '' ? null : v)
  if (f.type === 'select') return <SelectField label={f.label} value={value} onSave={save} options={f.options.map(o => [o, o])} />
  if (f.type === 'multiselect' || f.type === 'checkbox') return <ChoiceField field={f} value={value} onSave={save} />
  return (
    <TextField label={f.label} value={value} onSave={save} wide={f.type === 'textarea'} multiline={f.type === 'textarea'}
      type={{ date: 'date', url: 'url' }[f.type] || 'text'} inputMode={f.type === 'number' ? 'decimal' : undefined}
      extra={f.type === 'url' && value && (
        <a href={value} target="_blank" rel="noreferrer" aria-label={t('crm.open_link')} className="text-blue-600"><ExternalLink size={12} /></a>
      )} />
  )
}

function ChoiceField({ field, value, onSave }) {
  const [error, setError] = useState('')
  const save = (v) => { setError(''); Promise.resolve(onSave(v)).catch(err => setError(err.message)) }
  const chosen = Array.isArray(value) ? value : []
  const failed = error && <p role="alert" className="text-xs text-red-600 mt-1">{t('crm.not_saved')}: {error}</p>
  if (field.type === 'checkbox') {
    return (
      <div>
        <label className="flex items-center gap-2 text-sm text-slate-700 pt-5">
          <input type="checkbox" checked={!!value} onChange={e => save(e.target.checked || null)} /> {field.label}
        </label>
        {failed}
      </div>
    )
  }
  return (
    <div className="col-span-2">
      <p className="text-xs text-slate-500">{field.label}</p>
      <div className="flex flex-wrap gap-1.5 mt-1">
        {field.options.map(o => {
          const on = chosen.includes(o)
          return (
            <button key={o} type="button" aria-pressed={on} onClick={() => save(on ? chosen.filter(x => x !== o) : [...chosen, o])}
              className={`text-xs px-2.5 py-1.5 rounded-lg border ${on ? 'bg-blue-600 text-white border-transparent' : 'bg-white/60 border-slate-200 text-slate-600'}`}>{o}</button>
          )
        })}
      </div>
      {failed}
    </div>
  )
}
