// How each report is drawn. The numbers and the keys of their lists come from
// server/src/crm/reports/index.js; what they mean is section 13.1 of docs/ТЗ_CRM.md.

import { useContext, useState } from 'react'
import { Link } from 'react-router-dom'
import { formatDay, sourceMeta, dataName } from '../../../backend/crm'
import { tr as t, currentLanguage } from '../../../i18n'
import { useCrm } from '../common'
import { Num, Card, Tile, Table, BarRow, Chart, Switch, FORMAT, ListContext } from './ui'

const before = (v, as) => (v === null || v === undefined ? null : t('rep.was', { value: FORMAT[as](v) }))
const inLang = (r) => (currentLanguage() === 'uz' && r.nameUz) || (r.name ? dataName(r.name) : null)
const day = (r) => formatDay(r.date, true)
const fullDay = (r) => formatDay(r.date)

const Off = ({ name }) => <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('rep.rule_off', { name })}</p>

// How the figures under the large one share a row of six, by how many there are
const WIDTH = {
  4: ['lg:col-span-3', 'lg:col-span-3', 'lg:col-span-3', 'lg:col-span-3'],
  5: ['lg:col-span-2', 'lg:col-span-2', 'lg:col-span-2', 'lg:col-span-3', 'lg:col-span-3'],
  6: Array(6).fill('lg:col-span-2'),
}

export function Summary({ data: { now: n, before: b, days } }) {
  const [money, setMoney] = useState(false)
  const title = (k) => t(`rep.m.${k}`)
  const tile = (k, value, as, cell, was, more, look) => (
    <Tile key={k} label={title(k)} how={t(`rep.m.${k}.how`)} before={before(was, as)} more={more} {...look}>
      <Num value={value} as={as} cell={cell} title={title(k)} />
    </Tile>
  )
  const of = (a, cellA, nameA, z, cellZ, nameZ, as = 'count') => <><Num value={a} as={as} cell={cellA} title={nameA} /> {t('rep.of')} <Num value={z} as={as} cell={cellZ} title={nameZ} /></>
  const bought = of(n.bought, 'bought', title('conversion'), n.requests, 'requests', title('requests'))
  const rest = [
    n.revenue !== null && (look => tile('conversion', n.conversion, 'pct', 'bought', b.conversion, bought, look)),
    look => tile('eventConversion', n.eventConversion, 'pct', 'sales', b.eventConversion, of(n.sales, 'sales', title('sales'), n.requests, 'requests', title('requests')), look),
    look => tile('answer', n.answerMin, 'min', 'answered', b.answerMin, <><Num value={n.answered} cell="answered" title={title('answer')} /> {title('answered')}, <Num value={n.unanswered} cell="unanswered" title={title('unanswered')} /> {title('unanswered')}</>, look),
    n.plan !== null && (look => tile('collected', n.collected, 'pct', 'parts', b.collected, of(n.got, 'parts', title('collected'), n.plan, 'parts', title('collected'), 'short'), look)),
    look => tile('returned', n.returned, 'pct', 'returnSales', b.returned, of(n.returnSales, 'returnSales', title('returned'), n.returns, 'returns', t('rep.ret.returns')), look),
    look => tile('reach', n.reach, 'pct', 'reached', b.reach, of(n.reached, 'reached', title('reach'), n.out, 'out', t('rep.call.out')), look),
  ].filter(Boolean)
  return (
    <div className="space-y-4">
      {/* one sheet: the money (or the sales) large, the rest ruled beside and below */}
      <div className="sheet grid-cols-2 lg:grid-cols-6">
        {n.revenue !== null
          ? tile('revenue', n.revenue, 'sum', 'revenue', b.revenue, <><Num value={n.extra} as="sum" cell="extra" title={title('extra')} /> — {title('extra')}</>, { hero: true, ticks: days.length > 1 && days.map(d => d.revenue || 0), className: 'col-span-2 lg:col-span-4 lg:row-span-2 lg:!p-7' })
          : tile('sales', n.sales, 'count', 'sales', b.sales, null, { hero: true, ticks: days.length > 1 && days.map(d => d.sales || 0), className: 'col-span-2 lg:col-span-4 lg:row-span-2 lg:!p-7' })}
        {tile('requests', n.requests, 'count', 'requests', b.requests, null, { className: 'lg:col-span-2', i: 1 })}
        {n.revenue !== null
          ? tile('sales', n.sales, 'count', 'sales', b.sales, null, { className: 'lg:col-span-2', i: 2 })
          : tile('conversion', n.conversion, 'pct', 'bought', b.conversion, bought, { className: 'lg:col-span-2', i: 2 })}
        {rest.map((cell, i) => cell({ i: i + 3, className: i === rest.length - 1 && rest.length % 2 ? 'max-lg:col-span-2 ' + WIDTH[rest.length][i] : WIDTH[rest.length][i] }))}
      </div>
      {days.length > 1 && (
        <Chart title={t('rep.daily')} hint={t('rep.daily.hint')} rows={days} label={day} full={fullDay} as={money ? 'sum' : 'count'}
          action={n.revenue !== null && <Switch value={money ? 'money' : 'count'} label={t('rep.daily')} onChange={v => setMoney(v === 'money')} options={[['count', t('rep.daily.counts')], ['money', t('rep.m.revenue')]]} />}
          series={money ? [{ key: 'revenue', name: t('rep.m.revenue'), color: 1, cell: r => `revenue@${r.date}` }]
            : [{ key: 'requests', name: t('rep.m.requests'), color: 1, cell: r => `requests@${r.date}` }, { key: 'sales', name: t('rep.m.sales'), color: 2, cell: r => `sales@${r.date}` }]} />
      )}
    </div>
  )
}

