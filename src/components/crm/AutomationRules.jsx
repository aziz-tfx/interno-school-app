// CRM settings → «Правила»: the automation rules with their parameters and
// the working hours they count by. The head of sales sees only how the
// requests are shared out and cannot switch the rule itself.

import { useState } from 'react'
import { Link } from 'react-router-dom'
import { crm } from '../../backend/crm'
import { RULE_PARAMS } from '../../utils/crmRules'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useCrm } from './common'
import { LINE_EVENT } from './LineToggle'
import CallsSetup from './CallsSetup'

// rule → its numbers and ticks, in the order they are shown
const RULES = [
  ['distribution', ['maxNew', 'returning']],
  ['no_answer', ['minutes', 'maxTransfers']],
  ['response_time', ['minutes']],
  ['auto_in_work', []],
  ['missed_calls', ['minutes']],
  ['stuck', ['in_work', 'qualified', 'lesson_visited', 'terms', 'booking']],
  ['lessons', ['dayBefore', 'hoursBefore', 'unmarkedHours']],
  ['calls', ['dial']],
  ['own_pbx', []],
  ['chats', ['ai', 'aiPauseHours']],
  ['return_leads', ['perDay', 'maxReturns', 'maxAttempts', 'months']],
  ['analytics', []],
]
const small = 'px-2.5 py-1.5 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
const when = (iso) => new Date(iso).toLocaleString('ru-RU', { dateStyle: 'short', timeStyle: 'short' })

