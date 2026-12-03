import { useState, useEffect, useCallback } from 'react'
import { Loader, ChevronLeft, ChevronRight, Download } from 'lucide-react'
import { api } from '../../backend/api'
import { ROLE_LABELS } from '../../contexts/AuthContext'
import { todayISO } from '../../utils/dates'
import {
  MARKS, MARK_LABEL, dayStatus, fmtSum, fmtHours, fmtMin, monthLabel, shiftMonth,
} from '../../utils/timeclock'
import { toast } from '../Toaster'
import DayModal from './DayModal'

// The monthly табель: a row per person, a cell per day (arrival time, or a
// letter for absence / vacation / day off), totals and — for those allowed —
// the pay it adds up to. Click a cell to see and correct that day.

const MARK_SHORT = Object.fromEntries(MARKS.map(m => [m.id, m.short]))
const CELL = {
  present: 'bg-emerald-50 text-emerald-700',
  late: 'bg-amber-100 text-amber-800',
  absent: 'bg-red-100 text-red-700',
  leave: 'bg-sky-100 text-sky-700',
  unpaid: 'bg-violet-100 text-violet-700',
  off: 'text-slate-300',
  expected: 'text-slate-300',
  future: 'text-slate-200',
}

function cellText(d) {
  if (d.status === 'present') return d.in
  if (d.mark) return MARK_SHORT[d.mark]
  if (d.status === 'absent') return 'Н'
  return d.planned ? '·' : ''
}

