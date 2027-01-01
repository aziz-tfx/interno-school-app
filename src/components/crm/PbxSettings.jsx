// CRM settings → «Своя АТС» (the owner): connecting the server from pbx/,
// numbers and hours, who has which extension, the limits on spending and what
// callers hear. Checked by shared/pbxConfig.js, here and on the server.

import { useState, useEffect } from 'react'
import { CheckCircle, AlertTriangle, Copy, Loader, Plus, Trash2, Upload, Play, RotateCw } from 'lucide-react'
import { crm, formatDateTime, formatDay, formatPhone, formatSum, ago } from '../../backend/crm'
import { SOUND_SLOTS } from '../../utils/pbxConfig'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useCrm, Failed, Spinner, inputCls, primaryBtn, quietBtn } from './common'
import { LINE_EVENT } from './LineToggle'
import { useLive } from './useLive'

const small = 'px-2.5 py-1.5 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
const Block = ({ title, text, children, ...props }) => (
  <section className="rounded-2xl bg-white/60 border border-slate-100 p-4" {...props}>
    <h3 className="text-sm font-semibold text-slate-900">{title}</h3>
    {text && <p className="text-sm text-slate-500 mt-0.5">{text}</p>}
    <div className="mt-3 space-y-3">{children}</div>
  </section>
)
const Fact = ({ ok, children }) => (
  <p className="flex items-start gap-2 text-sm text-slate-700">
    {ok ? <CheckCircle size={16} className="text-emerald-600 shrink-0 mt-0.5" /> : <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />}
    <span className="min-w-0">{children}</span>
  </p>
)
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export default function PbxSettings({ settings, onSettings }) {
  const { data, error, reload, setData } = useLive(() => crm.pbxSetup(), 'pbx', ['crm_pbx'])
  const [health, setHealth] = useState(null)
  const connected = data?.connected
  const check = async () => {
    setHealth(null)
    try { setHealth(await crm.pbxHealth()) } catch (err) { setHealth({ ok: false, error: err.message }) }
  }
  useEffect(() => { if (connected) check() }, [connected, data?.url])
  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  const save = async (patch) => {
    try {
      const { config } = await crm.savePbx(patch)
      setData(d => ({ ...d, config }))
      toast(t('crm.saved'), 'success', 1500)
      return true
    } catch (err) { toast(err.message, 'error'); return false }
  }
  const { config: c } = data
  return (
    <div className="space-y-4" data-testid="pbx-settings">
      <Connection {...{ data, health, check, reload, settings, onSettings }} />
      {connected && (
        <>
          <Numbers key={`n${JSON.stringify([c.numbers, c.main])}`} c={c} save={save} />
          <People key={`p${JSON.stringify([c.people, c.duty, c.numbers])}`} c={c} staff={data.staff} save={save} />
          <Limits key={`l${JSON.stringify([c.limits, c.allow])}`} c={c} usage={health?.usage} save={save} />
          <Order key={`o${JSON.stringify(c)}`} c={c} save={save} />
          <Sounds sounds={health?.sounds} onChanged={sounds => setHealth(h => ({ ...h, sounds }))} />
        </>
      )}
    </div>
  )
}

/** Buttons under a section, there only when something has been changed. */
function Actions({ changed, onCancel, onSave }) {
  const [busy, setBusy] = useState(false)
  if (!changed) return null
  return (
    <div className="flex justify-end gap-2">
      <button type="button" onClick={onCancel} className="px-3 py-2 text-sm rounded-xl text-slate-600 hover:bg-white">{t('crm.cancel')}</button>
      <button type="button" disabled={busy} onClick={async () => { setBusy(true); await onSave(); setBusy(false) }} className={primaryBtn}>{t('crm.pay.save')}</button>
    </div>
  )
}

