// Pieces of the reports: a number that opens its list, tables, charts.

import { createContext, useContext, useState } from 'react'
import { BarChart3, Table2 } from 'lucide-react'
import { ResponsiveContainer, BarChart, Bar, XAxis, YAxis, Tooltip, CartesianGrid } from 'recharts'
import { formatSum, duration, secondsText } from '../../../backend/crm'
import { shortSum } from '../../../utils/debts'
import { tr as t } from '../../../i18n'

/** open(cell, title) — the list behind a number (reports/Details.jsx) */
export const ListContext = createContext(() => {})

const num = (n) => Number(n).toLocaleString('ru-RU')
export const FORMAT = {
  count: num,
  sum: formatSum,
  short: shortSum,
  pct: (n) => `${num(n)}%`,
  min: (n) => duration(Math.round(n)),
  sec: secondsText,
  days: (n) => t('crm.time.d', { n: num(Math.round(n * 10) / 10) }),
}

/** `cell` is the key the server wrote next to the number; without one, or when empty, it is plain text. */
export function Num({ value, as = 'count', cell, title, className = '' }) {
  const open = useContext(ListContext)
  if (value === null || value === undefined) return <span className="text-slate-400">—</span>
  const text = FORMAT[as](value)
  const empty = !value && !['pct', 'min', 'days'].includes(as)
  if (!cell || empty) return <span className={`tabular-nums ${empty ? 'text-slate-400' : ''} ${className}`}>{text}</span>
  return (
    <button type="button" onClick={() => open(cell, title)} aria-label={`${text}. ${t('rep.open_list', { title })}`}
      className={`btn tabular-nums text-left underline decoration-dotted decoration-slate-300 underline-offset-4 hover:text-blue-700 hover:decoration-blue-500 ${className}`}>
      {text}
    </button>
  )
}

