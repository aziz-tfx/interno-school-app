// Kanban board of one funnel: a column per stage, deals as cards. Every card
// says what to do next. On a computer cards are dragged between columns and
// empty stages shrink to a strip; on a phone one stage fills the screen,
// stages are swiped and changed by the button on the card. Updates from other
// people arrive live, but never while a card is being dragged.

import { useState, useEffect, useRef, useMemo } from 'react'
import { Loader, AlertCircle, CalendarClock, Phone, ArrowRightLeft } from 'lucide-react'
import {
  crm, sourceMeta, formatPhone, formatSum, formatDue, dueState, ago, bookingGaps, dataName, isPostpay, payState, formatDay, ruleOf, DUE_TEXT,
} from '../../backend/crm'
import { shortSum } from '../../utils/debts'
import { workMinutes } from '../../utils/workTime'
import { stuckSince } from '../../utils/crmRules'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useLive, useMinute } from './useLive'
import { useCrm, Spinner, Failed, Stale } from './common'

const PAGE = 50
const MAX_PAGE = 200 // the server's limit per stage
const NO_RESPONSE_ALERT_MIN = 15 // a new lead nobody answered for this long gets a red mark

export default function CrmBoard({ pipeline, query, onOpenLead, onMove, onPickStage, stageLocked, onCounts, refreshKey }) {
  const { can } = useCrm()
  const [loaded, setLoaded] = useState({}) // stage id → how many cards «Показать ещё» has brought
  const [loadingMore, setLoadingMore] = useState(null)
  const [dragOver, setDragOver] = useState(null)
  const [dragging, setDragging] = useState(false)
  const hold = useRef(false)
  useMinute()

  const filters = { pipelineId: pipeline.id, ...query }
  const key = JSON.stringify(filters)
  useEffect(() => { setLoaded({}) }, [key])

  const { data, error, loading, reload, setData } = useLive(async () => {
    const perStage = Math.min(MAX_PAGE, Math.max(PAGE, ...Object.values(loaded)))
    const board = await crm.board({ ...filters, perStage })
    onCounts(board.openCounts)
    return board
  }, key, ['crm_leads', 'crm_tasks'], { hold })
  useEffect(() => { if (refreshKey) reload() }, [refreshKey]) // eslint-disable-line react-hooks/exhaustive-deps

  const setStages = (fn) => setData(b => ({ ...b, stages: fn(b.stages) }))
  const stages = data?.stages

  const loadMore = async (stage) => {
    setLoadingMore(stage.id)
    try {
      const { items } = await crm.leads({ ...filters, stageId: stage.id, sort: 'updated', offset: stage.leads.length, limit: PAGE })
      setLoaded(l => ({ ...l, [stage.id]: stage.leads.length + items.length }))
      setStages(all => all.map(c => (c.id === stage.id
        ? { ...c, leads: [...c.leads, ...items.filter(i => !c.leads.some(l => l.id === i.id))] } : c)))
    } catch (err) {
      toast(err.message, 'error')
    }
    setLoadingMore(null)
  }

  // Optimistic: move the card now; the page saves (or asks first) and a
  // refresh puts it back if that fails or is cancelled.
  const drop = (stageId, leadId) => {
    setDragOver(null)
    const from = stages.find(c => c.leads.some(l => l.id === leadId))
    const to = stages.find(c => c.id === stageId)
    if (!from || !to || from.id === to.id) return
    const lead = from.leads.find(l => l.id === leadId)
    if (stageLocked(lead, to)) { onMove(lead, to); return } // it says why
    const filled = lead.amount > 0 ? 1 : 0
    setStages(all => all.map(c => {
      if (c.id === from.id) return { ...c, leads: c.leads.filter(l => l.id !== leadId), count: c.count - 1, amount: c.amount - (lead.amount || 0), withAmount: c.withAmount - filled }
      if (c.id === to.id) return { ...c, leads: [{ ...lead, stageId }, ...c.leads], count: c.count + 1, amount: c.amount + (lead.amount || 0), withAmount: c.withAmount + filled }
      return c
    }))
    onMove(lead, to)
  }
  const drag = {
    start: (e, lead) => {
      e.dataTransfer.setData('text/lead-id', lead.id)
      e.dataTransfer.effectAllowed = 'move'
      hold.current = true
      setDragging(true)
    },
    end: () => { hold.current = false; setDragging(false); setDragOver(null) },
  }

  if (!stages) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  return (
    <div className="flex-1 min-h-0 flex flex-col gap-2">
      <Stale error={error} onRetry={reload} />
      <Stages stages={stages} dim={loading} dragOver={dragOver} dragging={dragging}
        dropProps={(stage) => ({
          onDragOver: e => { e.preventDefault(); setDragOver(stage.id) },
          onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setDragOver(d => (d === stage.id ? null : d)) },
          onDrop: e => { e.preventDefault(); drag.end(); drop(stage.id, e.dataTransfer.getData('text/lead-id')) },
        })}
        renderCard={(lead, stage) => (
          <LeadCard key={lead.id} lead={lead} stage={stage} canMove={can.write && !(isPostpay(lead) && stageLocked(lead))} drag={drag}
            onOpen={() => onOpenLead(lead.id)} onPickStage={() => onPickStage(lead)} />
        )}
        footer={(stage) => stage.leads.length < stage.count && (
          <button type="button" onClick={() => loadMore(stage)} disabled={loadingMore === stage.id}
            className="w-full text-xs text-blue-600 hover:text-blue-700 py-2 disabled:opacity-50">
            {loadingMore === stage.id ? <Loader size={14} className="animate-spin mx-auto" /> : t('crm.show_more', { n: stage.count - stage.leads.length })}
          </button>
        )} />
    </div>
  )
}

