import { useState, useEffect, useRef } from 'react'
import { Loader, Camera, Upload, RefreshCw, UserMinus, CheckCircle2, AlertCircle, Info } from 'lucide-react'
import { api } from '../../backend/api'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { WEEKDAYS, PAY_TYPES, PENALTY_TYPES, photoToJpeg, loadStaffPhoto } from '../../utils/timeclock'

// One person's time-tracking settings: number on the terminal, face photo
// (sent to every terminal the server can reach), work schedule, pay.

const PRESET = { start: '09:00', end: '18:00' }
const inputCls = 'px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm'

function Results({ results }) {
  if (!results) return null
  if (!results.length) return null
  return (
    <ul className="space-y-1 mt-2">
      {results.map(r => (
        <li key={r.deviceId} className={`text-xs flex items-start gap-1.5 ${r.ok && (r.face || r.error == null) ? 'text-emerald-700' : 'text-red-600'}`}>
          {r.ok && !r.error ? <CheckCircle2 size={14} className="shrink-0" /> : <AlertCircle size={14} className="shrink-0" />}
          <span><b>{r.device}:</b> {r.error || (r.face ? 'сотрудник и лицо загружены' : 'сотрудник добавлен')}</span>
        </li>
      ))}
    </ul>
  )
}

export default function StaffModal({ person, devices, unlinked = [], onClose, onChanged }) {
  const tc = person.timeclock
  const [schedule, setSchedule] = useState(() => tc?.schedule?.days ? tc.schedule : { days: {}, graceMin: 5 })
  const [pay, setPay] = useState(() => ({ type: 'monthly', rate: '', penalty: { type: 'none', amount: '' }, ...(tc?.pay || {}) }))
  const payVisible = tc ? tc.pay !== undefined : true
  const [employeeNo, setEmployeeNo] = useState(tc?.employeeNo ?? null)
  // The number typed in: for people already on the terminal under their own number
  const [noInput, setNoInput] = useState(tc?.employeeNo != null ? String(tc.employeeNo) : '')
  const [photoUrl, setPhotoUrl] = useState(null)
  const [busy, setBusy] = useState('')
  const [results, setResults] = useState(null)
  const fileRef = useRef(null)
  const reachable = devices.filter(d => d.address)

  useEffect(() => {
    let url
    if (tc?.hasPhoto) loadStaffPhoto(person.employeeId).then(u => { url = u; setPhotoUrl(u) })
    return () => { if (url) URL.revokeObjectURL(url) }
  }, [person.employeeId, tc?.hasPhoto])

  const setDay = (n, value) => setSchedule(s => {
    const days = { ...s.days }
    if (value) days[n] = value; else delete days[n]
    return { ...s, days }
  })

  const save = async () => {
    setBusy('save')
    try {
      const body = {
        tracked: true,
        ...(noInput.trim() && noInput.trim() !== String(employeeNo ?? '') && { employeeNo: Number(noInput.trim()) }),
        schedule,
        ...(payVisible && { pay: { ...pay, rate: Number(pay.rate) || 0, penalty: { ...pay.penalty, amount: Number(pay.penalty?.amount) || 0 } } }),
      }
      const r = await api(`/api/timeclock/staff/${encodeURIComponent(person.employeeId)}`, { method: 'PUT', body })
      setEmployeeNo(r.timeclock.employeeNo); setNoInput(String(r.timeclock.employeeNo))
      toast('Сохранено', 'success')
      onChanged?.()
      onClose()
    } catch (e) { toast(e.message, 'error') }
    setBusy('')
  }

  const pickPhoto = async (e) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    setBusy('photo'); setResults(null)
    try {
      const image = await photoToJpeg(file)
      const r = await api(`/api/timeclock/staff/${encodeURIComponent(person.employeeId)}/photo`, { method: 'POST', body: { image } })
      setEmployeeNo(r.employeeNo)
      setPhotoUrl(image)
      setResults(r.results)
      toast(r.results.length && r.results.every(x => x.face) ? 'Фото загружено на терминал' : 'Фото сохранено', r.results.some(x => x.error) ? 'error' : 'success')
      onChanged?.()
    } catch (err) { toast(err.message, 'error') }
    setBusy('')
  }

  const resync = async () => {
    setBusy('sync'); setResults(null)
    try {
      const r = await api(`/api/timeclock/staff/${encodeURIComponent(person.employeeId)}/sync`, { method: 'POST' })
      setEmployeeNo(r.employeeNo); setResults(r.results); onChanged?.()
    } catch (e) { toast(e.message, 'error') }
    setBusy('')
  }

  const untrack = async () => {
    if (!confirm(`Отключить ${person.name} от учёта времени и удалить с терминалов? Отметки за прошлые дни останутся.`)) return
    setBusy('unsync')
    try {
      const r = await api(`/api/timeclock/staff/${encodeURIComponent(person.employeeId)}/unsync`, { method: 'POST', body: { forgetPhoto: true } })
      const failed = r.results.filter(x => !x.ok)
      if (failed.length) toast(`Не удалось удалить с терминала «${failed[0].device}»: ${failed[0].error}`, 'error', 8000)
      else toast('Сотрудник отключён от учёта', 'success')
      onChanged?.(); onClose()
    } catch (e) { toast(e.message, 'error') }
    setBusy('')
  }

  const days = schedule.days || {}

  return (
    <Modal isOpen onClose={onClose} title={person.name} size="lg">
      <div className="space-y-6">
        {/* ── Terminal ── */}
        <section className="flex gap-4 items-start">
          <div className="w-24 h-28 shrink-0 rounded-2xl bg-slate-100 overflow-hidden flex items-center justify-center">
            {photoUrl ? <img src={photoUrl} alt="" className="w-full h-full object-cover" /> : <Camera size={28} className="text-slate-300" />}
          </div>
          <div className="min-w-0 flex-1 space-y-2">
            <div className="text-sm text-slate-600 flex flex-wrap items-center gap-2">
              <label htmlFor="tc-no">Номер на терминале:</label>
              <input id="tc-no" inputMode="numeric" value={noInput} onChange={e => setNoInput(e.target.value.replace(/\D/g, ''))}
                placeholder="выдаётся при сохранении" list="tc-unlinked"
                className="w-44 px-3 py-1.5 bg-white border border-slate-200 rounded-xl text-base font-bold tabular-nums text-slate-900" />
              <datalist id="tc-unlinked">
                {unlinked.map(n => <option key={n.employeeNo} value={n.employeeNo}>{n.name || ''}</option>)}
              </datalist>
            </div>
            <p className="text-xs text-slate-400">Если сотрудник уже есть на терминале — укажите его номер оттуда (ID сотрудника), иначе оставьте как есть.</p>
            <div className="flex flex-wrap gap-2">
              <input ref={fileRef} type="file" accept="image/*" capture="user" className="hidden" onChange={pickPhoto} />
              <button onClick={() => fileRef.current?.click()} disabled={!!busy}
                className="px-3 py-2 bg-blue-600 text-white rounded-xl text-sm font-medium disabled:opacity-50 flex items-center gap-1.5">
                {busy === 'photo' ? <Loader size={16} className="animate-spin" /> : <Upload size={16} />}
                {photoUrl ? 'Заменить фото' : 'Загрузить фото'}
              </button>
              {tc?.tracked && reachable.length > 0 && (
                <button onClick={resync} disabled={!!busy}
                  className="px-3 py-2 border border-slate-200 bg-white rounded-xl text-sm disabled:opacity-50 flex items-center gap-1.5">
                  <RefreshCw size={16} className={busy === 'sync' ? 'animate-spin' : ''} /> Отправить на терминал
                </button>
              )}
            </div>
            <p className="text-xs text-slate-400">Лицо анфас, без очков и головного убора, при хорошем свете, на светлом фоне. Можно снять прямо с телефона.</p>
            <Results results={results} />
            {!reachable.length && (
              <p className="text-xs text-amber-700 bg-amber-50 rounded-xl p-2 flex gap-1.5">
                <Info size={14} className="shrink-0 mt-0.5" />
                <span>
                  Сервер пока не может подключиться к терминалу, поэтому фото только сохранится в системе.
                  Укажите адрес терминала во вкладке «Терминалы» или добавьте сотрудника на самом терминале
                  с номером <b>{employeeNo ?? '(появится после сохранения)'}</b> — отметки придут к нему.
                </span>
              </p>
            )}
          </div>
        </section>

        {/* ── Schedule ── */}
        <section>
          <div className="flex items-center justify-between mb-2">
            <p className="text-sm font-semibold text-slate-700">График работы</p>
            <button onClick={() => setSchedule(s => ({ ...s, days: Object.fromEntries([1, 2, 3, 4, 5].map(n => [String(n), { ...PRESET }])) }))}
              className="text-xs text-blue-600 hover:underline">Пн–Пт 9:00–18:00</button>
          </div>
          <div className="space-y-1.5">
            {WEEKDAYS.map(([n, label]) => {
              const d = days[String(n)]
              return (
                <div key={n} className="flex items-center gap-2">
                  <label className="flex items-center gap-2 w-16 text-sm text-slate-700 cursor-pointer">
                    <input type="checkbox" checked={!!d} onChange={e => setDay(String(n), e.target.checked ? { ...(days['1'] || PRESET) } : null)} />
                    {label}
                  </label>
                  {d ? (
                    <>
                      <input type="time" value={d.start} onChange={e => setDay(String(n), { ...d, start: e.target.value })} className={`${inputCls} py-1.5`} />
                      <span className="text-slate-400">—</span>
                      <input type="time" value={d.end} onChange={e => setDay(String(n), { ...d, end: e.target.value })} className={`${inputCls} py-1.5`} />
                    </>
                  ) : <span className="text-xs text-slate-400">выходной</span>}
                </div>
              )
            })}
          </div>
          <label className="flex items-center gap-2 mt-3 text-sm text-slate-700">
            Опоздание не считается, если не больше
            <input type="number" min="0" max="180" value={schedule.graceMin ?? 0}
              onChange={e => setSchedule(s => ({ ...s, graceMin: e.target.value }))} className={`${inputCls} w-20 py-1.5`} />
            мин
          </label>
          <p className="text-xs text-slate-400 mt-1">Без графика сотрудник просто отмечается: часы считаются, опоздания и прогулы — нет.</p>
        </section>

        {/* ── Pay ── */}
        {payVisible && (
          <section>
            <p className="text-sm font-semibold text-slate-700 mb-2">Оплата</p>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <select value={pay.type} onChange={e => setPay(p => ({ ...p, type: e.target.value }))} className={inputCls}>
                {PAY_TYPES.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
              <div className="relative">
                <input type="number" inputMode="numeric" min="0" step="1000" value={pay.rate} placeholder="Ставка"
                  onChange={e => setPay(p => ({ ...p, rate: e.target.value }))} className={`${inputCls} w-full pr-12`} />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">сум</span>
              </div>
              <select value={pay.penalty?.type || 'none'} onChange={e => setPay(p => ({ ...p, penalty: { ...p.penalty, type: e.target.value } }))} className={inputCls}>
                {PENALTY_TYPES.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
              </select>
              {pay.penalty?.type && pay.penalty.type !== 'none' && (
                <div className="relative">
                  <input type="number" inputMode="numeric" min="0" step="500" value={pay.penalty.amount} placeholder="Сумма штрафа"
                    onChange={e => setPay(p => ({ ...p, penalty: { ...p.penalty, amount: e.target.value } }))} className={`${inputCls} w-full pr-12`} />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">сум</span>
                </div>
              )}
            </div>
            <p className="text-xs text-slate-400 mt-1">{PAY_TYPES.find(t => t.id === pay.type)?.hint}</p>
          </section>
        )}

        <div className="flex flex-col-reverse sm:flex-row gap-2 sm:items-center pt-2 border-t border-slate-100">
          {tc?.tracked && (
            <button onClick={untrack} disabled={!!busy} className="px-3 py-2 text-sm text-red-600 hover:bg-red-50 rounded-xl flex items-center gap-1.5 justify-center">
              {busy === 'unsync' ? <Loader size={16} className="animate-spin" /> : <UserMinus size={16} />} Отключить от учёта
            </button>
          )}
          <div className="sm:ml-auto flex gap-2">
            <button onClick={onClose} className="flex-1 sm:flex-none px-4 py-2 text-sm text-slate-600 hover:bg-slate-100 rounded-xl">Отмена</button>
            <button onClick={save} disabled={!!busy}
              className="flex-1 sm:flex-none px-4 py-2 bg-blue-600 text-white rounded-xl text-sm font-medium disabled:opacity-50 flex items-center gap-1.5 justify-center">
              {busy === 'save' && <Loader size={16} className="animate-spin" />} Сохранить
            </button>
          </div>
        </div>
      </div>
    </Modal>
  )
}