function Connection({ data, health, check, reload, settings, onSettings }) {
  const [url, setUrl] = useState('')
  const [code, setCode] = useState(null)
  const [again, setAgain] = useState(false)
  const [busy, setBusy] = useState(false)
  const rule = settings?.automation?.own_pbx
  const act = async (fn) => {
    setBusy(true)
    try { await fn() } catch (err) { toast(err.message, 'error') }
    setBusy(false)
  }
  const connect = (e) => {
    e.preventDefault()
    if (data.connected && !window.confirm(t('crm.pbx.again_ask'))) return
    act(async () => { setCode((await crm.connectPbx(url)).code); setAgain(false); await reload() })
  }
  const toggle = () => act(async () => {
    const next = await crm.updateRule('own_pbx', { enabled: !rule.enabled })
    onSettings(s => ({ ...s, automation: { ...s.automation, own_pbx: next } }))
    window.dispatchEvent(new Event(LINE_EVENT))
  })
  const forget = () => { if (window.confirm(t('crm.pbx.forget_ask'))) act(async () => { await crm.forgetPbx(); setCode(null); await reload() }) }
  const copy = () => navigator.clipboard.writeText(code).then(() => toast(t('crm.copied'), 'success', 1500), () => toast(t('crm.pbx.copy_failed'), 'error'))
  return (
    <Block title={t('crm.pbx.server')} text={t('crm.pbx.server_text')}>
      {data.connected && (
        <label className="flex items-start gap-3 cursor-pointer">
          <input type="checkbox" className="mt-1 w-4 h-4 shrink-0" checked={!!rule?.enabled} disabled={busy} onChange={toggle} />
          <span><span className="block text-sm font-semibold text-slate-800">{t('crm.auto.own_pbx')}</span><span className="block text-sm text-slate-500">{t('crm.auto.own_pbx_text')}</span></span>
        </label>
      )}
      {data.connected && !code && <Health {...{ data, health }} />}
      {(!data.connected || again) && !code && (
        <form onSubmit={connect} className="space-y-2">
          <label className="block text-xs text-slate-500">{t('crm.pbx.address')}
            <input className={`${inputCls} mt-1`} value={url} onChange={e => setUrl(e.target.value)} placeholder="pbx.example.uz" autoCapitalize="none" spellCheck={false} required />
          </label>
          <div className="flex gap-2">
            <button type="submit" disabled={busy || url.trim().length < 3} className={primaryBtn}>{t('crm.pbx.get_code')}</button>
            {again && <button type="button" onClick={() => setAgain(false)} className={quietBtn}>{t('crm.cancel')}</button>}
          </div>
        </form>
      )}
      {code && (
        <div className="rounded-xl bg-white/60 border border-slate-200 p-3 space-y-2" data-testid="pbx-code">
          <p className="text-sm text-slate-700">{t('crm.pbx.code_text')}</p>
          <div className="flex gap-2">
            <input readOnly value={code} onFocus={e => e.target.select()} aria-label={t('crm.pbx.code')} className="flex-1 min-w-0 px-3 py-2 bg-white/70 border border-slate-200 rounded-xl text-xs font-mono text-slate-700" />
            <button type="button" onClick={copy} className={quietBtn}><Copy size={14} /> <span className="max-sm:hidden">{t('crm.copy')}</span></button>
          </div>
          <p className="text-xs text-slate-500">{t('crm.pbx.code_secret')}</p>
          <button type="button" onClick={() => { setCode(null); check() }} className={quietBtn}>{t('crm.pbx.code_done')}</button>
        </div>
      )}
      {data.connected && !code && !again && (
        <div className="flex flex-wrap gap-2">
          <button type="button" onClick={check} className={quietBtn}><RotateCw size={14} /> {t('crm.pbx.check')}</button>
          <button type="button" onClick={() => { setUrl(data.url.replace(/^https:\/\//, '')); setAgain(true) }} className={quietBtn}>{t('crm.pbx.again')}</button>
          {!rule?.enabled && <button type="button" onClick={forget} disabled={busy} className={quietBtn}>{t('crm.pbx.forget')}</button>}
        </div>
      )}
    </Block>
  )
}

function Health({ data, health: h }) {
  if (!h) return <p className="flex items-center gap-2 text-sm text-slate-500"><Loader size={14} className="animate-spin" /> {t('crm.pbx.checking')}</p>
  if (!data.readable) return <Fact>{t('crm.pbx.unreadable')}</Fact>
  if (!h.ok) return <Fact>{h.error}. {data.seenAt ? t('crm.pbx.seen', { ago: ago(data.seenAt) }) : t('crm.pbx.never_seen')}</Fact>
  const used = h.disk?.usedPct ?? 0
  return (
    <div className="space-y-1.5">
      <Fact ok={h.asterisk}>{t(h.asterisk ? 'crm.pbx.ok' : 'crm.pbx.asterisk_down', { url: data.url.replace(/^https:\/\//, '') })}</Fact>
      <Fact ok={h.trunk === 'ok'}>{t(`crm.pbx.trunk.${h.trunk}`)}</Fact>
      <Fact ok={h.phones > 0}>{t('crm.pbx.phones', { n: h.phones, calls: h.calls })}</Fact>
      <Fact ok={used < 85}>{t('crm.pbx.disk', { n: used })}</Fact>
      {h.waitingEvents > 0 && <Fact>{t('crm.pbx.waiting', { n: h.waitingEvents })}</Fact>}
      {!data.accessOn && <Fact>{t('crm.calls.setup.no_access')}</Fact>}
    </div>
  )
}

const DAYS = [1, 2, 3, 4, 5, 6, 7]
function Numbers({ c, save }) {
  const { branches, branchName, settings } = useCrm()
  const first = () => ({ numbers: c.numbers.map(n => ({ ...n, number: formatPhone(n.number) })), main: c.main })
  const [v, setV] = useState(first)
  const set = (i, patch) => setV(s => ({ ...s, numbers: s.numbers.map((n, j) => (j === i ? { ...n, ...patch } : n)) }))
  const digits = (n) => n.replace(/\D/g, '')
  return (
    <Block title={t('crm.pbx.numbers')} text={t('crm.pbx.numbers_text')} data-testid="pbx-numbers">
      {v.numbers.map((n, i) => (
        <div key={i} className="rounded-xl border border-slate-200 bg-white/50 p-3 space-y-2">
          <div className="flex flex-wrap gap-2 items-center">
            <input className={`${small} flex-1 min-w-[170px]`} value={n.number} inputMode="tel" placeholder="+998 71 123 45 67" aria-label={t('crm.pbx.number')} onChange={e => set(i, { number: e.target.value })} />
            <select className={`${small} flex-1 min-w-[140px]`} value={n.branchId || ''} aria-label={t('crm.pbx.branch')} onChange={e => set(i, { branchId: e.target.value || null })}>
              <option value="">{t('crm.pbx.all_branches')}</option>
              {branches.map(b => <option key={b.id} value={b.id}>{branchName(b.id)}</option>)}
            </select>
            <button type="button" aria-label={t('crm.pbx.remove')} title={t('crm.pbx.remove')} onClick={() => setV(s => ({ ...s, numbers: s.numbers.filter((_, j) => j !== i) }))} className="p-2 text-slate-400 hover:text-red-600"><Trash2 size={16} /></button>
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1 text-sm text-slate-600">
            {v.numbers.length > 1 && <label className="flex items-center gap-2 cursor-pointer"><input type="radio" name="pbx-main" checked={digits(n.number) === v.main} onChange={() => setV(s => ({ ...s, main: digits(n.number) }))} /> {t('crm.pbx.main')}</label>}
            <label className="flex items-center gap-2 cursor-pointer"><input type="checkbox" className="w-4 h-4" checked={!!n.hours} onChange={e => set(i, { hours: e.target.checked ? { days: settings.workHours?.days || {} } : null })} /> {t('crm.pbx.own_hours')}</label>
          </div>
          {n.hours && (
            <ul className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1">
              {DAYS.map(d => {
                const day = n.hours.days[d]
                const put = (x) => { const days = { ...n.hours.days }; if (x) days[d] = { start: '09:00', end: '18:00', ...day, ...x }; else delete days[d]; set(i, { hours: { days } }) }
                return (
                  <li key={d} className="flex items-center gap-2 min-h-[34px]">
                    <label className="w-12 sm:w-16 shrink-0 flex items-center gap-2 text-sm text-slate-700 cursor-pointer"><input type="checkbox" className="w-4 h-4" checked={!!day} onChange={e => put(e.target.checked ? {} : null)} /> {t(`crm.day.${d}`)}</label>
                    {day ? ['start', 'end'].map(k => <input key={k} type="time" className={`${small} max-sm:flex-1 max-sm:min-w-0`} value={day[k]} aria-label={`${t(`crm.day.${d}`)}: ${t(k === 'start' ? 'crm.auto.from' : 'crm.auto.to')}`} onChange={e => e.target.value && put({ [k]: e.target.value })} />)
                      : <span className="text-sm text-slate-400">{t('crm.auto.day_off')}</span>}
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ))}
      <button type="button" onClick={() => setV(s => ({ ...s, numbers: [...s.numbers, { number: '', branchId: null, hours: null }] }))} className={quietBtn}><Plus size={14} /> {t('crm.pbx.add_number')}</button>
      <Actions changed={!same(v, first())} onCancel={() => setV(first())} onSave={() => save(v)} />
    </Block>
  )
}

function People({ c, staff, save }) {
  const { branchName } = useCrm()
  const first = () => ({ people: Object.fromEntries(Object.entries(c.people).map(([id, p]) => [id, { ext: p.ext, mobile: formatPhone(p.mobile) || '' }])), duty: c.duty })
  const [v, setV] = useState(first)
  const set = (id, patch) => setV(s => ({ ...s, people: { ...s.people, [id]: { ext: '', mobile: '', ...s.people[id], ...patch } } }))
  const freeExt = () => { const used = new Set(Object.values(v.people).map(p => p.ext)); for (let n = 201; n < 500; n++) if (!used.has(String(n))) return String(n); return '' }
  const withPhone = staff.filter(e => v.people[e.id]?.ext)
  // somebody removed from the school keeps their line here until it is saved
  const body = () => ({ people: Object.fromEntries(Object.entries(v.people).filter(([, p]) => p.ext)), duty: v.duty })
  const queues = ['all', ...new Set(c.numbers.map(n => n.branchId).filter(Boolean))]
  return (
    <Block title={t('crm.pbx.people')} text={t('crm.pbx.people_text')} data-testid="pbx-people">
      <ul className="divide-y divide-slate-100">
        {staff.map(e => {
          const p = v.people[e.id]
          return (
            <li key={e.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 py-2">
              <label className="flex-1 min-w-[180px] flex items-center gap-2 text-sm text-slate-700 cursor-pointer">
                <input type="checkbox" className="w-4 h-4 shrink-0" checked={!!p?.ext} onChange={ev => (ev.target.checked ? set(e.id, { ext: freeExt() }) : setV(s => { const people = { ...s.people }; delete people[e.id]; return { people, duty: Object.fromEntries(Object.entries(s.duty).filter(([, id]) => id !== e.id)) } }))} />
                <span className="truncate">{e.name}{e.branch && e.branch !== 'all' && <span className="text-slate-500"> · {branchName(e.branch) || e.branch}</span>}</span>
              </label>
              {p && (
                <span className="flex gap-2 max-sm:w-full max-sm:pl-6">
                  <input className={`${small} w-16 text-center`} inputMode="numeric" maxLength={3} value={p.ext} aria-label={`${e.name}: ${t('crm.pbx.ext')}`} onChange={ev => set(e.id, { ext: ev.target.value.replace(/\D/g, '') })} />
                  <input className={`${small} w-44 max-sm:flex-1 max-sm:min-w-0`} inputMode="tel" value={p.mobile} placeholder={t('crm.pbx.mobile')} aria-label={`${e.name}: ${t('crm.pbx.mobile')}`} onChange={ev => set(e.id, { mobile: ev.target.value })} />
                </span>
              )}
            </li>
          )
        })}
      </ul>
      <div className="space-y-2">
        <p className="text-sm font-medium text-slate-700">{t('crm.pbx.duty')}</p>
        <p className="text-xs text-slate-500">{t('crm.pbx.duty_text')}</p>
        {queues.map(q => (
          <label key={q} className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
            <span className="w-40 truncate">{q === 'all' ? t('crm.pbx.all_branches') : branchName(q)}</span>
            <select className={`${small} flex-1 min-w-[160px] max-w-xs`} value={v.duty[q] || ''} onChange={e => setV(s => ({ ...s, duty: { ...s.duty, [q]: e.target.value } }))}>
              <option value="">{t('crm.pbx.nobody')}</option>
              {withPhone.map(e => <option key={e.id} value={e.id} disabled={!v.people[e.id].mobile}>{e.name}{v.people[e.id].mobile ? '' : ` — ${t('crm.pbx.no_mobile')}`}</option>)}
            </select>
          </label>
        ))}
      </div>
      <Actions changed={!same(v, first())} onCancel={() => setV(first())} onSave={() => save(body())} />
    </Block>
  )
}

const Num = ({ label, value, onChange, unit }) => (
  <label className="flex items-center gap-2 text-sm text-slate-600">{label}
    <input inputMode="numeric" className={`${small} w-24 text-center`} value={value ? value.toLocaleString('ru-RU') : value === 0 ? '0' : ''} onChange={e => onChange(Number(e.target.value.replace(/\D/g, '').slice(0, 9)))} />{unit}
  </label>
)

function Limits({ c, usage, save }) {
  const first = () => ({ limits: c.limits, allow: c.allow.join(', ') })
  const [v, setV] = useState(first)
  const set = (k) => (n) => setV(s => ({ ...s, limits: { ...s.limits, [k]: n } }))
  return (
    <Block title={t('crm.pbx.limits')} text={t('crm.pbx.limits_text')} data-testid="pbx-limits">
      <div className="flex flex-wrap gap-x-6 gap-y-2.5">
        <Num label={t('crm.pbx.minutes')} value={v.limits.minutes} onChange={set('minutes')} />
        <Num label={t('crm.pbx.price')} value={v.limits.price} onChange={set('price')} />
        <Num label={t('crm.pbx.cost')} value={v.limits.cost} onChange={set('cost')} />
      </div>
      {usage && <p className="text-sm text-slate-600">{t('crm.pbx.used', { n: usage.minutes })}{usage.cost != null && ` · ${formatSum(usage.cost)}`}</p>}
      <label className="block text-sm text-slate-600">{t('crm.pbx.allow')}
        <input className={`${inputCls} mt-1`} value={v.allow} placeholder="7495*, 77071234567" onChange={e => setV(s => ({ ...s, allow: e.target.value }))} />
        <span className="block text-xs text-slate-500 mt-1">{t('crm.pbx.allow_text')}</span>
      </label>
      <Actions changed={!same(v, first())} onCancel={() => setV(first())} onSave={() => save({ limits: v.limits, allow: v.allow.split(/[,;\n]/).map(s => s.trim()).filter(Boolean) })} />
    </Block>
  )
}

const TIMES = ['firstSec', 'queueSec', 'mobileSec', 'keepMonths']
const TICKS = ['record', 'autoLeads']
function Order({ c, save }) {
  const first = () => Object.fromEntries([...TIMES, ...TICKS, 'holidays'].map(k => [k, c[k]]))
  const [v, setV] = useState(first)
  const [day, setDay] = useState('')
  const set = (patch) => setV(s => ({ ...s, ...patch }))
  return (
    <Block title={t('crm.pbx.order')} text={t('crm.pbx.order_text')} data-testid="pbx-order">
      <div className="flex flex-wrap gap-x-6 gap-y-2.5">{TIMES.map(k => <Num key={k} label={t(`crm.pbx.${k}`)} value={v[k]} onChange={n => set({ [k]: n })} />)}</div>
      {TICKS.map(k => <label key={k} className="flex items-start gap-2 text-sm text-slate-600 cursor-pointer"><input type="checkbox" className="w-4 h-4 mt-0.5 shrink-0" checked={v[k]} onChange={e => set({ [k]: e.target.checked })} /> {t(`crm.pbx.${k}`)}</label>)}
      <div>
        <p className="text-sm text-slate-600">{t('crm.pbx.holidays')}</p>
        <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
          {v.holidays.map(d => (
            <span key={d} className="inline-flex items-center gap-1 rounded-lg bg-slate-100 text-slate-700 text-xs pl-2.5 pr-1 py-1">{formatDay(d, true)} {d.slice(0, 4)}
              <button type="button" aria-label={`${t('crm.pbx.remove')}: ${d}`} onClick={() => set({ holidays: v.holidays.filter(x => x !== d) })} className="p-1 text-slate-400 hover:text-red-600"><Trash2 size={12} /></button>
            </span>
          ))}
          <input type="date" className={small} value={day} aria-label={t('crm.pbx.holidays')} onChange={e => setDay(e.target.value)} />
          <button type="button" disabled={!day} onClick={() => { set({ holidays: [...new Set([...v.holidays, day])].sort() }); setDay('') }} className={quietBtn}><Plus size={14} /> {t('crm.pbx.add')}</button>
        </div>
      </div>
      <Actions changed={!same(v, first())} onCancel={() => setV(first())} onSave={() => save(v)} />
    </Block>
  )
}

function Sounds({ sounds, onChanged }) {
  const [busy, setBusy] = useState(null)
  const [playing, setPlaying] = useState(null) // { slot, url }
  useEffect(() => () => { if (playing) URL.revokeObjectURL(playing.url) }, [playing])
  const act = async (slot, fn) => {
    setBusy(slot)
    try { await fn() } catch (err) { toast(err.message, 'error') }
    setBusy(null)
  }
  if (!sounds) return null // the server doesn't answer: said above
  return (
    <Block title={t('crm.pbx.sounds')} text={t('crm.pbx.sounds_text')} data-testid="pbx-sounds">
      <ul className="divide-y divide-slate-100">
        {SOUND_SLOTS.map(slot => {
          const s = sounds[slot]
          return (
            <li key={slot} className="py-2.5 flex flex-wrap items-center gap-x-3 gap-y-2">
              <div className="flex-1 min-w-[200px]">
                <p className="text-sm text-slate-800">{t(`crm.pbx.sound.${slot}`)}</p>
                <p className="text-xs text-slate-500">{s ? t('crm.pbx.sound_on', { sec: s.sec, at: formatDateTime(s.at) }) : t(slot === 'hold' ? 'crm.pbx.sound_default' : 'crm.pbx.sound_none')}</p>
                {playing?.slot === slot && <audio controls autoPlay src={playing.url} className="mt-1 h-8 w-full max-w-xs" />}
              </div>
              <div className="flex gap-1.5">
                {busy === slot && <Loader size={16} className="animate-spin text-slate-400 self-center" />}
                {s && <button type="button" disabled={!!busy} onClick={() => act(slot, async () => setPlaying({ slot, url: (await crm.pbxSound(slot)).url }))} className={quietBtn} aria-label={t('crm.pbx.play')} title={t('crm.pbx.play')}><Play size={14} /></button>}
                <label className={`${quietBtn} cursor-pointer ${busy ? 'opacity-40 pointer-events-none' : ''}`}><Upload size={14} /> {t(s ? 'crm.pbx.replace' : 'crm.pbx.upload')}
                  <input type="file" accept="audio/*" className="sr-only" data-slot={slot} disabled={!!busy} onChange={e => { const f = e.target.files[0]; e.target.value = ''; if (f) act(slot, async () => { onChanged(await crm.putPbxSound(slot, f)); setPlaying(null) }) }} />
                </label>
                {s && <button type="button" disabled={!!busy} onClick={() => act(slot, async () => { onChanged(await crm.deletePbxSound(slot)); setPlaying(null) })} className={quietBtn} aria-label={t('crm.pbx.remove')} title={t('crm.pbx.remove')}><Trash2 size={14} /></button>}
              </div>
            </li>
          )
        })}
      </ul>
    </Block>
  )
}
