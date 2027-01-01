// «Сверка»: one month in amoCRM, the CRM and «Финансы» side by side, and the
// way from one number to the other, reason by reason.

import { formatSum } from '../../../backend/crm'
import { tr as t } from '../../../i18n'
import { Num, Card, Table, FORMAT } from './ui'

const ROWS = [
  ['requests', 'count', 'rep.m.requests', 'rep.m.requests.how'], ['sales', 'count', 'rep.m.sales', 'rep.rec.sales.how'], ['revenue', 'sum', 'rep.m.revenue', 'rep.rec.revenue.how'],
  ['eventConversion', 'pct', 'rep.m.eventConversion', 'rep.m.eventConversion.how'], ['answerMin', 'min', 'rep.m.answer', 'rep.rec.answer.how'],
  ['callsIn', 'count', 'rep.rec.callsIn', 'rep.rec.calls.how'], ['callsOut', 'count', 'rep.rec.callsOut', 'rep.rec.calls.how'],
]
// amoCRM answers these with a number alone
const NO_LIST = ['answerMin', 'callsIn', 'callsOut']
// where each explanation starts and ends
const BRIDGES = [['requests', 'amo', 'crm'], ['sales', 'amo', 'finance'], ['sales', 'crm', 'finance'], ['revenue', 'amo', 'finance'], ['revenue', 'crm', 'finance']]

export default function Reconcile({ data }) {
  const side = { amo: t('rep.source.amo'), crm: t('rep.source.crm'), finance: t('rep.rec.finance') }
  const { figures } = data
  return (
    <div className="space-y-4">
      <Card title={t('rep.rec.title')} hint={t('rep.rec.hint')}>
        {data.amoError && <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2 mb-3">{t(`rep.rec.amo.${data.amoError}`)}</p>}
        <Table rowKey="0" minWidth={560} rows={ROWS} columns={[
          { key: 'name', label: t('rep.rec.figure'), cell: ([, , label, how]) => <>{t(label)}<span className="block text-xs text-slate-500 font-normal max-w-md">{t(how)}</span></> },
          ...['amo', 'crm', 'finance'].map(s => ({ key: s, label: side[s], cell: ([key, as, label]) => <Num value={figures[key][s]} as={as} cell={s === 'amo' && NO_LIST.includes(key) ? null : `${key}@${s}`} title={`${t(label)}: ${side[s]}`} /> })),
        ]} />
        {data.amoScreen && <p className="text-xs text-slate-600 mt-3">{t('rep.rec.amo_screen', { sales: data.amoScreen.sales, revenue: formatSum(data.amoScreen.revenue) })}</p>}
        {data.cancelled.count > 0 && <p className="text-xs text-slate-600 mt-2">{t('rep.rec.cancelled')}: <Num value={data.cancelled.sum} as="sum" cell="cancelled" title={t('rep.rec.cancelled')} /></p>}
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        {BRIDGES.filter(([metric, from]) => figures[metric][from] !== null).map(([metric, from, to]) => {
          const money = metric === 'revenue'
          const as = money ? 'sum' : 'count'
          const list = data.reasons.filter(r => r.metric === metric && r.side === from && (money ? r.sum : r.count))
          const name = t(`rep.m.${metric}`)
          const line = 'flex items-baseline justify-between gap-3 py-2 text-sm'
          return (
            <Card key={metric + from} title={t('rep.rec.bridge', { metric: name, from: side[from], to: side[to] })}>
              <div className="divide-y divide-slate-100" data-testid={`bridge-${metric}-${from}`}>
                <p className={`${line} font-semibold text-slate-900`}><span>{side[from]}</span><span className="tabular-nums whitespace-nowrap">{FORMAT[as](figures[metric][from])}</span></p>
                {list.length === 0 && <p className="py-2 text-sm text-slate-500">{t('rep.rec.same')}</p>}
                {list.map((r) => {
                  const label = t(metric === 'requests' ? `rep.rec.why.requests.${r.code}` : `rep.rec.why.${r.code}`)
                  const value = money ? r.sum : r.count
                  return (
                    <p key={r.cell} className={line}>
                      <span className="text-slate-700">{label}</span>
                      <span className="whitespace-nowrap text-slate-800">{value > 0 ? '+' : '−'}<Num value={Math.abs(value)} as={as} cell={r.cell} title={label} /></span>
                    </p>
                  )
                })}
                <p className={`${line} font-semibold text-slate-900`}><span>{side[to]}</span><span className="tabular-nums whitespace-nowrap">{FORMAT[as](figures[metric][to])}</span></p>
              </div>
            </Card>
          )
        })}
      </div>
    </div>
  )
}
