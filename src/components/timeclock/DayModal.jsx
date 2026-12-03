import { useState, useEffect, useCallback } from 'react'
import { Loader, Trash2, Plus, Fingerprint, Hand } from 'lucide-react'
import { api } from '../../backend/api'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { MARKS } from '../../utils/timeclock'

// One person, one day: the recognitions behind the табель cell, with the
// corrections a manager needs — add a forgotten check-out, drop a wrong
// one, mark the day as vacation / sick / за свой счёт / day off.

const dayTitle = (date) => new Date(`${date}T00:00:00`).toLocaleDateString('ru-RU', { weekday: 'long', day: 'numeric', month: 'long' })

export default function DayModal({ person, date, mark, onClose, onChanged }) {
  const [events, setEvents] = useState(null)
  const [time, setTime] = useState('')
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [kind, setKind] = useState(mark || '')

  const load = useCallback(async () => {
    try {
      const r = await api(`/api/timeclock/events?from=${date}&to=${date}&employeeId=${encodeURIComponent(person.employeeId)}`)
      setEvents(r.events.slice().reverse())
    } catch (e) { toast(e.message, 'error'); setEvents([]) }
  }, [date, person.employeeId])
  useEffect(() => { load() }, [load])

  const run = async (fn) => {
    setBusy(true)
    try { await fn(); await load(); onChanged?.() } catch (e) { toast(e.message, 'error') }
    setBusy(false)
  }

  const addMark = () => run(async () => {
    await api('/api/timeclock/events', { method: 'POST', body: { employeeId: person.employeeId, date, time, note } })
    setTime(''); setNote('')
  })
  const remove = (id) => {
    if (!confirm('Удалить эту отметку?')) return
    run(() => api(`/api/timeclock/events/${id}`, { method: 'DELETE' }))
  }
  const saveKind = (value) => {
    setKind(value)
    run(() => api('/api/timeclock/marks', { method: 'PUT', body: { employeeId: person.employeeId, date, kind: value || null } }))
  }

  return (
    <Modal isOpen onClose={onClose} title={`${person.name} — ${dayTitle(date)}`}>
      <div className="space-y-5">
        <div>
          <p className="text-sm font-semibold text-slate-700 mb-2">Отметки</p>
          {!events ? (
            <div className="flex justify-center py-6"><Loader size={20} className="animate-spin text-slate-400" /></div>
          ) : !events.length ? (
            <p className="text-sm text-slate-400">Отметок нет</p>
          ) : (
            <ul className="divide-y divide-slate-100 border border-slate-100 rounded-xl">
              {events.map((e, i) => (
                <li key={e.id} className="flex items-center gap-3 px-3 py-2">
                  {e.source === 'manual' ? <Hand size={16} className="text-violet-500" /> : <Fingerprint size={16} className="text-emerald-500" />}
                  <span className="font-semibold tabular-nums text-slate-800">{e.time}</span>
                  <span className="text-xs text-slate-400 flex-1 min-w-0 truncate">
                    {i === 0 ? 'приход' : i === events.length - 1 ? 'уход' : 'проход'}
                    {' · '}{e.source === 'manual' ? `вручную${e.note ? `: ${e.note}` : ''}` : (e.device || 'терминал')}
                  </span>
                  <button onClick={() => remove(e.id)} disabled={busy} aria-label="Удалить отметку"
                    className="p-1.5 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg"><Trash2 size={15} /></button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div>
          <p className="text-sm font-semibold text-slate-700 mb-2">Добавить отметку вручную</p>
          <p className="text-xs text-slate-400 mb-2">Если сотрудник забыл отметиться на выходе или терминал не работал. Первая отметка дня считается приходом, последняя — уходом.</p>
          <div className="flex flex-wrap gap-2">
            <input type="time" value={time} onChange={e => setTime(e.target.value)}
              className="px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm" />
            <input value={note} onChange={e => setNote(e.target.value)} placeholder="Причина (необязательно)"
              className="flex-1 min-w-[10rem] px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm" />
            <button onClick={addMark} disabled={!time || busy}
              className="px-3 py-2 bg-blue-600 text-white rounded-xl text-sm font-medium disabled:opacity-50 flex items-center gap-1">
              <Plus size={16} /> Добавить
            </button>
          </div>
        </div>

        <div>
          <p className="text-sm font-semibold text-slate-700 mb-2">Этот день</p>
          <select value={kind} onChange={e => saveKind(e.target.value)} disabled={busy}
            className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm">
            <option value="">Обычный день по графику</option>
            {MARKS.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
          <p className="text-xs text-slate-400 mt-1">Отпуск и больничный оплачиваются при окладе, «за свой счёт» — нет. «Выходной» убирает день из графика.</p>
        </div>
      </div>
    </Modal>
  )
}
