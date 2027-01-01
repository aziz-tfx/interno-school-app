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
      className={`btn tabular-nums num text-left hover:text-blue-700 ${className}`}>
      {text}
    </button>
  )
}

export function Card({ title, hint, action, children, className = '' }) {
  return (
    <section className={`glass-card p-4 md:p-6 ${className}`}>
      {(title || action) && (
        <div className="flex max-sm:flex-wrap items-start justify-between gap-3 mb-4">
          <div className="min-w-0 flex-1 basis-[200px]">
            <h3 className="display text-lg text-slate-900">{title}</h3>
            {hint && <p className="text-xs text-slate-500 mt-1.5 max-w-2xl leading-relaxed">{hint}</p>}
          </div>
          {action}
        </div>
      )}
      {children}
    </section>
  )
}

/** A headline figure: what it is, the number, what it is made of. */
export function Tile({ label, how, children, more, before, hero, ticks, className = '', i = 0 }) {
  return (
    <div className={`p-4 md:p-5 flex flex-col ${className}`}>
      <p className="text-sm text-slate-700">{label}</p>
      <p className={`rise display figure text-slate-900 mt-2 break-words ${hero ? 'text-[2.75rem] md:text-[4.5rem]' : 'text-[2rem]'}`} style={{ '--i': i }}>{children}</p>
      {before && <p className="text-xs text-slate-500 mt-1.5">{before}</p>}
      {more && <p className="text-xs text-slate-600 mt-1.5">{more}</p>}
      {ticks && <Ticks values={ticks} />}
      {how && <p className={`text-[11px] leading-snug text-slate-500 pt-2 ${ticks ? '' : 'mt-auto'}`}>{how}</p>}
    </div>
  )
}

/** The days of the period as the marks of a ruler under the large figure; the chart below has the numbers. */
function Ticks({ values }) {
  const max = Math.max(...values, 1)
  return (
    <div className="mt-auto pt-6 flex items-end gap-[3px] h-28 md:h-32" aria-hidden="true">
      {values.map((v, i) => (
        <span key={i} className="rise flex-1 max-w-5" style={{ height: v ? `${Math.max(8, (v / max) * 100)}%` : 5, '--i': i * 0.35, background: v ? 'var(--rep-1)' : 'var(--line-strong)' }} />
      ))}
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
      <div className="h-3 col-span-2 sm:col-span-1 order-last sm:order-none bar-track overflow-hidden">
        <div className="h-full rounded-r-sm" style={{ width: `${Math.min(100, share || 0)}%`, minWidth: share ? 4 : 0, background: tone }} />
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
          className="w-8 h-8 flex items-center justify-center rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100">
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
    <div className="rounded-lg bg-white border border-slate-200 shadow-lg px-3 py-2 text-xs text-slate-700">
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
    <div className="seg" role="group" aria-label={label}>
      {options.map(([id, name]) => (
        <button key={id} type="button" aria-pressed={value === id} onClick={() => onChange(id)}>{name}</button>
      ))}
    </div>
  )
}