export function Card({ title, hint, action, children, className = '' }) {
  return (
    <section className={`glass-card rounded-2xl p-4 md:p-5 ${className}`}>
      {(title || action) && (
        <div className="flex max-sm:flex-wrap items-start justify-between gap-3 mb-3">
          <div className="min-w-0 flex-1 basis-[200px]">
            <h3 className="text-sm font-semibold text-slate-800">{title}</h3>
            {hint && <p className="text-xs text-slate-500 mt-0.5 max-w-3xl">{hint}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  )
}

/** A headline figure: what it is, the number, what it is made of. */
export function Tile({ label, how, children, more, before }) {
  return (
    <div className="glass-card rounded-2xl p-4 flex flex-col">
      <p className="text-sm font-medium text-slate-700">{label}</p>
      <p className="text-2xl font-bold text-slate-900 leading-tight mt-1.5 break-words">{children}</p>
      {before && <p className="text-xs text-slate-500 mt-0.5">{before}</p>}
      {more && <p className="text-xs text-slate-600 mt-1.5">{more}</p>}
      {how && <p className="text-[11px] leading-snug text-slate-500 mt-auto pt-2">{how}</p>}
    </div>
  )
}

/**
 * @param columns  [{ key, label, how, cell: (row, isTotal) => node }]; the first is the name
 * @param total    a row drawn first, in bold
 */
export function Table({ columns, rows, total, rowKey = 'id', minWidth = 560 }) {
  if (!rows.length) return <p className="text-sm text-slate-500">{t('rep.none')}</p>
  const line = (row, isTotal) => (
    <tr key={isTotal ? '·total' : row[rowKey]} className={isTotal ? 'font-semibold' : ''}>
      {columns.map((c, i) => (
        <td key={c.key} data-card={i ? undefined : 'title'} className={`py-2 ${i ? 'text-right pl-3 whitespace-nowrap' : 'text-slate-800'}`}>{c.cell(row, isTotal)}</td>
      ))}
    </tr>
  )
  return (
    <div className="overflow-x-auto">
      <table className="table-cards table-cards-3 table-cards-flush w-full text-sm" style={{ minWidth }}>
        <thead>
          <tr className="text-xs text-slate-500 text-left align-bottom">
            {columns.map((c, i) => <th key={c.key} title={c.how} className={`font-medium pb-2 ${i ? 'text-right pl-3' : ''}`}>{c.label}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {total && line(total, true)}
          {rows.map(r => line(r, false))}
        </tbody>
      </table>
    </div>
  )
}

/** One name, one bar, its numbers at the right; on a phone the bar goes under them. */
export function BarRow({ name, share, children, tone = 'var(--rep-1)' }) {
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_auto] sm:grid-cols-[minmax(120px,210px)_1fr_auto] items-center gap-x-3 gap-y-1">
      <span className="text-sm text-slate-700 truncate" title={name}>{name}</span>
      <div className="h-4 rounded-r col-span-2 sm:col-span-1 order-last sm:order-none bg-slate-100 overflow-hidden">
        <div className="h-full rounded-r" style={{ width: `${Math.min(100, share || 0)}%`, minWidth: share ? 4 : 0, background: tone }} />
      </div>
      <span className="text-sm text-slate-800 text-right sm:min-w-[7rem] whitespace-nowrap">{children}</span>
    </div>
  )
}

/**
 * Bars by day or by hour, and the same numbers as a table.
 * @param series   [{ key, name, color: 1|2|3, cell: (row) => key }]
 * @param label    (row) => the axis text; `full` — the same in words
 */
export function Chart({ title, hint, rows, series, label, full = label, as = 'count', stacked = false, action }) {
  const open = useContext(ListContext)
  const [table, setTable] = useState(false)
  const legend = series.length > 1
  const data = rows.map(r => ({ ...r, _label: label(r) }))
  const onBar = (s) => ({ payload }) => { if (payload?.[s.key]) open(s.cell(payload), `${s.name}, ${full(payload)}`) }
  return (
    <Card title={title} hint={hint} action={(
      <div className="flex items-center gap-1 shrink-0">
        {action}
        <button type="button" onClick={() => setTable(v => !v)} aria-pressed={table} title={t(table ? 'rep.as_chart' : 'rep.as_table')} aria-label={t(table ? 'rep.as_chart' : 'rep.as_table')}
          className="w-8 h-8 flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-800 hover:bg-white/70">
          {table ? <BarChart3 size={16} /> : <Table2 size={16} />}
        </button>
      </div>
    )}>
      {table ? (
        <Table rowKey="_label" minWidth={320} rows={data.filter(r => series.some(s => r[s.key]))}
          columns={[{ key: 'label', label: '', cell: r => full(r) }, ...series.map(s => ({ key: s.key, label: s.name, cell: r => <Num value={r[s.key]} as={as} cell={s.cell(r)} title={`${s.name}, ${full(r)}`} /> }))]} />
      ) : (
        <>
          {legend && (
            <div className="flex flex-wrap gap-x-4 gap-y-1 mb-2">
              {series.map(s => <span key={s.key} className="inline-flex items-center gap-1.5 text-xs text-slate-600"><i className="w-2.5 h-2.5 rounded-sm" style={{ background: `var(--rep-${s.color})` }} />{s.name}</span>)}
            </div>
          )}
          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={data} barGap={2} barCategoryGap="22%" margin={{ top: 4, right: 4, left: 0, bottom: 0 }}>
                <CartesianGrid stroke="var(--rep-grid)" vertical={false} />
                <XAxis dataKey="_label" tick={{ fontSize: 11, fill: 'var(--rep-ink)' }} axisLine={{ stroke: 'var(--rep-grid)' }} tickLine={false} interval="preserveStartEnd" />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: 'var(--rep-ink)' }} axisLine={false} tickLine={false} width={as === 'sum' ? 62 : 32} tickFormatter={as === 'sum' ? shortSum : undefined} />
                <Tooltip cursor={{ fill: 'var(--rep-hover)' }} content={<Tip series={series} full={full} as={as} />} />
                {series.map((s, i) => (
                  <Bar key={s.key} dataKey={s.key} name={s.name} fill={`var(--rep-${s.color})`} stackId={stacked ? 'all' : undefined} maxBarSize={28} className="cursor-pointer"
                    stroke={stacked ? 'var(--rep-surface)' : undefined} strokeWidth={stacked ? 1 : 0} radius={!stacked || i === series.length - 1 ? [4, 4, 0, 0] : 0} isAnimationActive={false} onClick={onBar(s)} />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        </>
      )}
    </Card>
  )
}

function Tip({ active, payload, series, full, as }) {
  const row = active && payload?.[0]?.payload
  if (!row) return null
  return (
    <div className="rounded-xl bg-white border border-slate-200 shadow-lg px-3 py-2 text-xs text-slate-700">
      <p className="font-medium text-slate-900 mb-1">{full(row)}</p>
      {series.map(s => (
        <p key={s.key} className="flex items-center gap-1.5">
          <i className="w-2 h-2 rounded-sm" style={{ background: `var(--rep-${s.color})` }} />{s.name}: <b className="tabular-nums">{FORMAT[as](row[s.key] || 0)}</b>
        </p>
      ))}
    </div>
  )
}

export function Switch({ value, options, onChange, label }) {
  return (
    <div className="flex gap-0.5 bg-white/60 border border-slate-200 rounded-xl p-0.5 w-fit max-w-full overflow-x-auto no-scrollbar" role="group" aria-label={label}>
      {options.map(([id, name]) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}
          className={`shrink-0 h-8 px-3 rounded-lg text-sm whitespace-nowrap ${value === id ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-500 hover:text-slate-800'}`}>{name}</button>
      ))}
    </div>
  )
}
