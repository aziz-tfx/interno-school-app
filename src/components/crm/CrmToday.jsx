// The first screen of the CRM: what to do now. Heads can look at a colleague's
// day or at everybody's and see who is falling behind.

import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { ListChecks } from 'lucide-react'
import { tr as t } from '../../i18n'
import { useCrm, PageHead } from './common'
import TodayQueue, { useToday } from './TodayQueue'
import { LinePeople } from './LineToggle'

export default function CrmToday({ who, onWho, refreshKey, onOpenLead, onPayment, dealsOf }) {
  const { me, staff, people } = useCrm()
  const live = useToday(who)
  const { data, reload } = live
  useEffect(() => { if (refreshKey) reload() }, [refreshKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const team = (data?.team || []).filter(r => r.open > 0)

  return (
    <div className="space-y-5">
      <PageHead title={t('crm.nav.today')}>
        <div className="flex items-center gap-3 max-md:w-full max-md:justify-between">
        {data?.team && (
          <select value={who} onChange={e => onWho(e.target.value)} aria-label={t('crm.today.whose')}
            className="h-9 bg-white border border-slate-200 text-sm rounded-xl pl-3 max-w-[220px] hover:border-slate-400">
            <option value="me">{t('crm.today.mine')}</option>
            <option value="all">{t('crm.today.all')}</option>
            {staff.filter(e => e._docId !== me).map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
          </select>
        )}
        <Link to="/crm/tasks" className="flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:text-blue-700 py-2">
          <ListChecks size={16} /> {t('crm.today.all_tasks')}
        </Link>
        </div>
      </PageHead>

      {data?.line && <LinePeople line={data.line} people={people} onChanged={reload} />}
      <TodayQueue live={live} who={who} onOpenLead={onOpenLead} onPayment={onPayment} withPayments />

      {who === 'all' && team.length > 0 && (
        <section className="glass-card overflow-x-auto">
          <h3 className="display text-lg px-4 pt-4 pb-1 text-slate-900">{t('crm.team.title')}</h3>
          <table className="table-cards w-full text-sm">
            <thead>
              <tr className="text-left text-xs text-slate-500">
                <th className="px-3 md:px-4 py-2 font-medium">{t('crm.team.person')}</th>
                {['open', 'unanswered', 'noTask', 'overdue'].map(k => <th key={k} className="px-3 md:px-4 py-2 font-medium text-right">{t(`crm.team.${k}`)}</th>)}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {team.map(r => {
                const id = r.responsibleId || 'none'
                const bad = (n, filter) => (n > 0
                  ? <Link to={dealsOf(id, filter)} className="text-red-600 font-medium hover:underline">{n}</Link> : <span className="text-slate-400">0</span>)
                return (
                  <tr key={id}>
                    <td data-card="title" className="px-3 md:px-4 py-2 text-slate-800">{people[r.responsibleId]?.name || t('crm.nobody')}</td>
                    <td className="px-3 md:px-4 py-2 text-right"><Link to={dealsOf(id)} className="text-slate-700 hover:underline">{r.open}</Link></td>
                    <td className="px-3 md:px-4 py-2 text-right">{bad(r.unanswered)}</td>
                    <td className="px-3 md:px-4 py-2 text-right">{bad(r.noTask, 'none')}</td>
                    <td className="px-3 md:px-4 py-2 text-right">{bad(r.overdue, 'overdue')}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </section>
      )}
    </div>
  )
}