function Stages({ stages, dim, dragOver, dragging, dropProps, renderCard, footer }) {
  const board = useRef(null)
  const tabs = useRef(null)
  const [current, setCurrent] = useState(null) // phones: the stage on screen
  const shown = stages.find(s => s.id === current) || stages.find(s => s.count > 0) || stages[0]

  // Phones open on the first stage that has deals
  const first = useRef(true)
  useEffect(() => {
    if (!first.current || !shown || window.innerWidth >= 768) return
    first.current = false
    goTo(shown.id, 'instant')
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  const goTo = (id, behavior = 'smooth') => {
    const el = board.current?.querySelector(`[data-stage-id="${id}"]`)
    if (el) board.current.scrollTo({ left: el.offsetLeft - board.current.offsetLeft, behavior })
    setCurrent(id)
  }
  // Swiping moves the chosen stage above the board, too
  const onScroll = () => {
    if (window.innerWidth >= 768) return
    const el = board.current
    const stage = stages[Math.round(el.scrollLeft / el.clientWidth)]
    if (stage && stage.id !== current) setCurrent(stage.id)
  }
  useEffect(() => {
    const tab = tabs.current?.querySelector('[aria-selected="true"]')
    if (tab) tabs.current.scrollTo({ left: tab.offsetLeft - tabs.current.offsetLeft - 60, behavior: 'smooth' })
  }, [shown?.id])

  return (
    <>
      <div ref={tabs} role="tablist" aria-label={t('crm.stages')} className="md:hidden flex gap-1.5 overflow-x-auto no-scrollbar shrink-0">
        {stages.map(s => (
          <button key={s.id} type="button" role="tab" aria-selected={s.id === shown?.id} onClick={() => goTo(s.id)}
            className={`shrink-0 px-3 py-1.5 rounded-lg text-xs border ${s.id === shown?.id ? 'bg-blue-600 text-white border-transparent font-medium' : 'bg-white/70 border-slate-200 text-slate-600'}`}>
            {dataName(s.name)} · {s.count}
          </button>
        ))}
      </div>
      <div ref={board} onScroll={onScroll} data-testid="crm-board"
        className={`flex-1 min-h-0 flex gap-2 overflow-x-auto max-md:snap-x max-md:snap-mandatory max-md:no-scrollbar transition-opacity ${dim ? 'opacity-60' : ''}`}>
        {stages.map(stage => {
          const strip = stage.count === 0
          const over = dragOver === stage.id
          return (
            <section key={stage.id} data-stage={stage.name} data-stage-id={stage.id} data-strip={strip || undefined} aria-label={`${dataName(stage.name)}: ${stage.count}`} {...dropProps(stage)}
              className={`min-h-0 flex flex-col rounded-xl border transition-colors w-full shrink-0 snap-start snap-always ${
                strip ? `md:w-9 ${dragging ? 'md:border-dashed' : ''}` : 'md:w-auto md:min-w-0 md:flex-[1_0_214px] md:max-w-[320px]'
              } ${over ? 'bg-blue-50 border-blue-400' : 'bg-white/40 border-slate-200'}`}>
              {strip && (
                <div className="hidden md:flex flex-1 min-h-0 flex-col items-center gap-2 pt-2 overflow-hidden" title={dataName(stage.name)}>
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ background: stage.color || '#94a3b8' }} />
                  <span className="text-xs text-slate-400">0</span>
                  <span className="text-xs text-slate-500 [writing-mode:vertical-rl] whitespace-nowrap">{dataName(stage.name)}</span>
                </div>
              )}
              <header className={`px-2.5 pt-2 pb-1.5 shrink-0 ${strip ? 'md:hidden' : ''}`}>
                <div className="flex items-center gap-1.5">
                  <span className="w-2 h-2 rounded-full shrink-0" style={{ background: stage.color || '#94a3b8' }} />
                  <h3 className="text-[13px] font-semibold text-slate-800 truncate" title={dataName(stage.name)}>{dataName(stage.name)}</h3>
                  <span className="text-xs text-slate-500 ml-auto shrink-0">{stage.count}</span>
                </div>
                {stage.amount > 0 && (
                  <p className="text-[11px] text-slate-500 truncate" title={formatSum(stage.amount)}>
                    {stage.withAmount < stage.count ? t('crm.board.sum_part', { sum: shortSum(stage.amount), n: stage.withAmount, total: stage.count }) : shortSum(stage.amount)}
                  </p>
                )}
              </header>
              <div className={`flex-1 min-h-0 overflow-y-auto px-1.5 pb-1.5 space-y-1.5 ${strip ? 'md:hidden' : ''}`}>
                {stage.leads.length === 0 && <p className="text-sm text-slate-400 text-center py-10">{t('crm.board.empty')}</p>}
                {stage.leads.map(lead => renderCard(lead, stage))}
                {footer(stage)}
              </div>
            </section>
          )
        })}
      </div>
    </>
  )
}

