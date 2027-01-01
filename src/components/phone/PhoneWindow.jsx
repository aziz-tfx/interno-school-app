// The phone's window over any page: who is calling, the conversation with its
// buttons, dialling a number, and a short question when a call is over.

import { useState, useEffect, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  Phone, PhoneIncoming, PhoneOff, PhoneForwarded, Mic, MicOff, Pause, Play, Grid3x3, X, Minus, Delete, Headphones, ChevronUp,
} from 'lucide-react'
import { crm, formatPhone, dataName, payState, toInputTime } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive } from '../crm/useLive'
import { inputCls, primaryBtn } from '../crm/common'
import { chip, quickTimes } from '../crm/TaskDialogs'
import { usePhone, answer, hangup, mute, hold, digit, transfer, dial, openPad, closeAfter } from '../../phone/store'

const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#']

export default function PhoneWindow() {
  const phone = usePhone()
  const { call, after, pad } = phone
  if (call) return <Call key={`${call.kind}:${call.id || call.phone}`} phone={phone} />
  if (after) return <After key={after.id} after={after} />
  if (pad) return <Pad />
  return null
}

const Box = ({ children, alert, label, ...props }) => (
  <div role={alert ? 'alertdialog' : 'region'} aria-label={label} data-testid="phone" {...props}
    className="crm fixed z-[70] right-3 left-3 sm:left-auto bottom-[calc(var(--tabbar-h)+0.75rem)] md:bottom-6 md:right-6 sm:w-80 max-h-[calc(100dvh-var(--tabbar-h)-5rem)] overflow-y-auto rounded-2xl bg-white shadow-xl border border-slate-200 p-4">
    {children}
  </div>
)
const iconBtn = 'p-1.5 -m-1 text-slate-400 hover:text-slate-700'
const nameOf = (people, ext) => people.find(p => p.ext === ext)?.name || ext

/** Who the client is: from the CRM, again when the CRM itself learns of the call. */
function useCard(number) {
  const { data } = useLive(() => (number ? crm.phoneCard(number) : Promise.resolve(null)), number || '-', ['crm_calls'], { delay: 50 })
  return data
}

function Timer({ since }) {
  const [, tick] = useState(0)
  useEffect(() => { const i = setInterval(() => tick(n => n + 1), 1000); return () => clearInterval(i) }, [])
  const s = Math.max(0, Math.floor((Date.now() - since) / 1000))
  return <span className="tabular-nums">{Math.floor(s / 60)}:{String(s % 60).padStart(2, '0')}</span>
}

