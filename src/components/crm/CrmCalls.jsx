// «Звонки»: whom to call back, everything missed, every call with its
// recording; what happens on the line right now. The filters live in the
// address. The server decides who sees what — server/src/routes/crm/telephony.js.

import { useState, useEffect, useRef } from 'react'
import { PhoneIncoming, PhoneOutgoing, PhoneMissed, Search, X, Plus, Loader, Pin, PinOff, Headphones, Ear, Users } from 'lucide-react'
import { crm, formatPhone, dataName, payState, secondsText } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useCrm, Spinner, Failed, Stale, CallButton, primaryBtn, quietBtn } from './common'
import { CallRecord } from './ActivityItem'
import { useLive } from './useLive'
import { usePhone, listenIn } from '../../phone/store'

const TABS = ['todo', 'missed', 'all']
const PERIODS = { today: 0, week: 6, month: 29 }
const select = 'h-9 bg-white/70 border border-slate-200 text-sm rounded-xl px-2.5 max-w-[200px] focus:outline-none focus:ring-2 focus:ring-blue-500'
const tashkent = (ms) => new Date(ms + 5 * 3600_000).toISOString().slice(0, 10)
const clock = (iso) => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tashkent' })

export default function CrmCalls({ params, onParams, onOpenLead, onOpenContact, onNewLead, todo }) {
  const { me, can, staff } = useCrm()
  const tab = TABS.includes(params.get('tab')) ? params.get('tab') : 'todo'
  const period = PERIODS[params.get('period')] !== undefined ? params.get('period') : 'week'
  const who = can.assign ? params.get('who') || '' : ''
  const direction = tab === 'all' ? params.get('dir') || '' : ''
  const q = params.get('q') || ''
  const range = { from: tashkent(Date.now() - PERIODS[period] * 86_400_000), to: tashkent(Date.now()) }
  const query = { tab, q, direction, employeeId: who, ...(tab !== 'todo' && range) }
  const key = JSON.stringify(query)
  return (
    <div className="space-y-3" data-testid="calls">
      <div className="flex flex-wrap gap-2 items-center">
        <div className="flex gap-0.5 bg-white/60 border border-slate-200 rounded-xl p-0.5" role="group">
          {TABS.map(id => (
            <button key={id} type="button" aria-pressed={tab === id} onClick={() => onParams({ tab: id })}
              className={`h-8 px-3 text-sm rounded-lg whitespace-nowrap ${tab === id ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-500 hover:text-slate-800'}`}>
              {t(`crm.calls.tab.${id}`)}{id === 'todo' && todo > 0 && <span className="ml-1.5 text-xs">{todo}</span>}
            </button>
          ))}
        </div>
        {tab !== 'todo' && (
          <select value={period} onChange={e => onParams({ period: e.target.value })} aria-label={t('crm.calls.period')} className={select}>
            {Object.keys(PERIODS).map(p => <option key={p} value={p}>{t(`crm.calls.period.${p}`)}</option>)}
          </select>
        )}
        {tab === 'all' && (
          <select value={direction} onChange={e => onParams({ dir: e.target.value })} aria-label={t('crm.calls.direction')} className={select}>
            {['', 'in', 'out'].map(d => <option key={d} value={d}>{t(`crm.calls.direction.${d || 'any'}`)}</option>)}
          </select>
        )}
        {can.assign && (
          <select value={who} onChange={e => onParams({ who: e.target.value })} aria-label={t('crm.today.whose')} className={select}>
            <option value="">{t('crm.today.all')}</option>
            {me && <option value={me}>{t('crm.calls.mine')}</option>}
            {staff.filter(e => e._docId !== me).map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
          </select>
        )}
        <SearchBox key={tab} value={q} onChange={v => onParams({ q: v })} />
      </div>
      <LiveCalls {...{ onOpenLead, onOpenContact }} />
      {tab !== 'todo' && <Summary range={range} who={who} />}
      <CallList key={key} query={query} listKey={key} {...{ tab, onOpenLead, onOpenContact, onNewLead }} />
    </div>
  )
}

function SearchBox({ value, onChange }) {
  const [text, setText] = useState(value)
  const latest = useRef(onChange)
  latest.current = onChange
  useEffect(() => {
    if (text === value) return
    const timer = setTimeout(() => latest.current(text.trim()), 350)
    return () => clearTimeout(timer)
  }, [text]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <label className="relative flex-1 min-w-[180px] max-w-xs">
      <Search size={15} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
      <input value={text} onChange={e => setText(e.target.value)} placeholder={t('crm.calls.search')} aria-label={t('crm.calls.search')}
        className="w-full h-9 pl-8 pr-8 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
      {text && <button type="button" onClick={() => setText('')} aria-label={t('crm.clear')} className="absolute right-1 top-1/2 -translate-y-1/2 p-1.5 text-slate-400 hover:text-slate-700"><X size={14} /></button>}
    </label>
  )
}

const MODES = [['listen', Headphones], ['whisper', Ear], ['join', Users]]

/** Calls going on now. Nothing is shown while OnlinePBX sends no events. Heads may listen in by the school's own telephony. */
function LiveCalls({ onOpenLead, onOpenContact }) {
  const { me, people } = useCrm()
  const { listens, call: mine } = usePhone()
  const listen = async (c, mode) => {
    try { listenIn((await crm.listen(c.id, mode)).dial, mode, [people[c.employeeId]?.name, c.contact?.name || formatPhone(c.phone)].filter(Boolean).join(' — ')) } catch (err) { toast(err.message, 'error') }
  }
  const { data } = useLive(() => crm.liveCalls(), 'live', ['crm_calls'])
  if (!data?.length) return null
  return (
    <section className="glass-card rounded-2xl px-4 py-3" data-testid="calls-live">
      <h3 className="text-xs font-semibold text-emerald-700 mb-1">{t('crm.calls.now')} · {data.length}</h3>
      <ul className="divide-y divide-slate-100">
        {data.map(c => (
          <li key={c.id} className="flex flex-wrap sm:flex-nowrap items-center gap-x-3 gap-y-1.5 py-2 text-sm">
            <span className={`w-2 h-2 rounded-full shrink-0 ${c.status === 'talking' ? 'bg-emerald-500' : 'bg-amber-500 animate-pulse'}`} />
            <span className="flex-1 min-w-0 truncate"><Who call={c} {...{ onOpenLead, onOpenContact }} /></span>
            <span className="text-slate-500 text-xs text-right">{t(`crm.calls.live.${c.status}_${c.direction}`)}{people[c.employeeId]?.name ? ` · ${people[c.employeeId].name}` : ''}</span>
            {listens && c.own && c.status === 'talking' && c.employeeId !== me && (
              <span className="flex gap-1 max-sm:w-full max-sm:pl-5">
                {MODES.map(([mode, Icon]) => (
                  <button key={mode} type="button" disabled={!!mine} onClick={() => listen(c, mode)} title={t(`phone.mode.${mode}_text`)}
                    className="btn inline-flex items-center gap-1 rounded-lg text-xs px-2 py-1.5 bg-white/70 border border-slate-200 text-slate-700 hover:bg-white disabled:opacity-40"><Icon size={13} /> {t(`phone.mode.${mode}_do`)}</button>
                ))}
              </span>
            )}
          </li>
        ))}
      </ul>
    </section>
  )
}

function Summary({ range, who }) {
  const { data: s } = useLive(() => crm.callSummary({ ...range, employeeId: who }), `${range.from}:${range.to}:${who}`, ['crm_calls'], { delay: 3000 })
  if (!s) return null
  const cells = [
    ['incoming', s.incoming, s.missed ? t('crm.calls.sum.missed', { n: s.missed }) : null],
    ['in_time', s.missed ? `${Math.round(s.inTime / s.missed * 100)}%` : '—', s.missed ? t('crm.calls.sum.of', { n: s.inTime, all: s.missed }) : null],
    ['outgoing', s.outgoing, s.outgoing ? t('crm.calls.sum.reached', { n: Math.round(s.reached / s.outgoing * 100) }) : null],
    ['talk', secondsText(s.talkSec), null],
  ]
  return (
    <dl className="grid grid-cols-2 lg:grid-cols-4 gap-2" data-testid="calls-summary">
      {cells.map(([id, value, hint]) => (
        <div key={id} className="glass-card rounded-2xl px-4 py-3">
          <dt className="text-xs text-slate-500">{t(`crm.calls.sum.${id}`, { n: s.norm })}</dt>
          <dd className="text-lg font-semibold text-slate-900 mt-0.5">{value}{hint && <span className="ml-2 text-xs font-normal text-slate-500">{hint}</span>}</dd>
        </div>
      ))}
    </dl>
  )
}

function CallList({ query, listKey, tab, onOpenLead, onOpenContact, onNewLead }) {
  const { data, error, reload } = useLive(() => crm.calls(query), listKey, ['crm_calls'], { delay: 800 })
  const [more, setMore] = useState({ items: [], next: undefined }) // the pages after the first
  const [loading, setLoading] = useState(false)
  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  const seen = new Set(data.items.map(c => c.id))
  const items = [...data.items, ...more.items.filter(c => !seen.has(c.id))]
  const next = more.next === undefined ? data.next : more.next
  const loadMore = async () => {
    setLoading(true)
    try {
      const page = await crm.calls({ ...query, before: next })
      setMore(m => ({ items: [...m.items, ...page.items], next: page.next }))
    } catch (err) { toast(err.message, 'error') }
    setLoading(false)
  }
  const days = []
  for (const c of items) {
    const day = tashkent(Date.parse(c.at))
    if (days.at(-1)?.day !== day) days.push({ day, items: [] })
    days.at(-1).items.push(c)
  }
  return (
    <>
      <Stale error={error} onRetry={reload} />
      {items.length === 0 && <div className="glass-card rounded-2xl p-10 text-center text-sm text-slate-500">{t(query.q ? 'crm.calls.not_found' : `crm.calls.none.${tab}`)}</div>}
      {days.map(d => (
        <section key={d.day} className="glass-card rounded-2xl px-4 py-3">
          <h3 className="text-xs font-semibold text-slate-500 mb-1">{dayTitle(d.day)}</h3>
          <ul className="divide-y divide-slate-100">{d.items.map(c => <CallRow key={c.id} call={c} {...{ onOpenLead, onOpenContact, onNewLead }} />)}</ul>
        </section>
      ))}
      {next && <div className="text-center"><button type="button" onClick={loadMore} disabled={loading} className={quietBtn}>{loading && <Loader size={14} className="animate-spin" />} {t('crm.more')}</button></div>}
    </>
  )
}

function dayTitle(day) {
  if (day === tashkent(Date.now())) return t('crm.calls.today')
  if (day === tashkent(Date.now() - 86_400_000)) return t('crm.calls.yesterday')
  return day.split('-').reverse().join('.')
}

/** The client: their deal, else their card, else a bare number. */
function Who({ call: c, onOpenLead, onOpenContact }) {
  const name = c.contact?.name || formatPhone(c.phone) || t('crm.calls.hidden')
  const open = c.lead ? () => onOpenLead(c.lead.id) : c.contact ? () => onOpenContact(c.contact.id) : null
  return open ? <button type="button" onClick={open} className="font-medium text-blue-700 hover:underline text-left [overflow-wrap:anywhere]">{name}</button>
    : <span className="font-medium text-slate-800">{name}</span>
}

/** A pinned recording outlives the time the school keeps the others for. */
function PinRecord({ call }) {
  const [pinned, setPinned] = useState(call.pinned)
  const [busy, setBusy] = useState(false)
  useEffect(() => setPinned(call.pinned), [call.pinned])
  const toggle = async () => {
    setBusy(true)
    try { setPinned((await crm.pinCall(call.id, !pinned)).pinned) } catch (err) { toast(err.message, 'error') }
    setBusy(false)
  }
  return (
    <button type="button" aria-pressed={pinned} disabled={busy} onClick={toggle} title={t('phone.pin_text')} className={`mt-1 text-xs flex items-center gap-1 disabled:opacity-50 ${pinned ? 'text-amber-700' : 'text-slate-500 hover:text-slate-700'}`}>
      {pinned ? <PinOff size={12} /> : <Pin size={12} />} {t(pinned ? 'phone.unpin' : 'phone.pin')}
    </button>
  )
}

function CallRow({ call: c, onOpenLead, onOpenContact, onNewLead }) {
  const { people, can, isHead, isOwner } = useCrm()
  const missed = c.direction === 'in' && c.status === 'unanswered'
  const [Icon, color] = missed ? [PhoneMissed, 'bg-red-100 text-red-600'] : c.direction === 'in' ? [PhoneIncoming, 'bg-sky-100 text-sky-600'] : [PhoneOutgoing, 'bg-sky-100 text-sky-600']
  const what = missed ? t(c.times ? 'crm.calls.missed_times' : 'crm.act.missed', { n: c.times })
    : c.status === 'unanswered' ? t('crm.act.not_reached') : `${t(c.direction === 'in' ? 'crm.act.call_in' : 'crm.act.call_out')} · ${secondsText(c.talkSec)}`
  const facts = [c.voicemail && t('phone.voicemail'), c.outcome && !(missed || (c.outcome === 'reached' && c.status === 'answered')) && t(`phone.outcome.${c.outcome}`)].filter(Boolean)
  const person = people[c.employeeId]?.name || (missed && people[c.lead?.responsibleId]?.name)
  return (
    <li className="py-2.5 flex flex-wrap md:flex-nowrap items-start gap-x-3 gap-y-2" data-call={c.id}>
      <div className={`w-8 h-8 rounded-lg flex items-center justify-center shrink-0 ${color}`}><Icon size={15} /></div>
      <div className="flex-1 min-w-0 basis-52">
        <p className="text-sm"><Who call={c} {...{ onOpenLead, onOpenContact }} />{c.contact?.name && c.phone && <span className="text-slate-500 whitespace-nowrap"> · {formatPhone(c.phone)}</span>}</p>
        <p className="text-xs text-slate-500 mt-0.5">{clock(c.at)} · {what}{facts.map(f => ` · ${f}`)}{person ? ` · ${person}` : ''}</p>
        {missed && c.back && <p className={`text-xs mt-0.5 ${c.back.reached ? 'text-emerald-700' : 'text-amber-700'}`}>{backText(c, people)}</p>}
        {c.hasRecord && (
          <div className="flex flex-wrap items-center gap-x-4">
            <CallRecord load={() => crm.callSound(c.id)} />
            {c.own && (isHead || isOwner ? <PinRecord call={c} /> : c.pinned && <span className="mt-1 text-xs text-slate-500">{t('phone.pinned')}</span>)}
          </div>
        )}
      </div>
      <div className="flex gap-1.5 max-md:w-full">
        {!c.contact && c.phone && can.write && (
          <button type="button" onClick={() => onNewLead({ phone: `+${c.phone}`, source: 'call' })} className="btn inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium px-2.5 py-2 max-md:flex-1 bg-white/70 border border-slate-200 text-slate-700 hover:bg-white">
            <Plus size={14} /> {t('crm.calls.make_deal')}
          </button>
        )}
        <CallButton contact={{ phones: c.phone ? [c.phone] : [] }} />
      </div>
    </li>
  )
}

function backText(c, people) {
  const after = secondsText((Date.parse(c.back.at) - Date.parse(c.at)) / 1000)
  if (c.back.byClient) return t('crm.calls.back.client', { after })
  const name = people[c.back.employeeId]?.name
  return `${t(c.back.reached ? 'crm.calls.back.reached' : 'crm.calls.back.tried', { after })}${name ? ` · ${name}` : ''}`
}

/** A card over any CRM screen while my extension rings. */
export function IncomingCall({ onOpenLead, onNewLead, skipOwn }) {
  const { me, people, allStages, can } = useCrm()
  const [closed, setClosed] = useState(null)
  const { data, reload } = useLive(() => crm.liveCalls(), 'incoming', ['crm_calls'], { delay: 50 })
  const c = data?.find(x => x.direction === 'in' && x.status === 'ringing' && x.employeeId === me && x.id !== closed && !(skipOwn && x.own))
  useEffect(() => { // an end that never came
    if (!c) return
    const timer = setInterval(reload, 20_000)
    return () => clearInterval(timer)
  }, [c?.id, reload]) // eslint-disable-line react-hooks/exhaustive-deps
  if (!c) return null
  const pay = c.lead?.saleState && payState(c.lead.saleState)
  const owner = people[c.lead?.responsibleId]?.name
  return (
    <div role="alert" data-testid="incoming" className="crm fixed z-[70] right-4 left-4 sm:left-auto bottom-20 md:bottom-6 sm:w-80 rounded-2xl bg-white shadow-xl border border-slate-200 p-4">
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0 animate-pulse"><PhoneIncoming size={17} /></div>
        <div className="flex-1 min-w-0">
          <p className="text-xs text-slate-500">{t('crm.calls.ringing')}</p>
          <p className="text-sm font-semibold text-slate-900 [overflow-wrap:anywhere]">{c.contact?.name || t('crm.calls.new_client')}</p>
          <p className="text-sm text-slate-600">{formatPhone(c.phone)}</p>
          {c.lead && <p className="text-xs text-slate-500 mt-1">{dataName(allStages[c.lead.stageId]?.name)}{owner ? ` · ${owner}` : ''}</p>}
          {pay?.text && <p className={`inline-block text-xs rounded-lg px-2 py-0.5 mt-1 ${pay.cls}`}>{pay.text}</p>}
        </div>
        <button type="button" onClick={() => setClosed(c.id)} aria-label={t('crm.close')} className="p-1.5 -m-1 text-slate-400 hover:text-slate-700"><X size={16} /></button>
      </div>
      {(c.lead || (!c.contact && can.write)) && (
        <button type="button" className={`${primaryBtn} w-full mt-3`}
          onClick={() => { setClosed(c.id); if (c.lead) onOpenLead(c.lead.id); else onNewLead({ phone: `+${c.phone}`, source: 'call' }) }}>
          {t(c.lead ? 'crm.calls.open_deal' : 'crm.calls.make_deal')}
        </button>
      )}
    </div>
  )
}