function cellTitle(d) {
  const parts = [new Date(`${d.date}T00:00:00`).toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' })]
  if (d.start) parts.push(`график ${d.start}–${d.end}`)
  if (d.in) parts.push(`приход ${d.in}`)
  if (d.out) parts.push(`уход ${d.out}`)
  if (d.noExit) parts.push('нет отметки ухода')
  if (d.lateMin) parts.push(`опоздание ${fmtMin(d.lateMin)}`)
  if (d.earlyMin) parts.push(`ушёл раньше на ${fmtMin(d.earlyMin)}`)
  if (d.mark) parts.push(MARK_LABEL[d.mark] + (d.markNote ? `: ${d.markNote}` : ''))
  else if (d.status === 'absent') parts.push('не пришёл')
  return parts.join('\n')
}

export default function SheetView({ inScope, manage, viewAll }) {
  const [month, setMonth] = useState(() => todayISO().slice(0, 7))
  const [data, setData] = useState(null)
  const [loading, setLoading] = useState(true)
  const [open, setOpen] = useState(null)

  const load = useCallback(async (quiet) => {
    if (!quiet) setLoading(true)
    try { setData(await api(`/api/timeclock/report?month=${month}`)) } catch (e) { toast(e.message, 'error') }
    setLoading(false)
  }, [month])
  useEffect(() => { load() }, [load])

  const people = (data?.people || []).filter(inScope)
  const dates = data?.dates || []
  const showPay = Boolean(data?.canSeePay)
  const thisMonth = todayISO().slice(0, 7)

  const exportXlsx = async () => {
    const XLSX = await import('xlsx')
    const dayNums = dates.map(d => Number(d.slice(8)))
    const sheet = [
      ['Сотрудник', 'Должность', ...dayNums, 'Рабочих дней', 'Пришёл', 'Прогулы', 'Отпуск/больн.', 'За свой счёт', 'Опозданий', 'Опоздания, мин', 'Часы'],
      ...people.map(p => [
        p.name, ROLE_LABELS[p.role] || p.role,
        ...p.days.map(d => (d.status === 'present' ? `${d.in}–${d.out || '?'}` : cellText(d))),
        p.totals.plannedDays, p.totals.presentDays, p.totals.absentDays, p.totals.paidLeaveDays, p.totals.unpaidDays,
        p.totals.lateDays, p.totals.lateMin, Number(fmtHours(p.totals.workedMin).replace(',', '.')),
      ]),
    ]
    const wb = XLSX.utils.book_new()
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet), 'Табель')
    if (showPay) {
      const pay = [
        ['Сотрудник', 'Должность', 'Тип оплаты', 'Ставка', 'Начислено', 'Штраф за опоздания', 'К выплате'],
        ...people.filter(p => p.pay).map(p => [
          p.name, ROLE_LABELS[p.role] || p.role,
          { monthly: 'оклад', daily: 'за день', hourly: 'почасовая' }[p.pay.type], p.pay.rate, p.pay.base, p.pay.penalty, p.pay.total,
        ]),
      ]
      XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(pay), 'Зарплата')
    }
    XLSX.writeFile(wb, `tabel_${month}.xlsx`)
  }

  const totalPay = people.reduce((s, p) => s + (p.pay?.total || 0), 0)

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <button onClick={() => setMonth(m => shiftMonth(m, -1))} aria-label="Предыдущий месяц" className="p-2 hover:bg-slate-100 rounded-xl"><ChevronLeft size={18} /></button>
        <span className="text-base font-semibold text-slate-800 min-w-[9rem] text-center">{monthLabel(month)}</span>
        <button onClick={() => setMonth(m => shiftMonth(m, 1))} disabled={month >= thisMonth} aria-label="Следующий месяц"
          className="p-2 hover:bg-slate-100 rounded-xl disabled:opacity-30"><ChevronRight size={18} /></button>
        {viewAll && people.length > 0 && (
          <button onClick={exportXlsx} className="ml-auto px-3 py-2 text-sm border border-slate-200 bg-white rounded-xl hover:bg-slate-50 flex items-center gap-2">
            <Download size={16} /> Excel
          </button>
        )}
      </div>

      {loading && !data ? (
        <div className="flex justify-center py-16"><Loader size={24} className="animate-spin text-slate-400" /></div>
      ) : !people.length ? (
        <div className="glass-card rounded-2xl p-8 text-center text-slate-500 text-sm">
          {viewAll ? 'За этот месяц отметок нет.' : 'Вы ещё не подключены к учёту времени — обратитесь к администратору.'}
        </div>
      ) : (
        <>
          <div className="glass-card rounded-2xl overflow-x-auto">
            <table className="text-xs border-collapse min-w-full">
              <thead>
                <tr className="text-slate-500">
                  <th className="sticky left-0 z-10 bg-white text-left font-semibold px-3 py-2 min-w-[11rem]">Сотрудник</th>
                  <th className="px-2 py-2 text-right whitespace-nowrap" title="Пришёл / по графику">Дни</th>
                  <th className="px-2 py-2 text-right whitespace-nowrap">Опоздания</th>
                  <th className="px-2 py-2 text-right whitespace-nowrap" title="Прогулы">Н</th>
                  <th className="px-2 py-2 text-right whitespace-nowrap">Часы</th>
                  {showPay && <th className="px-3 py-2 text-right whitespace-nowrap">К выплате</th>}
                  {dates.map(d => {
                    const wd = new Date(`${d}T00:00:00`).getDay()
                    return (
                      <th key={d} className={`px-0.5 py-2 font-medium text-center min-w-[2.6rem] ${wd === 0 || wd === 6 ? 'text-rose-400' : ''}`}>
                        {Number(d.slice(8))}
                      </th>
                    )
                  })}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {people.map(p => (
                  <tr key={p.employeeId}>
                    <td className="sticky left-0 z-10 bg-white px-3 py-1.5">
                      <p className="font-semibold text-slate-800 truncate max-w-[13rem]">{p.name}</p>
                      <p className="text-[11px] text-slate-400 truncate">
                        {ROLE_LABELS[p.role] || p.role}{!p.hasSchedule && ' · без графика'}{p.status === 'fired' && ' · уволен'}
                      </p>
                    </td>
                    <td className="px-2 text-right tabular-nums whitespace-nowrap">{p.totals.presentDays}{p.totals.plannedDays ? `/${p.totals.plannedDays}` : ''}</td>
                    <td className="px-2 text-right tabular-nums whitespace-nowrap">
                      {p.totals.lateDays ? <span className="text-amber-700">{p.totals.lateDays} · {fmtMin(p.totals.lateMin)}</span> : '—'}
                    </td>
                    <td className={`px-2 text-right tabular-nums ${p.totals.absentDays ? 'text-red-600 font-semibold' : ''}`}>{p.totals.absentDays || '—'}</td>
                    <td className="px-2 text-right tabular-nums">{fmtHours(p.totals.workedMin)}</td>
                    {showPay && (
                      <td className="px-3 text-right tabular-nums whitespace-nowrap">
                        {p.pay ? (
                          <span title={`Начислено ${fmtSum(p.pay.base)}${p.pay.penalty ? `, штраф ${fmtSum(p.pay.penalty)}` : ''}`}>
                            <span className="font-semibold text-slate-800">{fmtSum(p.pay.total)}</span>
                            {p.pay.penalty > 0 && <span className="block text-[11px] text-red-500">−{fmtSum(p.pay.penalty)}</span>}
                          </span>
                        ) : <span className="text-slate-300">не задано</span>}
                      </td>
                    )}
                    {p.days.map(d => {
                      const st = dayStatus(d)
                      return (
                        <td key={d.date} className="p-0.5">
                          <button title={cellTitle(d)} onClick={() => manage && setOpen({ person: p, day: d })}
                            className={`w-full h-8 rounded-md tabular-nums font-medium ${CELL[st] || ''} ${manage ? 'hover:ring-2 hover:ring-blue-300' : 'cursor-default'} ${d.noExit ? 'underline decoration-dotted' : ''}`}>
                            {cellText(d)}
                          </button>
                        </td>
                      )
                    })}
                  </tr>
                ))}
              </tbody>
              {showPay && people.length > 1 && (
                <tfoot>
                  <tr className="border-t border-slate-200">
                    <td className="sticky left-0 bg-white px-3 py-2 font-semibold text-slate-700">Итого</td>
                    <td colSpan={4} />
                    <td className="px-3 py-2 text-right font-bold tabular-nums text-slate-900">{fmtSum(totalPay)}</td>
                    <td colSpan={dates.length} />
                  </tr>
                </tfoot>
              )}
            </table>
          </div>

          <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-500">
            <span><span className={`inline-block w-3 h-3 rounded align-middle mr-1 ${CELL.present}`} />вовремя (время прихода)</span>
            <span><span className={`inline-block w-3 h-3 rounded align-middle mr-1 ${CELL.late}`} />опоздание</span>
            <span><b className="text-red-600">Н</b> — не пришёл</span>
            {MARKS.map(m => <span key={m.id}><b>{m.short}</b> — {m.label.toLowerCase()}</span>)}
            <span><u className="decoration-dotted">09:00</u> — нет отметки ухода</span>
            {showPay && month === thisMonth && <span>Начисления — на сегодня; дни до конца месяца ещё не учтены</span>}
          </div>
          {!manage && viewAll && <p className="text-xs text-slate-400">Исправлять отметки могут владелец, администратор и HR.</p>}
        </>
      )}

      {open && (
        <DayModal person={open.person} date={open.day.date} mark={open.day.mark}
          onClose={() => setOpen(null)} onChanged={() => load(true)} />
      )}
    </div>
  )
}
