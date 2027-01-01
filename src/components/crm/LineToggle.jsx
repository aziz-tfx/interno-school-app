// «На линии»: who gets new requests (rule `distribution`, docs/ТЗ_CRM.md, 9)
// and, with the school's own telephony, whose phone rings (11.3).
// LineToggle is the person's own switch in the header of the site; LinePeople
// shows the heads who is on the line now and lets them switch a colleague.

import { useState, useEffect } from 'react'
import { crm, formatDateTime } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive } from './useLive'
import { Popover, menuItem } from './common'
import { Check, Phone } from 'lucide-react'
import { usePhone, turnOn, turnOff, openPad } from '../../phone/store'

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
  if (data.me.hasPhone) return <StatusMenu me={data.me} reload={reload} />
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

const STATUSES = { // what the server is told: [online, pause]
  on: [true, null], dnd: [true, 'dnd'], break: [false, 'break'], off: [false, null],
}
const DOT = { on: 'bg-emerald-500', dnd: 'bg-red-500', break: 'bg-amber-500', off: 'bg-slate-400' }

/** With a phone there are more states, and the phone itself is turned on here. */
function StatusMenu({ me, reload }) {
  const phone = usePhone()
  const [busy, setBusy] = useState(false)
  const status = me.pause || (me.online ? 'on' : 'off')
  const ready = phone.status === 'ready'
  const deaf = status === 'on' && !ready // on the line, but nothing will ring here
  const choose = async (next, close) => {
    close()
    if (next === 'on' && phone.ext && !ready) turnOn() // asks for the microphone, so right from the click
    if (next === status || busy) return
    setBusy(true)
    try { await crm.setLine(STATUSES[next][0], undefined, STATUSES[next][1]) } catch (err) { toast(err.message, 'error') }
    await reload()
    setBusy(false)
  }
  const label = t(`phone.line.${status}`)
  return (
    <Popover width={288} buttonProps={{
      'data-testid': 'line-menu', 'aria-label': `${t('phone.line.label')}: ${label}${deaf ? `. ${t('phone.deaf')}` : ''}`, title: deaf ? t('phone.deaf') : undefined,
      className: `crm shrink-0 h-9 flex items-center gap-1.5 rounded-xl px-2.5 text-xs font-medium border transition-colors ${
        deaf ? 'bg-amber-50 border-amber-200 text-amber-800' : status === 'on' ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-white/40 border-slate-200/60 text-slate-600 hover:bg-white/60'}`,
    }} button={<>
      <span className={`w-2 h-2 rounded-full ${deaf ? 'bg-amber-500' : DOT[status]}`} />
      <span className="hidden sm:inline">{label}</span><Phone size={14} className="sm:hidden" />
    </>}>
      {close => (
        <>
          {Object.keys(STATUSES).map(s => (
            <button key={s} type="button" aria-pressed={s === status} disabled={busy} onClick={() => choose(s, close)} className={`${menuItem} !items-start`}>
              <span className={`w-2 h-2 rounded-full mt-1.5 shrink-0 ${DOT[s]}`} />
              <span className="flex-1 min-w-0"><span className="block font-medium">{t(`phone.line.${s}`)}</span><span className="block text-xs text-slate-500">{t(`phone.line.${s}_text`)}</span></span>
              {s === status && <Check size={16} className="text-blue-600 shrink-0 mt-0.5" />}
            </button>
          ))}
          {phone.ext && (
            <div className="border-t border-slate-100 mt-1.5 pt-1.5">
              <p className="px-3 py-1 text-xs text-slate-500">{phone.status === 'error' && phone.error
                ? ['mic', 'no_mic', 'load'].includes(phone.error) ? t(`phone.error.${phone.error}`) : phone.error
                : t(`phone.status.${phone.status}`, { ext: phone.ext })}</p>
              {ready && <button type="button" onClick={() => { close(); openPad(true) }} className={menuItem}>{t('phone.dial')}</button>}
              {['off', 'replaced', 'error'].includes(phone.status)
                ? <button type="button" onClick={() => { close(); turnOn() }} className={`${menuItem} font-medium text-blue-700`}>{t(phone.status === 'replaced' ? 'phone.take_back' : 'phone.turn_on')}</button>
                : !phone.call && <button type="button" onClick={() => { close(); turnOff() }} className={menuItem}>{t('phone.turn_off')}</button>}
            </div>
          )}
        </>
      )}
    </Popover>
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
