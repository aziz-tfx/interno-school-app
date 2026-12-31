// «На линии»: who gets new requests (rule `distribution`, docs/ТЗ_CRM.md, 9).
// LineToggle is the person's own switch in the header of the site; LinePeople
// shows the heads who is on the line now and lets them switch a colleague.

import { useState, useEffect } from 'react'
import { crm, formatDateTime } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive } from './useLive'

/** Tells the switch in the header that the rule has just been changed here. */
export const LINE_EVENT = 'crm-line'

export default function LineToggle() {
  const { data, reload } = useLive(() => crm.line(), 'line', ['crm_agent_status'])
  const [wanted, setWanted] = useState(null) // what was tapped, until the server answers
  useEffect(() => {
    window.addEventListener(LINE_EVENT, reload)
    return () => window.removeEventListener(LINE_EVENT, reload)
  }, [reload])
  if (!data?.me) return null
  const online = wanted ?? data.me.online

  const toggle = async () => {
    if (wanted !== null) return
    setWanted(!online)
    try {
      await crm.setLine(!online)
      toast(t(online ? 'crm.line.off_done' : 'crm.line.on_done'), online ? 'info' : 'success', 3000)
    } catch (err) {
      toast(err.message, 'error')
    }
    await reload()
    setWanted(null)
  }
  const label = t(online ? 'crm.line.on' : 'crm.line.off')
  return (
    <button type="button" role="switch" aria-checked={online} aria-label={t('crm.line.label')} onClick={toggle} data-testid="line-toggle"
      title={online && data.me.since ? t('crm.line.since', { time: formatDateTime(data.me.since) }) : t('crm.line.hint')}
      className={`crm shrink-0 h-9 flex items-center gap-1.5 rounded-xl px-2.5 text-xs font-medium border transition-colors ${
        online ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-white/40 border-slate-200/60 text-slate-500 hover:bg-white/60'}`}>
      <span className={`w-2 h-2 rounded-full ${online ? 'bg-emerald-500' : 'bg-slate-400'}`} />
      <span className="hidden sm:inline">{label}</span>
      <span className="sm:hidden">{t(online ? 'crm.line.on_short' : 'crm.line.off_short')}</span>
    </button>
  )
}

/** `line`: [{ id, online, since }] from «Сегодня». */
export function LinePeople({ line, people, onChanged }) {
  const [busy, setBusy] = useState(null)
  const sorted = [...line].sort((a, b) => b.online - a.online || (people[a.id]?.name || '').localeCompare(people[b.id]?.name || '', 'ru'))
  const count = line.filter(p => p.online).length
  const toggle = async (p) => {
    setBusy(p.id)
    try { await crm.setLine(!p.online, p.id) } catch (err) { toast(err.message, 'error') }
    await onChanged()
    setBusy(null)
  }
  return (
    <section className="glass-card rounded-2xl px-3 md:px-4 py-3" data-testid="line-people">
      <h3 className={`text-xs font-semibold ${count ? 'text-slate-500' : 'text-red-600'}`}>{t(count ? 'crm.line.now' : 'crm.line.nobody', { n: count })}</h3>
      <div className="flex flex-wrap gap-1.5 mt-2">
        {sorted.map(p => (
          <button key={p.id} type="button" role="switch" aria-checked={p.online} disabled={busy === p.id} onClick={() => toggle(p)} title={t(p.online ? 'crm.line.take_off' : 'crm.line.put_on')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs border disabled:opacity-50 ${
              p.online ? 'bg-emerald-50 border-emerald-200 text-emerald-700 font-medium' : 'bg-white/70 border-slate-200 text-slate-500 hover:bg-white'}`}>
            <span className={`w-1.5 h-1.5 rounded-full ${p.online ? 'bg-emerald-500' : 'bg-slate-400'}`} />{people[p.id]?.name || '—'}
          </button>
        ))}
      </div>
    </section>
  )
}