export function Funnel({ data, params, onParams }) {
  const { pipelines } = useCrm()
  const name = (s) => dataName(s.name)
  const funnels = ['sales', 'postpay', 'return'].map(code => pipelines.find(p => p.code === code)).filter(Boolean)
  return (
    <Card title={t('rep.funnel.title')} hint={data.funnel === 'sales' ? t('rep.funnel.hint') : null}
      action={funnels.length > 1 && <span className="max-sm:hidden"><Switch value={data.funnel} label={t('crm.funnel')} onChange={v => onParams({ funnel: v === 'sales' ? '' : v })} options={funnels.map(p => [p.code, dataName(p.name)])} /></span>}>
      {funnels.length > 1 && <div className="sm:hidden mb-3"><Switch value={params.funnel || 'sales'} label={t('crm.funnel')} onChange={v => onParams({ funnel: v === 'sales' ? '' : v })} options={funnels.map(p => [p.code, dataName(p.name)])} /></div>}
      <div className="space-y-2 mb-5">
        {data.stages.filter(s => s.kind !== 'lost').map(s => (
          <BarRow key={s.id} name={name(s)} share={s.share}>
            <Num value={s.reached} cell={`reached@${s.id}`} title={`${name(s)}: ${t('rep.funnel.reached').toLowerCase()}`} /> <span className="text-slate-500">· {FORMAT.pct(s.share ?? 0)}</span>
          </BarRow>
        ))}
      </div>
      <Table rows={data.total ? data.stages : []} columns={[
        { key: 'name', label: t('rep.funnel.stage'), cell: name },
        { key: 'step', label: t('rep.funnel.step'), cell: s => <Num value={s.step} as="pct" cell={`reached@${s.id}`} title={name(s)} /> },
        { key: 'now', label: t('rep.funnel.now'), cell: s => <Num value={s.now} cell={`now@${s.id}`} title={`${name(s)}: ${t('rep.funnel.now').toLowerCase()}`} /> },
        { key: 'lost', label: t('rep.funnel.lost'), cell: s => (s.kind === 'open' ? <Num value={s.lost} cell={`lost@${s.id}`} title={`${name(s)}: ${t('rep.funnel.lost').toLowerCase()}`} /> : '—') },
        { key: 'days', label: t('rep.funnel.days'), cell: s => (s.kind === 'open' ? <Num value={s.days} as="days" cell={`days@${s.id}`} title={`${name(s)}: ${t('rep.funnel.days').toLowerCase()}`} /> : '—') },
      ]} />
    </Card>
  )
}