function Call({ phone: { call, people } }) {
  const [small, setSmall] = useState(false)
  const [open, setOpen] = useState(null) // keys | transfer
  const client = call.kind === 'client'
  const card = useCard(client ? call.phone : null)
  const ringing = call.state === 'ringing'
  const talking = call.state === 'talking'
  const title = client ? card?.contact?.name || (card ? t('phone.new_client') : formatPhone(call.phone)) : call.kind === 'mate' ? nameOf(people, call.phone) : call.phone || t('phone.spy')
  const state = ringing ? t(client ? 'phone.ringing' : 'phone.mate_rings')
    : call.passing ? t('phone.passing', { name: nameOf(people, call.passing) })
      : !talking ? t('phone.dialing')
        : <>{t(call.held ? 'phone.held' : call.kind === 'spy' ? `phone.mode.${call.mode}` : 'phone.talking')} · <Timer since={call.since} /></>

  if (small && !ringing) {
    return (
      <Box label={t('phone.title')}>
        <div className="flex items-center gap-3 -my-1">
          <button type="button" onClick={() => setSmall(false)} className="flex-1 min-w-0 flex items-center gap-2 text-left">
            <ChevronUp size={16} className="text-slate-400 shrink-0" />
            <span className="min-w-0"><span className="block text-sm font-semibold text-slate-900 truncate">{title}</span><span className="block text-xs text-slate-500">{state}</span></span>
          </button>
          <Hang />
        </div>
      </Box>
    )
  }
  return (
    <Box alert={ringing} label={t('phone.title')}>
      <div className="flex items-start gap-3">
        <div className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${ringing ? 'bg-emerald-100 text-emerald-700 animate-pulse' : 'bg-sky-100 text-sky-600'}`}>
          {call.kind === 'spy' ? <Headphones size={17} /> : ringing ? <PhoneIncoming size={17} /> : <Phone size={17} />}
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-xs text-slate-500" data-testid="phone-state">{state}</p>
          <p className="text-sm font-semibold text-slate-900 [overflow-wrap:anywhere]">{title}</p>
          {client && <p className="text-sm text-slate-600">{formatPhone(call.phone)}</p>}
          {call.kind === 'mate' && <p className="text-sm text-slate-600">{call.phone}</p>}
          {client && <About card={card} />}
        </div>
        {!ringing && <button type="button" onClick={() => setSmall(true)} aria-label={t('phone.fold')} title={t('phone.fold')} className={iconBtn}><Minus size={16} /></button>}
      </div>
      {client && <Deal card={card} phone={call.phone} />}
      {ringing ? (
        <div className="grid grid-cols-2 gap-2 mt-3">
          <button type="button" onClick={hangup} className="inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-sm font-medium bg-red-600 text-white hover:bg-red-700"><PhoneOff size={16} /> {t('phone.decline')}</button>
          <button type="button" autoFocus={document.activeElement === document.body /* not under the hands of who is typing */} onClick={answer} className="inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700"><Phone size={16} /> {t('phone.answer')}</button>
        </div>
      ) : (
        <>
          <div className="flex items-start justify-between gap-1 mt-3">
            {talking && call.mode !== 'listen' && <Tool icon={call.muted ? MicOff : Mic} label={t(call.muted ? 'phone.unmute' : 'phone.mute')} on={call.muted} onClick={mute} />}
            {talking && call.kind !== 'spy' && <Tool icon={call.held ? Play : Pause} label={t(call.held ? 'phone.unhold' : 'phone.hold')} on={call.held} onClick={hold} />}
            {talking && client && <Tool icon={PhoneForwarded} label={t('phone.transfer')} on={open === 'transfer'} disabled={!!call.passing} onClick={() => setOpen(o => (o === 'transfer' ? null : 'transfer'))} />}
            {talking && client && <Tool icon={Grid3x3} label={t('phone.keys')} on={open === 'keys'} onClick={() => setOpen(o => (o === 'keys' ? null : 'keys'))} />}
            <div className="ml-auto"><Hang /></div>
          </div>
          {open === 'keys' && talking && <Keys onKey={digit} />}
          {open === 'transfer' && talking && !call.passing && <Mates title={t('phone.transfer_to')} onPick={p => transfer(p.ext)} />}
        </>
      )}
    </Box>
  )
}

function About({ card }) {
  const pay = card?.lead?.saleState && payState(card.lead.saleState)
  const line = [card?.lead?.stage && dataName(card.lead.stage), card?.responsible].filter(Boolean).join(' · ')
  return (
    <>
      {line && <p className="text-xs text-slate-500 mt-1">{line}</p>}
      {pay?.text && <p className={`inline-block text-xs rounded-lg px-2 py-0.5 mt-1 ${pay.cls}`}>{pay.text}</p>}
    </>
  )
}

function Deal({ card, phone }) {
  const navigate = useNavigate()
  if (!card) return null
  const [key, to] = card.lead ? ['open_deal', `/crm/leads/${card.lead.id}`]
    : card.contact?.seen ? ['open_contact', `/crm/contacts?contact=${card.contact.id}`]
      : !card.contact ? ['make_deal', `/crm?newCall=${phone}`] : []
  return key ? <button type="button" onClick={() => navigate(to)} className="mt-2 ml-12 text-sm font-medium text-blue-600 hover:text-blue-700">{t(`phone.${key}`)}</button> : null
}

const Hang = () => <button type="button" onClick={hangup} aria-label={t('phone.hangup')} title={t('phone.hangup')} className="w-11 h-11 rounded-xl bg-red-600 text-white hover:bg-red-700 flex items-center justify-center shrink-0"><PhoneOff size={18} /></button>
const Tool = ({ icon: Icon, label, on, ...props }) => (
  <button type="button" aria-pressed={!!on} {...props} className="w-[58px] flex flex-col items-center gap-1 text-[11px] leading-tight text-slate-600 disabled:opacity-40">
    <span className={`w-11 h-11 rounded-xl flex items-center justify-center ${on ? 'bg-blue-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'}`}><Icon size={18} /></span>{label}
  </button>
)
const Keys = ({ onKey }) => (
  <div className="grid grid-cols-3 gap-1.5 mt-3">
    {KEYS.map(k => <button key={k} type="button" onClick={() => onKey(k)} className="h-10 rounded-xl bg-slate-100 hover:bg-slate-200 text-base font-medium text-slate-800">{k}</button>)}
  </div>
)

/** Colleagues and whether their phones are free; refreshed while the list is open. */
function Mates({ title, onPick, filter = '' }) {
  const { ext, people } = usePhone()
  const { data, reload } = useLive(() => crm.phone(true), 'mates', ['crm_agent_status'])
  useEffect(() => { const i = setInterval(reload, 4000); return () => clearInterval(i) }, [reload])
  const find = filter.trim().toLowerCase()
  const order = { free: 0, busy: 1, off: 2 }
  const list = (data?.people || people).filter(p => p.ext !== ext && (!find || p.ext.startsWith(find) || p.name.toLowerCase().includes(find)))
    .sort((a, b) => (order[a.state] ?? 2) - (order[b.state] ?? 2) || a.name.localeCompare(b.name, 'ru'))
  if (!list.length) return find ? null : <p className="text-sm text-slate-500 mt-3">{t('phone.nobody')}</p>
  return (
    <div className="mt-3">
      <p className="text-xs font-medium text-slate-500 mb-1">{title}</p>
      <ul className="max-h-48 overflow-y-auto -mx-1">
        {list.map(p => (
          <li key={p.ext}>
            <button type="button" disabled={!!p.state && p.state !== 'free'} onClick={() => onPick(p)} className="w-full flex items-center gap-2 px-2 py-2 rounded-lg text-sm text-left text-slate-700 hover:bg-slate-100 disabled:opacity-50 disabled:hover:bg-transparent">
              <span className={`w-2 h-2 rounded-full shrink-0 ${p.state === 'free' ? 'bg-emerald-500' : p.state === 'busy' ? 'bg-amber-500' : 'bg-slate-400'}`} />
              <span className="flex-1 min-w-0 truncate">{p.name}</span>
              <span className="text-xs text-slate-500">{p.state ? t(`phone.state.${p.state}`) : p.ext}</span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}

function Pad() {
  const [text, setText] = useState('')
  const input = useRef(null)
  const number = text.replace(/\D/g, '')
  const named = /\p{L}/u.test(text)
  const go = () => { if (!named && number.length >= 3) dial(number) }
  return (
    <Box label={t('phone.title')}>
      <form onSubmit={e => { e.preventDefault(); go() }} onKeyDown={e => e.key === 'Escape' && openPad(false)}>
        <div className="flex items-center gap-2">
          <p className="flex-1 text-sm font-semibold text-slate-900">{t('phone.dial')}</p>
          <button type="button" onClick={() => openPad(false)} aria-label={t('crm.close')} className={iconBtn}><X size={16} /></button>
        </div>
        <div className="relative mt-3">
          <input ref={input} autoFocus className={`${inputCls} pr-9 text-base`} value={text} maxLength={30} onChange={e => setText(e.target.value)} placeholder={t('phone.number')} aria-label={t('phone.number')} />
          {text && <button type="button" onClick={() => { setText(s => s.slice(0, -1)); input.current.focus() }} aria-label={t('phone.erase')} className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700"><Delete size={16} /></button>}
        </div>
        {!named && <Keys onKey={k => setText(s => s + k)} />}
        <button type="submit" disabled={named || number.length < 3} className="w-full mt-2 inline-flex items-center justify-center gap-1.5 py-2.5 rounded-xl text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700 disabled:opacity-40"><Phone size={16} /> {t('crm.call')}</button>
      </form>
      {(named || number.length <= 3) && <Mates title={t('phone.mates')} filter={named ? text : number} onPick={p => dial(p.ext)} />}
    </Box>
  )
}

/** «Чем закончился звонок»: the result, a note, when to call again. */
function After({ after }) {
  const card = useCard(after.phone)
  const [outcome, setOutcome] = useState(after.answered ? 'reached' : 'no_answer')
  const [note, setNote] = useState('')
  const [dueAt, setDueAt] = useState(() => toInputTime(quickTimes().find(([k]) => k === 'tomorrow')[1]))
  const [busy, setBusy] = useState(false)
  const save = async (e) => {
    e.preventDefault()
    setBusy(true)
    const body = { outcome, note: note.trim(), ...(outcome === 'callback' && { task: { text: t('crm.task.quick.call'), dueAt: new Date(dueAt).toISOString() } }) }
    for (let i = 0; ; i++) {
      try {
        await crm.callOutcome(after.id, body)
        toast(t('crm.saved'), 'success', 1500)
        return closeAfter()
      } catch (err) {
        // the telephony tells the CRM of the call a second or two later
        if (err.status === 404 && i < 3) { await new Promise(r => setTimeout(r, 1500)); continue }
        toast(err.message, 'error')
        return setBusy(false)
      }
    }
  }
  return (
    <Box label={t('phone.after')} data-testid="phone-after">
      <form onSubmit={save} className="space-y-3">
        <div className="flex items-start gap-2">
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-slate-900">{t('phone.after')}</p>
            <p className="text-xs text-slate-500 truncate">{card?.contact?.name || formatPhone(after.phone)}</p>
          </div>
          <button type="button" onClick={closeAfter} aria-label={t('crm.close')} className={iconBtn}><X size={16} /></button>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {['reached', 'no_answer', 'callback', 'wrong_number'].map(o => (
            <button key={o} type="button" aria-pressed={outcome === o} onClick={() => setOutcome(o)} className={chip(outcome === o)}>{t(`phone.outcome.${o}`)}</button>
          ))}
        </div>
        {outcome === 'callback' && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-1.5">
              {quickTimes().map(([k, d]) => <button key={k} type="button" onClick={() => setDueAt(toInputTime(d))} className={chip(dueAt === toInputTime(d))}>{t(`crm.task.when.${k}`)}</button>)}
            </div>
            <input type="datetime-local" required className={inputCls} value={dueAt} onChange={e => setDueAt(e.target.value)} aria-label={t('crm.task.due')} />
          </div>
        )}
        <textarea rows={2} maxLength={5000} className={inputCls} value={note} onChange={e => setNote(e.target.value)} placeholder={t('phone.note')} aria-label={t('phone.note')} />
        <button type="submit" disabled={busy || (outcome === 'callback' && !dueAt)} className={`${primaryBtn} w-full`}>{t('crm.pay.save')}</button>
      </form>
    </Box>
  )
}