function LeadCard({ lead, stage, canMove, drag, onOpen, onPickStage }) {
  const { people, courses, branchName, settings, pipelines } = useCrm()
  const owner = people[lead.responsibleId]?.name
  const funnel = pipelines.find(p => p.id === stage.pipelineId)?.code
  const isReturn = funnel === 'return'
  const norm = ruleOf(settings, 'response_time') // minutes of working time
  // only inbound leads (landing, channels) — not deals a manager typed in
  const waiting = !lead.createdBy && !lead.firstResponseAt && stage.kind === 'open'
    && !isReturn && (norm ? workMinutes(lead.createdAt, Date.now(), settings.workHours) > norm.minutes
      : Date.now() - Date.parse(lead.createdAt) >= NO_RESPONSE_ALERT_MIN * 60_000)
  const stuck = funnel === 'sales' && ruleOf(settings, 'stuck')
  const deadline = stuck && stuckSince(stage.code, lead.stageChangedAt, stuck, settings.workHours) // null — no norm for this stage
  const late = deadline && deadline < new Date()
  const phone = lead.contact?.phones?.[0]
  const about = useMemo(
    () => [courses.find(c => c.id === lead.courseId)?.name, branchName(lead.branchId)].filter(Boolean).join(' · '),
    [courses, lead.courseId, lead.branchId, branchName]
  )
  const name = lead.contact?.name || lead.title || t('crm.no_name')
  const due = lead.nextTaskAt && dueState(lead.nextTaskAt)
  const open = stage.kind === 'open'
  const postpay = open && isPostpay(lead) ? lead.saleState : null

  return (
    <article draggable={canMove} data-testid="lead-card" data-lead={lead.id}
      onDragStart={e => drag.start(e, lead)} onDragEnd={drag.end}
      onClick={onOpen}
      className="group relative bg-white rounded-lg px-2.5 py-2 border border-slate-200 hover:border-blue-300 hover:shadow-sm focus-within:border-blue-400 cursor-pointer select-none max-md:px-3 max-md:py-3">
      <div className="flex items-baseline gap-2">
        <button type="button" onClick={e => { e.stopPropagation(); onOpen() }}
          className="flex-1 min-w-0 truncate text-left text-[13px] max-md:text-sm font-semibold text-slate-900 leading-[18px]" title={lead.title && lead.title !== name ? `${name} — ${lead.title}` : name}>{name}</button>
        {lead.amount > 0 && <span className="text-xs text-slate-600 shrink-0" title={formatSum(lead.amount)}>{shortSum(lead.amount)}</span>}
      </div>
      <p className="text-xs text-slate-500 truncate leading-4" title={about}>{about || t('crm.board.no_course')}</p>
      {/* the phone takes this line's place while the card is pointed at */}
      <p className="text-xs text-slate-500 truncate leading-4">
        <span className={phone ? 'md:group-hover:hidden md:group-focus-within:hidden' : ''}>{lead.source && `${sourceMeta(lead.source).label} · `}{owner || t('crm.nobody')}</span>
        {phone && (
          <span className="hidden md:group-hover:inline md:group-focus-within:inline text-slate-700">{formatPhone(phone)}</span>
        )}
      </p>
      {postpay && <PayLine s={postpay} frozen={stage.code === 'frozen'} />}
      {open && (due || !postpay) && (
        <p className={`flex items-center gap-1 text-xs leading-4 mt-1 ${due ? DUE_TEXT[due] : 'text-red-600 font-medium'}`} data-testid="card-task"
          title={lead.nextTaskText ? `${t(`crm.due.${due}`)}: ${lead.nextTaskText}` : t('crm.board.no_task_hint')}>
          {due ? <CalendarClock size={12} className="shrink-0" /> : <AlertCircle size={12} className="shrink-0" />}
          <span className="truncate">{due ? `${formatDue(lead.nextTaskAt)}${lead.nextTaskText ? ` · ${lead.nextTaskText}` : ''}` : t('crm.no_task')}</span>
        </p>
      )}
      {waiting && (
        <p className="text-xs leading-4 text-red-600 truncate" title={t('crm.board.no_answer_hint')}>{t('crm.board.no_answer', { time: ago(lead.createdAt) })}</p>
      )}
      {late && !waiting && <p className="text-xs leading-4 text-amber-700 truncate" title={t('crm.board.stuck_hint')} data-testid="card-stuck">{t('crm.board.stuck', { time: ago(lead.stageChangedAt) })}</p>}
      {isReturn && lead.returnOn && stage.code === 'postponed' && <p className="text-xs leading-4 text-slate-600">{t('crm.ret.on', { date: formatDay(lead.returnOn, true) })}</p>}
      {bookingGaps(lead, stage).map(g => <p key={g} className="text-xs leading-4 text-amber-700 truncate" title={g}>{g}</p>)}
      {/* phones: no dragging, no pointer */}
      <div className="md:hidden flex gap-2 mt-2.5" onClick={e => e.stopPropagation()}>
        {phone && (
          <a href={`tel:+${phone}`} className="btn flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium bg-blue-50 text-blue-700"><Phone size={14} /> {t('crm.call')}</a>
        )}
        {canMove && (
          <button type="button" onClick={onPickStage} className="flex-1 inline-flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-medium border border-slate-200 text-slate-700"><ArrowRightLeft size={14} /> {t('crm.stage')}</button>
        )}
      </div>
    </article>
  )
}

/** What is with the payment: a deal the schedule moves has this instead of «Нет задачи». */
function PayLine({ s, frozen }) {
  const state = payState(s, frozen)
  const mark = 'text-[11px] font-medium rounded px-1.5 leading-[18px]'
  return (
    <p className="flex flex-wrap items-center gap-1 mt-1" data-testid="card-pay">
      <span className={`${mark} ${state.cls}`}>{state.text}</span>
      {s.next?.amount > 0 && s.next.amount !== s.rest && <span className="text-xs text-slate-600">{t('crm.pay.next_sum', { sum: shortSum(s.next.amount) })}</span>}
      {s.promise && <span className={`${mark} bg-blue-50 text-blue-700`}>{t('crm.pay.promise_till', { date: formatDay(s.promise.date, true) })}</span>}
      {s.broken && <span className={`${mark} bg-red-50 text-red-700`}>{t('crm.pay.broken')}</span>}
      {s.risk && <span className={`${mark} bg-red-600 text-white`}>{t('crm.pay.risk')}</span>}
    </p>
  )
}