/** «<figure>, <whose>» and the key of the list for a row or for the total. */
const rowNum = (nameOf) => (key, label, value, as) => (r, isTotal) => (
  <Num value={value(r)} as={as} cell={isTotal ? key : `${key}@${r.id}`} title={isTotal ? label : `${label}: ${nameOf(r)}`} />
)

export function Managers({ data }) {
  const { people } = useCrm()
  const nameOf = (r) => r.name || people[r.id]?.name || t('rep.nobody')
  const n = rowNum(nameOf)
  const money = data.total.revenue !== null
  const pair = (a, z, aName, zName) => (r, isTotal) => <span className="whitespace-nowrap">{n(a, aName, x => x[a])(r, isTotal)} / {n(z, zName, x => x[z])(r, isTotal)}</span>
  return (
    <Card title={t('rep.tab.managers')} hint={t('rep.man.hint')}>
      <Table minWidth={money ? 980 : 720} rows={data.rows} total={data.rows.length > 1 ? data.total : null} columns={[
        { key: 'name', label: t('rep.filter.who'), cell: (r, isTotal) => (isTotal ? t('rep.total') : nameOf(r)) },
        { key: 'requests', label: t('rep.m.requests'), cell: n('requests', t('rep.m.requests'), r => r.requests) },
        { key: 'answer', label: t('rep.man.answer'), how: t('rep.m.answer.how'), cell: n('answered', t('rep.m.answer'), r => r.answerMin, 'min') },
        { key: 'calls', label: t('rep.man.calls'), how: t('rep.man.calls.how'), cell: pair('reached', 'out', t('rep.m.reach'), t('rep.call.out')) },
        { key: 'lessons', label: t('rep.man.lessons'), how: t('rep.man.lessons.how'), cell: pair('came', 'booked', t('rep.man.came'), t('rep.man.booked')) },
        { key: 'sales', label: t('rep.m.sales'), cell: n('sales', t('rep.m.sales'), r => r.sales) },
        { key: 'conversion', label: t('rep.man.conversion'), how: t('rep.m.conversion.how'), cell: n('bought', t('rep.m.conversion'), r => r.conversion, 'pct') },
        ...(money ? [
          { key: 'revenue', label: t('rep.m.revenue'), cell: n('revenue', t('rep.m.revenue'), r => r.revenue, 'sum') },
          { key: 'collected', label: t('rep.tab.payments'), how: t('rep.m.collected.how'), cell: n('parts', t('rep.m.collected'), r => r.collected, 'pct') },
        ] : []),
        { key: 'idle', label: t('rep.man.idle'), how: t('rep.man.idle.how'), cell: n('idle', t('rep.man.idle'), r => r.idle) },
      ]} />
    </Card>
  )
}

export function Sources({ data }) {
  const nameOf = (r) => (r.id === '~' ? t('rep.src.no_deal') : r.id ? sourceMeta(r.id).label : t('rep.src.none'))
  const n = rowNum(nameOf)
  return (
    <Card title={t('rep.tab.sources')} hint={t('rep.src.hint')}>
      <Table minWidth={680} rows={data.rows} total={data.rows.length > 1 ? data.total : null} columns={[
        { key: 'name', label: t('rep.filter.source'), cell: (r, isTotal) => (isTotal ? t('rep.total') : r.id && r.id !== '~' ? <span className={`text-xs font-medium rounded-full px-2 py-0.5 ${sourceMeta(r.id).color}`}>{nameOf(r)}</span> : nameOf(r)) },
        { key: 'requests', label: t('rep.m.requests'), cell: n('requests', t('rep.m.requests'), r => r.requests) },
        { key: 'came', label: t('rep.man.came'), cell: n('came', t('rep.man.came'), r => r.came) },
        { key: 'bought', label: t('rep.man.bought'), cell: n('bought', t('rep.man.bought'), r => r.bought) },
        { key: 'conversion', label: t('rep.man.conversion'), how: t('rep.m.conversion.how'), cell: n('bought', t('rep.m.conversion'), r => r.conversion, 'pct') },
        { key: 'sales', label: t('rep.src.sales'), cell: n('sales', t('rep.src.sales'), r => r.sales) },
        ...(data.total.revenue !== null ? [{ key: 'revenue', label: t('rep.m.revenue'), cell: n('revenue', t('rep.m.revenue'), r => r.revenue, 'sum') }] : []),
      ]} />
    </Card>
  )
}

