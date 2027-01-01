// Every task, not only today's: whose, by state — overdue first.

import { useState, useMemo } from 'react'
import { Link } from 'react-router-dom'
import { ArrowLeft, CheckSquare, Square } from 'lucide-react'
import { crm, formatDue, dueState, DUE_TEXT, taskText } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive } from './useLive'
import { useCrm, Spinner, Failed, Stale, PageHead, Empty } from './common'
import { NextTaskDialog } from './TaskDialogs'

function bucketOf(task) {
  if (task.doneAt) return 'done'
  const state = dueState(task.dueAt)
  if (state !== 'later') return state
  const tomorrow = new Date()
  tomorrow.setHours(47, 59, 59, 999)
  return new Date(task.dueAt) <= tomorrow ? 'tomorrow' : 'later'
}
const BUCKETS = { overdue: 'text-red-600', today: 'text-amber-700', tomorrow: 'text-slate-800', later: 'text-slate-500', done: 'text-slate-500' }

export default function CrmTasks({ onOpenLead }) {
  const { me, can, staff, people, settings } = useCrm()
  const [assignee, setAssignee] = useState('me')
  const [status, setStatus] = useState('open')
  const [closing, setClosing] = useState(null)
  const { data: tasks, error, reload } = useLive(() => crm.tasks({ assigneeId: assignee, status }), `${assignee}:${status}`, ['crm_tasks'])

  const toggle = async (task) => {
    if (!task.doneAt && task.needsNext) return setClosing(task)
    try { await crm.updateTask(task.id, { done: !task.doneAt }) } catch (err) { toast(err.message, 'error') }
    reload()
  }
  const grouped = useMemo(() => {
    const g = {}
    for (const x of tasks || []) (g[bucketOf(x)] ||= []).push(x)
    return g
  }, [tasks])

  return (
    <div className="space-y-3">
      <PageHead title={<span className="flex items-center gap-2"><Link to="/crm" aria-label={t('crm.back')} title={t('crm.back')} className="p-2 -ml-2 rounded-xl text-slate-500 hover:text-slate-900 hover:bg-white"><ArrowLeft size={22} /></Link>{t('crm.tasks.title')}</span>}>
        <div className="flex flex-wrap gap-2 items-center">
        {can.assign && (
          <select value={assignee} onChange={e => setAssignee(e.target.value)} aria-label={t('crm.today.whose')}
            className="h-9 bg-white border border-slate-200 text-sm rounded-xl px-2.5 max-w-[200px] focus:outline-none focus:ring-2 focus:ring-blue-500">
            <option value="me">{t('crm.today.mine')}</option>
            <option value="all">{t('crm.today.all')}</option>
            {staff.filter(e => e._docId !== me).map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
          </select>
        )}
        <div className="seg" role="group">
          {['open', 'overdue', 'done'].map(id => (
            <button key={id} type="button" aria-pressed={status === id} onClick={() => setStatus(id)}>
              {t(`crm.tasks.${id}`)}
            </button>
          ))}
        </div>
        </div>
      </PageHead>

      {!tasks ? (error ? <Failed error={error} onRetry={reload} /> : <Spinner />) : (
        <>
          <Stale error={error} onRetry={reload} />
          {tasks.length === 0 && (
            <div className="glass-card"><Empty title={t(status === 'done' ? 'crm.tasks.none_done' : 'crm.tasks.none')} /></div>
          )}
          {Object.keys(BUCKETS).filter(b => grouped[b]).map(b => (
            <section key={b} className="glass-card px-4 py-3">
              <h3 className="flex items-baseline gap-2 pt-1 mb-1"><span className={`display text-3xl ${BUCKETS[b]}`}>{grouped[b].length}</span><span className="text-sm text-slate-700">{t(`crm.tasks.bucket_${b}`)}</span></h3>
              <ul className="divide-y divide-slate-100">
                {grouped[b].map(x => (
                  <li key={x.id} className="flex items-start gap-1 py-1.5">
                    <button type="button" onClick={() => toggle(x)} aria-label={t(x.doneAt ? 'crm.task.undo' : 'crm.done')} title={t(x.doneAt ? 'crm.task.undo' : 'crm.done')} className="p-2 -ml-2 text-slate-400 hover:text-blue-600">
                      {x.doneAt ? <CheckSquare size={18} className="text-emerald-500" /> : <Square size={18} />}
                    </button>
                    <div className="flex-1 min-w-0 py-1">
                      <p className={`text-sm ${x.doneAt ? 'line-through text-slate-400' : 'text-slate-800'}`}>{taskText(x.text)}</p>
                      <div className="flex flex-wrap gap-x-3 text-xs text-slate-500 mt-0.5">
                        <span className={x.doneAt ? '' : DUE_TEXT[dueState(x.dueAt)]}>{formatDue(x.dueAt)}</span>
                        {assignee !== 'me' && <span>{people[x.assigneeId]?.name || '—'}</span>}
                        {x.leadId && <button type="button" onClick={() => onOpenLead(x.leadId)} className="text-blue-600 hover:underline truncate max-w-[240px]">{x.leadTitle || t('crm.deal')}</button>}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </>
      )}
      {closing && (
        <NextTaskDialog leadId={closing.leadId} name={closing.leadTitle} task={closing} required={!!settings?.nextTask} me={me} staff={staff} assigneeId={closing.assigneeId}
          onClose={() => setClosing(null)} onDone={() => { setClosing(null); reload() }}
          onCloseDeal={() => { setClosing(null); onOpenLead(closing.leadId) }} />
      )}
    </div>
  )
}