export default function AutomationRules({ settings, onSettings, onNeedsMapping }) {
  const { isOwner } = useCrm()
  const [busy, setBusy] = useState(false)
  if (!settings?.automation) return null // an older server

  const save = async (key, body) => {
    setBusy(true)
    try {
      const rule = await crm.updateRule(key, body)
      onSettings(s => ({ ...s, automation: { ...s.automation, [key]: rule } }))
      if (['distribution', 'calls', 'own_pbx'].includes(key)) window.dispatchEvent(new Event(LINE_EVENT))
      return true
    } catch (err) {
      toast(err.message, 'error')
      if (body.enabled && err.status === 400) onNeedsMapping?.()
      return false
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="space-y-2">
      <h3 className="text-sm font-semibold text-slate-900 pt-2">{t('crm.auto.title')}</h3>
      {isOwner && <WorkHours value={settings.workHours} onSaved={(workHours) => onSettings(s => ({ ...s, workHours }))} />}
      {RULES.filter(([key]) => settings.automation[key] && (isOwner || key === 'distribution')).map(([key, params]) => {
        const rule = settings.automation[key]
        return (
          <section key={key} data-rule={key} className="rounded-2xl bg-white/60 border border-slate-100 p-4">
            <label className={`flex items-start gap-3 ${isOwner ? 'cursor-pointer' : ''}`}>
              <input type="checkbox" className="mt-1 w-4 h-4 shrink-0" checked={rule.enabled} disabled={busy || !isOwner} onChange={() => save(key, { enabled: !rule.enabled })} />
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-slate-800">{t(`crm.auto.${key}`)}</span>
                <span className="block text-sm text-slate-500 mt-0.5">{t(`crm.auto.${key}_text`)}</span>
                {rule.enabled && rule.since && <span className="block text-xs text-slate-400 mt-1">{t('crm.rules.since', { date: when(rule.since) })}</span>}
              </span>
            </label>
            {params.length > 0 && (
              <div className="mt-3 md:ml-7 flex flex-wrap gap-x-5 gap-y-2.5">
                {params.map(name => {
                  const spec = RULE_PARAMS[key][name]
                  const value = rule.params[name]
                  const label = t(`crm.auto.${key}.${name}`)
                  return Array.isArray(spec)
                    ? <NumberParam key={name} label={label} value={value} min={spec[1]} max={spec[2]} onSave={v => save(key, { params: { [name]: v } })} />
                    : (
                      <label key={name} className="flex items-center gap-2 text-sm text-slate-600 cursor-pointer">
                        <input type="checkbox" className="w-4 h-4" checked={value} disabled={busy} onChange={e => save(key, { params: { [name]: e.target.checked } })} /> {label}
                      </label>
                    )
                })}
              </div>
            )}
            {key === 'calls' && rule.enabled && isOwner && <CallsSetup own={settings.automation.own_pbx?.enabled} />}
            {key === 'own_pbx' && settings.automation.calls?.enabled && <p className="mt-3 md:ml-7 text-sm"><Link to="/crm/settings/pbx" className="font-medium text-blue-600 hover:text-blue-700">{t('crm.pbx.setup')}</Link></p>}
            {key === 'chats' && rule.enabled && <p className="mt-3 md:ml-7 text-sm"><Link to="/crm/settings/channels" className="font-medium text-blue-600 hover:text-blue-700">{t('crm.ch.setup')}</Link></p>}
            {key === 'distribution' && <People value={rule.params.people} busy={busy} onSave={people => save(key, { params: { people } })} />}
          </section>
        )
      })}
    </div>
  )
}

/** Saved on Enter or when left; a wrong number goes back to what it was. */
function NumberParam({ label, value, min, max, onSave }) {
  const [text, setText] = useState(null)
  const done = async () => {
    if (text === null) return
    const n = Number(text)
    if (text !== '' && n !== value) {
      if (n < min || n > max) toast(t('crm.auto.range', { min, max }), 'error')
      else await onSave(n)
    }
    setText(null)
  }
  return (
    <label className="flex items-center gap-2 text-sm text-slate-600">
      {label}
      <input inputMode="numeric" className={`${small} w-16 text-center`} value={text ?? value} onChange={e => setText(e.target.value.replace(/\D/g, '').slice(0, 4))}
        onBlur={done} onKeyDown={e => e.key === 'Enter' && e.target.blur()} />
    </label>
  )
}

/** Who takes part and how big their share is. Sales managers do unless unticked. */
function People({ value, busy, onSave }) {
  const { staff, branchName } = useCrm()
  const [others, setOthers] = useState(false)
  const on = (e) => value[e._docId]?.on ?? e.role === 'sales'
  const main = staff.filter(e => e.role === 'sales' || on(e))
  const rest = staff.filter(e => !main.includes(e))
  const row = (e) => {
    const share = value[e._docId]?.share || 1
    const set = (patch) => onSave({ ...value, [e._docId]: { on: on(e), share, ...patch } })
    return (
      <li key={e._docId} className="flex items-center gap-3 py-1.5">
        <label className="flex-1 min-w-0 flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
          <input type="checkbox" className="w-4 h-4 shrink-0" checked={on(e)} disabled={busy} onChange={() => set({ on: !on(e) })} />
          <span className="truncate">{e.name}{e.branch && e.branch !== 'all' && <span className="text-slate-500"> · {branchName(e.branch) || e.branch}</span>}</span>
        </label>
        {on(e) && (
          <label className="shrink-0 flex items-center gap-2 text-xs text-slate-500">{t('crm.auto.share')}
            <select className={small} value={share} disabled={busy} onChange={ev => set({ share: Number(ev.target.value) })}>
              {[1, 2, 3, 4, 5].map(n => <option key={n} value={n}>{n}</option>)}
            </select>
          </label>
        )}
      </li>
    )
  }
  return (
    <div className="mt-3 md:ml-7">
      <p className="text-xs font-medium text-slate-500">{t('crm.auto.people')}</p>
      <ul className="divide-y divide-slate-100">{main.map(row)}{others && rest.map(row)}</ul>
      {main.length === 0 && <p className="text-sm text-amber-700 py-1">{t('crm.auto.people_none')}</p>}
      {rest.length > 0 && <button type="button" onClick={() => setOthers(o => !o)} className="text-xs font-medium text-blue-600 hover:text-blue-700 py-1.5">{t(others ? 'crm.auto.people_less' : 'crm.auto.people_more')}</button>}
      <p className="text-xs text-slate-500 mt-1">{t('crm.auto.share_hint')}</p>
    </div>
  )
}

const DAYS = [1, 2, 3, 4, 5, 6, 7]
function WorkHours({ value, onSaved }) {
  const [days, setDays] = useState(value.days)
  const [busy, setBusy] = useState(false)
  const changed = JSON.stringify(days) !== JSON.stringify(value.days)
  const set = (d, patch) => setDays(all => {
    const next = { ...all }
    if (patch) next[d] = { ...(all[d] || { start: '09:00', end: '18:00' }), ...patch }
    else delete next[d]
    return next
  })
  const save = async () => {
    setBusy(true)
    try {
      const saved = await crm.saveWorkHours(days)
      onSaved(saved)
      setDays(saved.days)
      toast(t('crm.saved'), 'success', 1500)
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(false)
  }
  return (
    <section className="rounded-2xl bg-white/60 border border-slate-100 p-4" data-testid="work-hours">
      <p className="text-sm font-semibold text-slate-800">{t('crm.auto.hours')}</p>
      <p className="text-sm text-slate-500 mt-0.5">{t('crm.auto.hours_text')}</p>
      <ul className="mt-3 grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5">
        {DAYS.map(d => (
          <li key={d} className="flex items-center gap-2 min-h-[36px]">
            <label className="w-12 sm:w-16 shrink-0 flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
              <input type="checkbox" className="w-4 h-4" checked={!!days[d]} onChange={e => set(d, e.target.checked ? {} : null)} /> {t(`crm.day.${d}`)}
            </label>
            {days[d] ? (
              <>
                <input type="time" className={`${small} max-sm:flex-1 max-sm:min-w-0 max-sm:px-1.5`} aria-label={`${t(`crm.day.${d}`)}: ${t('crm.auto.from')}`} value={days[d].start} onChange={e => e.target.value && set(d, { start: e.target.value })} />
                <span className="text-slate-400">–</span>
                <input type="time" className={`${small} max-sm:flex-1 max-sm:min-w-0 max-sm:px-1.5`} aria-label={`${t(`crm.day.${d}`)}: ${t('crm.auto.to')}`} value={days[d].end} onChange={e => e.target.value && set(d, { end: e.target.value })} />
              </>
            ) : <span className="text-sm text-slate-400">{t('crm.auto.day_off')}</span>}
          </li>
        ))}
      </ul>
      {changed && (
        <div className="flex justify-end gap-2 mt-3">
          <button type="button" onClick={() => setDays(value.days)} className="px-3 py-2 text-sm rounded-xl text-slate-600 hover:bg-white">{t('crm.cancel')}</button>
          <button type="button" onClick={save} disabled={busy} className="px-4 py-2 rounded-xl text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40">{t('crm.pay.save')}</button>
        </div>
      )}
    </section>
  )
}