export function Losses({ data, onParams }) {
  const nameOf = (r) => inLang(r) || t('rep.loss.no_reason')
  const byId = new Map(data.reasons.map(r => [r.id, r]))
  const open = useContext(ListContext)
  const most = Math.max(1, ...data.reasons.map(r => r.count))
  const groupName = (g) => (g.name ? dataName(g.name) : t({ manager: 'rep.nobody', course: 'rep.loss.no_course', branch: 'rep.loss.no_branch' }[data.group]))
  return (
    <div className="space-y-4">
      <Card title={t('rep.loss.title')} hint={t('rep.loss.hint')}>
        {data.total === 0 ? <p className="text-sm text-slate-500">{t('rep.none')}</p> : (
          <div className="space-y-2">
            {data.reasons.map(r => (
              <BarRow key={r.id} name={nameOf(r)} share={(r.count / most) * 100}>
                <Num value={r.count} cell={`lost@${r.id}`} title={nameOf(r)} /> <span className="text-slate-500">· {Math.round((r.count / data.total) * 100)}%</span>
              </BarRow>
            ))}
          </div>
        )}
      </Card>
      <Card>
        <div className="mb-3"><Switch value={data.group} label={t('rep.loss.title')} onChange={v => onParams({ group: v === 'manager' ? '' : v })} options={['manager', 'course', 'branch'].map(id => [id, t(`rep.loss.${id}`)])} /></div>
        {data.groups.length === 0 ? <p className="text-sm text-slate-500">{t('rep.none')}</p> : (
          <div className="divide-y divide-slate-100">
            {data.groups.map(g => (
              <div key={g.id || 'none'} className="py-3 first:pt-0 last:pb-0">
                <p className="text-sm font-medium text-slate-800 mb-1.5">{groupName(g)} <Num value={g.count} cell={`group@${g.id}`} title={`${groupName(g)}: ${t('rep.loss.count').toLowerCase()}`} className="font-semibold" /></p>
                <div className="flex flex-wrap gap-1.5">
                  {g.reasons.map(r => (
                    <button key={r.id} type="button" onClick={() => open(`lost@${r.id}@${g.id}`, `${groupName(g)}: ${nameOf(byId.get(r.id))}`)}
                      className="btn text-xs rounded-full px-2.5 py-1 bg-slate-100 text-slate-700 hover:bg-blue-50 hover:text-blue-700">
                      {nameOf(byId.get(r.id))} <b className="tabular-nums">{r.count}</b>
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  )
}

export function Payments({ data }) {
  const { people, settings } = useCrm()
  const nameOf = (r) => r.name || people[r.id]?.name || t('rep.nobody')
  const n = rowNum(nameOf)
  const { total } = data
  return (
    <div className="space-y-4">
      {!data.enabled && <Off name={t('rep.tab.payments')} />}
      <div className="sheet grid-cols-2 lg:grid-cols-5">
        {[['plan', 'parts'], ['got', 'got'], ['overdue', 'overdue'], ['expected', 'expected']].map(([k, cell]) => (
          <Tile key={k} label={t(`rep.pay.${k}`)}><Num value={total[k]} as="short" cell={cell} title={t(`rep.pay.${k}`)} /></Tile>
        ))}
        <Tile label={t('rep.m.collected')} how={t('rep.m.collected.how')} className="max-lg:col-span-2"><Num value={total.collected} as="pct" cell="parts" title={t('rep.m.collected')} /></Tile>
      </div>
      <Card title={t('rep.pay.ages')} action={settings?.paymentPlans && <Link to="/crm/payments" className="text-sm font-medium text-blue-600 hover:text-blue-700">{t('rep.pay.open')}</Link>}>
        <div className="space-y-2">
          {data.ages.map(a => (
            <BarRow key={a.id} name={t(`rep.pay.age.${a.id}`)} share={total.overdue ? (a.sum / total.overdue) * 100 : 0} tone="var(--rep-2)">
              <Num value={a.sum} as="sum" cell={`age@${a.id}`} title={`${t('rep.pay.overdue')}: ${t(`rep.pay.age.${a.id}`)}`} /> <span className="text-slate-500">· {a.count}</span>
            </BarRow>
          ))}
        </div>
      </Card>
      <Card title={t('rep.pay.people')}>
        <Table minWidth={720} rows={data.rows} total={data.rows.length > 1 ? total : null} columns={[
          { key: 'name', label: t('rep.filter.who'), cell: (r, isTotal) => (isTotal ? t('rep.total') : nameOf(r)) },
          { key: 'plan', label: t('rep.pay.plan'), cell: n('parts', t('rep.pay.plan'), r => r.plan, 'sum') },
          { key: 'got', label: t('rep.pay.got'), cell: n('got', t('rep.pay.got'), r => r.got, 'sum') },
          { key: 'overdue', label: t('rep.pay.overdue'), cell: n('overdue', t('rep.pay.overdue'), r => r.overdue, 'sum') },
          { key: 'collected', label: t('rep.m.collected'), cell: n('parts', t('rep.m.collected'), r => r.collected, 'pct') },
          { key: 'broken', label: t('rep.pay.broken'), cell: n('broken', t('rep.pay.broken'), r => r.broken) },
        ]} />
      </Card>
      {data.days.length > 0 && (
        <Chart title={t('rep.pay.calendar')} rows={data.days} label={day} full={fullDay} as="sum"
          series={[{ key: 'plan', name: t('rep.pay.plan'), color: 1, cell: r => `due@${r.date}` }, { key: 'got', name: t('rep.pay.got'), color: 3, cell: r => `due@${r.date}` }]} />
      )}
    </div>
  )
}

export function Returns({ data }) {
  const nameOf = (r) => inLang(r) || t('rep.loss.no_reason')
  const n = rowNum(nameOf)
  const col = (key, cell = key) => ({ key, label: t(`rep.ret.${key}`), cell: n(cell, t(`rep.ret.${key}`), r => r[cell]) })
  return (
    <div className="space-y-4">
      {!data.enabled && <Off name={t('rep.tab.returns')} />}
      <Card title={t('rep.tab.returns')} hint={t('rep.ret.hint')}>
        <Table minWidth={840} rows={data.rows} total={data.rows.length > 1 ? data.total : null} columns={[
          { key: 'name', label: t('rep.ret.reason'), cell: (r, isTotal) => (isTotal ? t('rep.total') : nameOf(r)) },
          col('queued'), col('returns'), col('contacted'), col('back'), col('final'), col('sales', 'returnSales'),
          { key: 'returned', label: t('rep.m.returned'), how: t('rep.m.returned.how'), cell: n('returnSales', t('rep.m.returned'), r => r.returned, 'pct') },
          ...(data.total.revenue !== null ? [{ key: 'revenue', label: t('rep.m.revenue'), cell: n('returnRevenue', t('rep.m.revenue'), r => r.revenue, 'sum') }] : []),
        ]} />
      </Card>
    </div>
  )
}

export function Calls({ data }) {
  const { people } = useCrm()
  const nameOf = (r) => r.name || people[r.id]?.name || t('rep.call.nobody')
  const n = rowNum(nameOf)
  const { total } = data
  const hour = (r) => String(r.hour).padStart(2, '0')
  const busy = data.hours.filter(h => h.accepted + h.missed + h.out)
  const hours = busy.length ? data.hours.slice(Math.min(9, busy[0].hour), Math.max(18, busy.at(-1).hour) + 1) : []
  const series = [['out', 1], ['missed', 2], ['accepted', 3]].map(([key, color]) => ({ key, color, name: t(`rep.call.${key}`), cell: r => `${key}#${r.hour}` }))
  return (
    <div className="space-y-4">
      {!data.enabled && <Off name={t('rep.tab.calls')} />}
      <div className="sheet grid-cols-2 lg:grid-cols-5">
        <Tile label={t('rep.call.accepted')}><Num value={total.accepted} cell="accepted" title={t('rep.call.accepted')} /></Tile>
        <Tile label={t('rep.call.missed')}><Num value={total.missed} cell="missed" title={t('rep.call.missed')} /></Tile>
        <Tile label={t('rep.call.back')} how={t('rep.call.back.how')} more={<><Num value={total.calledBack} cell="calledBack" title={t('rep.call.called_back')} /> {t('rep.call.called_back')}</>}>
          <Num value={total.backMin} as="min" cell="calledBack" title={t('rep.call.back')} />
        </Tile>
        <Tile label={t('rep.call.not_called')}><Num value={total.notCalledBack} cell="notCalledBack" title={t('rep.call.not_called')} /></Tile>
        <Tile className="max-lg:col-span-2" label={t('rep.m.reach')} how={t('rep.m.reach.how')} more={<><Num value={total.reached} cell="reached" title={t('rep.m.reach')} /> {t('rep.of')} <Num value={total.out} cell="out" title={t('rep.call.out')} /></>}>
          <Num value={total.reach} as="pct" cell="reached" title={t('rep.m.reach')} />
        </Tile>
      </div>
      {hours.length > 0 && <Chart title={t('rep.call.hours')} hint={t('rep.daily.hint')} rows={hours} stacked series={series} label={hour} full={r => t('rep.call.hour', { h: hour(r) })} />}
      <Card title={t('rep.tab.managers')}>
        <Table minWidth={760} rows={data.rows} total={data.rows.length > 1 ? total : null} columns={[
          { key: 'name', label: t('rep.filter.who'), cell: (r, isTotal) => (isTotal ? t('rep.total') : nameOf(r)) },
          { key: 'accepted', label: t('rep.call.accepted'), cell: n('accepted', t('rep.call.accepted'), r => r.accepted) },
          { key: 'missed', label: t('rep.call.missed'), cell: n('missed', t('rep.call.missed'), r => r.missed) },
          { key: 'back', label: t('rep.call.back'), cell: n('calledBack', t('rep.call.back'), r => r.backMin, 'min') },
          { key: 'out', label: t('rep.call.out'), cell: n('out', t('rep.call.out'), r => r.out) },
          { key: 'reach', label: t('rep.m.reach'), how: t('rep.m.reach.how'), cell: n('reached', t('rep.m.reach'), r => r.reach, 'pct') },
          { key: 'talk', label: t('rep.call.talk'), cell: n('talk', t('rep.call.talk'), r => r.talkSec || null, 'sec') },
        ]} />
      </Card>
    </div>
  )
}

export function Ai({ data }) {
  const share = (n) => (n === null ? null : t('rep.ai.share', { n: FORMAT.count(n) }))
  return (
    <div className="space-y-4">
      {!data.enabled && <Off name={t('rep.tab.ai')} />}
      <div className="sheet grid-cols-2 lg:grid-cols-4">
        <Tile label={t('rep.ai.talks')} how={t('rep.ai.talks.how')}><Num value={data.talks} cell="talks" title={t('rep.ai.talks')} /></Tile>
        <Tile label={t('rep.ai.booked')} more={share(data.bookedShare)}><Num value={data.booked} cell="aiBooked" title={t('rep.ai.booked')} /></Tile>
        <Tile label={t('rep.ai.handed')} more={share(data.handedShare)}><Num value={data.handed} cell="handed" title={t('rep.ai.handed')} /></Tile>
        <Tile label={t('rep.ai.sales')} how={t('rep.ai.sales.how')}><Num value={data.sales} cell="aiSales" title={t('rep.ai.sales')} /></Tile>
      </div>
      {data.channels.length > 1 && (
        <Card title={t('rep.ai.channels')}>
          <div className="space-y-2">
            {data.channels.map(c => <BarRow key={c.id} name={sourceMeta(c.id).label} share={(c.talks / data.talks) * 100}><Num value={c.talks} cell={`talks@${c.id}`} title={sourceMeta(c.id).label} /></BarRow>)}
          </div>
        </Card>
      )}
    </div>
  )
}
