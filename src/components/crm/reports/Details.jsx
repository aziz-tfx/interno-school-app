// The list a number is made of. A deal opens in the side panel over the
// report; the list waits under it.

import { useState, useEffect } from 'react'
import { ChevronRight, Loader } from 'lucide-react'
import { crm, formatSum, formatDay, formatPhone, sourceMeta, dataName, duration, secondsText } from '../../../backend/crm'
import { tr as t } from '../../../i18n'
import { toast } from '../../Toaster'
import Modal from '../../Modal'
import { useCrm, Spinner, Failed, quietBtn } from '../common'

/** @param query { report, params, cell, title } */
export default function Details({ query, hidden, onClose, onOpenLead }) {
  const [state, setState] = useState({ items: null, total: 0, error: null })
  const [busy, setBusy] = useState(false)
  const load = (offset = 0) => crm.reportItems(query.report, { ...query.params, cell: query.cell, offset })
  const first = () => {
    setState({ items: null, total: 0, error: null })
    return load().then(r => ({ ...r, error: null }), error => ({ items: null, total: 0, error }))
  }
  useEffect(() => {
    let here = true
    first().then(s => here && setState(s))
    return () => { here = false }
  }, [query]) // eslint-disable-line react-hooks/exhaustive-deps
  const more = async () => {
    setBusy(true)
    try {
      const r = await load(state.items.length)
      setState(s => ({ ...s, items: [...s.items, ...r.items], total: r.total }))
    } catch (err) { toast(err.message, 'error') } finally { setBusy(false) }
  }
  const { items, total, error } = state
  return (
    <Modal isOpen={!hidden} onClose={onClose} title={query.title} size="lg" closeOnEscape>
      {error ? <Failed error={error} onRetry={() => first().then(setState)} /> : !items ? <Spinner /> : (
        <div className="crm space-y-3" data-testid="report-list">
          <p className="text-sm text-slate-500">{items.length ? t('rep.list.total', { n: total }) : t('rep.list.empty')}</p>
          <ul className="divide-y divide-slate-100">
            {items.map((i, n) => <Row key={`${i.leadId || i.paymentId || i.call?.id || i.amoId || ''}:${n}`} item={i} onOpenLead={onOpenLead} />)}
          </ul>
          {items.length < total && (
            <button type="button" onClick={more} disabled={busy} className={`${quietBtn} w-full`}>{busy && <Loader size={14} className="animate-spin" />}{t('rep.list.more')}</button>
          )}
        </div>
      )}
    </Modal>
  )
}

function Row({ item: i, onOpenLead }) {
  const { people } = useCrm()
  const name = i.contactName || i.studentName || i.amoName || i.title || (i.call?.phone && formatPhone(i.call.phone)) || '—'
  // what this line is in the number
  const facts = [
    i.call && (i.call.talkSec ? t('rep.list.talk', { time: secondsText(i.call.talkSec) }) : t('rep.list.no_talk')),
    i.minutes !== null && duration(Math.round(i.minutes)),
    i.days !== null && t('rep.list.days', { n: i.days }),
    i.replies !== null && t('rep.list.replies', { n: i.replies }),
    i.soldOn && t('rep.list.sold', { date: formatDay(i.soldOn) }),
    i.sale && t('rep.list.is_sale'),
    i.reason && dataName(i.reason),
    i.paid !== null && i.paid > 0 && t('rep.list.paid', { sum: formatSum(i.paid) }),
  ].filter(Boolean)
  const body = (
    <>
      <span className="flex-1 min-w-0">
        <span className="block text-sm font-medium text-slate-900 truncate">{name}</span>
        <span className="block text-xs text-slate-500 truncate">
          {[formatDay(i.date), i.leadId ? dataName(i.stage) : i.amoId ? t('rep.list.amo_only', { id: i.amoId }) : t('rep.list.no_deal'),
            i.responsibleId && people[i.responsibleId]?.name, i.source && sourceMeta(i.source).label].filter(Boolean).join(' · ')}
        </span>
        {facts.length > 0 && <span className="block text-xs text-slate-700 mt-0.5">{facts.join(' · ')}</span>}
      </span>
      {i.amount !== null && <span className="text-sm text-slate-800 tabular-nums whitespace-nowrap">{formatSum(i.amount)}</span>}
      {i.leadId && <ChevronRight size={16} className="text-slate-400 shrink-0" />}
    </>
  )
  return (
    <li>
      {i.leadId
        ? <button type="button" onClick={() => onOpenLead(i.leadId)} className="btn w-full flex items-center gap-3 py-2.5 px-1 text-left rounded-lg hover:bg-slate-50">{body}</button>
        : <div className="flex items-center gap-3 py-2.5 px-1">{body}</div>}
    </li>
  )
}
