// «Переход с amoCRM»: check what differs, bring the changes, put doubles
// together, say where the school works, watch the first two weeks. The work is
// done by the server (server/src/routes/crm/transfer.js); amoCRM is only read.

import { useState, useEffect, useCallback, useRef } from 'react'
import { ChevronRight, Download, ExternalLink, Loader } from 'lucide-react'
import { crm, dataName, formatSum, formatPhone, savedError } from '../../backend/crm'
import { tr as t, currentLanguage } from '../../i18n'
import { toast } from '../Toaster'
import Modal from '../Modal'
import { useCrm, Spinner, Failed, inputCls, primaryBtn, quietBtn } from './common'

// The order of the server: crm/transfer/check.js KINDS
const KINDS = ['user_unknown', 'lead_missing', 'lead_stage', 'lead_owner', 'lead_gone', 'lead_deleted', 'lead_no_phone', 'contact_missing',
  'task_missing', 'task_differs', 'task_closed', 'pay_no_student', 'pay_several', 'pay_no_debt', 'pay_sum', 'pay_no_deal']
const POLL_MS = 3000
const num = (n) => Number(n || 0).toLocaleString('ru-RU')
const when = (at) => new Date(at).toLocaleString(currentLanguage() === 'uz' ? 'uz-UZ' : 'ru-RU', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Asia/Tashkent' })
const amoLink = (subdomain, { amoLead, amoContact }) => subdomain && (amoLead ? `https://${subdomain}.amocrm.ru/leads/detail/${amoLead}` : amoContact ? `https://${subdomain}.amocrm.ru/contacts/detail/${amoContact}` : null)
// «Воронка · Этап»: each half may be a name the site knows in Uzbek
const named = (text) => String(text || '').split(' · ').map(dataName).join(' · ')

const Section = ({ title, hint, action, children, id }) => (
  <section className="pt-6 first:pt-0 space-y-4" data-testid={id}>
    <div className="flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0 flex-1 basis-[260px]">
        <h2 className="display text-xl text-slate-900">{title}</h2>
        {hint && <p className="text-sm text-slate-600 mt-1.5 max-w-[62ch] text-pretty">{hint}</p>}
      </div>
      {action}
    </div>
    {children}
  </section>
)

/** Two columns of figures that should be equal. */
function Pairs({ title, head, rows }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <caption className="text-left font-semibold text-slate-900 pb-2">{title}</caption>
        <thead>
          <tr className="text-xs text-slate-500">
            <th className="text-left font-medium pb-1.5">{head}</th>
            {['mv.amo', 'mv.crm', 'mv.diff'].map(k => <th key={k} className="text-right font-medium pb-1.5 pl-3 whitespace-nowrap">{t(k)}</th>)}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100">
          {rows.map(({ key, name, amo, crm: here }) => (
            <tr key={key}>
              <td className="py-2 text-slate-800 [overflow-wrap:anywhere]">{name}</td>
              <td className="py-2 pl-3 text-right tabular-nums">{num(amo)}</td>
              <td className="py-2 pl-3 text-right tabular-nums">{num(here)}</td>
              <td className={`py-2 pl-3 text-right tabular-nums ${here === amo ? 'text-slate-400' : 'font-semibold text-slate-900'}`}>{here === amo ? '—' : `${here > amo ? '+' : '−'}${num(Math.abs(here - amo))}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** The differences of one kind. */
function IssueList({ run, kind, subdomain, hidden, onClose, onOpenLead }) {
  const [list, setList] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const more = async (offset) => {
    setBusy(true)
    setError(null)
    try {
      const r = await crm.transferItems(run, kind, offset)
      setList(l => ({ total: r.total, items: offset ? [...l.items, ...r.items] : r.items }))
    } catch (err) { setError(err) }
    setBusy(false)
  }
  useEffect(() => { more(0) }, [run, kind]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Modal isOpen={!hidden} onClose={onClose} title={t(`mv.k.${kind}`)} size="lg" closeOnEscape>
      {error ? <Failed error={error} onRetry={() => more(list?.items.length || 0)} /> : !list ? <Spinner /> : (
        <div className="crm space-y-3" data-testid="mv-list">
          <p className="text-sm text-slate-600">{t(`mv.h.${kind}`)}</p>
          <p className="text-xs text-slate-500">{t('mv.shown', { n: num(list.total) })}</p>
          <ul className="divide-y divide-slate-100">
            {list.items.map(i => {
              const link = amoLink(subdomain, i)
              const inAmo = kind === 'user_unknown' ? t('mv.deals_open', { n: num(i.inAmo) }) : named(i.inAmo)
              const body = (
                <span className="flex-1 min-w-0">
                  <span className="block text-sm font-medium text-slate-900 [overflow-wrap:anywhere]">{i.name || t('crm.no_name')}</span>
                  {inAmo && <span className="block text-xs text-slate-600 [overflow-wrap:anywhere]">{kind === 'user_unknown' ? inAmo : `${t('mv.amo')}: ${inAmo}`}</span>}
                  {(i.inCrm || i.side === 'done') && <span className="block text-xs text-slate-600 [overflow-wrap:anywhere]">{t('mv.crm')}: {i.side === 'done' ? t('mv.side.done') : named(i.inCrm)}</span>}
                  {i.side && i.side !== 'done' && <span className="block text-xs text-slate-500 mt-0.5">{t(`mv.side.${i.side}`)}</span>}
                </span>
              )
              return (
                <li key={i.id} className="flex items-center gap-1">
                  {i.leadId
                    ? <button type="button" onClick={() => onOpenLead(i.leadId)} className="btn flex-1 min-w-0 flex items-center gap-2 py-2.5 px-1 text-left rounded-lg hover:bg-slate-50">{body}<ChevronRight size={16} className="text-slate-400 shrink-0" /></button>
                    : <div className="flex-1 min-w-0 flex py-2.5 px-1">{body}</div>}
                  {link && <a href={link} target="_blank" rel="noreferrer" aria-label={t('mv.open_amo')} title={t('mv.open_amo')} className="btn p-2.5 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-slate-100 shrink-0"><ExternalLink size={15} /></a>}
                </li>
              )
            })}
          </ul>
          {list.items.length < list.total && list.items.length >= 100 && list.items.length % 100 === 0 && (
            <button type="button" disabled={busy} onClick={() => more(list.items.length)} className={`${quietBtn} w-full`}>{busy && <Loader size={14} className="animate-spin" />}{t('mv.more')}</button>
          )}
        </div>
      )}
    </Modal>
  )
}

function CheckResult({ run, onPick }) {
  const { totals, counts, stages, managers, reasons, postpay, onlyCrm, kept } = run.result
  const found = KINDS.filter(k => counts[k])
  return (
    <div className="space-y-7">
      <div>
        <p className="text-sm font-semibold text-slate-900 pb-1">{t('mv.issues')}</p>
        {!found.length ? <p className="text-sm text-slate-600">{t('mv.clean')}</p> : (
          <ul className="divide-y divide-slate-100" data-testid="mv-issues">
            {found.map(k => (
              <li key={k}>
                <button type="button" onClick={() => onPick(k)} className="btn w-[calc(100%+1rem)] -mx-2 flex items-center gap-3 py-2.5 px-2 text-left rounded-lg hover:bg-slate-50">
                  <span className="flex-1 min-w-0 text-sm text-slate-800">{t(`mv.k.${k}`)}</span>
                  <span className="text-sm font-semibold text-slate-900 tabular-nums">{num(counts[k])}</span>
                  <ChevronRight size={16} className="text-slate-400 shrink-0" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      <div className="space-y-2">
        <Pairs title={t('mv.totals')} head="" rows={['leads', 'open', 'contacts', 'tasks'].map(k => ({ key: k, name: t(`mv.total.${k}`), amo: totals[k][0], crm: totals[k][1] }))} />
        {onlyCrm > 0 && <p className="text-xs text-slate-500">{t('mv.only_crm', { n: num(onlyCrm) })}</p>}
        {kept > 0 && <p className="text-xs text-slate-500">{t('mv.kept', { n: num(kept) })}</p>}
      </div>
      <div className="space-y-1.5">
        <p className="text-sm font-semibold text-slate-900">{t('mv.pay')}</p>
        <p className="text-sm text-slate-700 max-w-[62ch]">{postpay.found
          ? t('mv.pay.text', { deals: num(postpay.deals), amo: formatSum(postpay.sumAmo), debtors: num(postpay.debtors), sum: formatSum(postpay.sumPayments), matched: num(postpay.matched) })
          : t('mv.pay.none')}</p>
      </div>
      {stages.length > 0 && <Pairs title={t('mv.by_stage')} head={t('mv.stage')} rows={stages.map((s, i) => ({ ...s, key: i, name: `${dataName(s.pipeline)} · ${dataName(s.stage)}` }))} />}
      {managers.length > 0 && <Pairs title={t('mv.by_manager')} head={t('mv.manager')} rows={managers.map((m, i) => ({ ...m, key: i, name: m.name || t('mv.no_manager') }))} />}
      {reasons.length > 0 && (
        <table className="w-full text-sm">
          <caption className="text-left font-semibold text-slate-900 pb-2">{t('mv.by_reason')}</caption>
          <thead><tr className="text-xs text-slate-500">
            <th className="text-left font-medium pb-1.5">{t('mv.reason')}</th><th className="text-left font-medium pb-1.5 pl-3">{t('mv.reason_ours')}</th><th className="text-right font-medium pb-1.5 pl-3">{t('mv.deals_n')}</th>
          </tr></thead>
          <tbody className="divide-y divide-slate-100">
            {reasons.map(r => (
              <tr key={r.name || ''}>
                <td className="py-2 text-slate-800 [overflow-wrap:anywhere]">{r.name || t('mv.no_reason')}</td>
                <td className="py-2 pl-3 text-slate-700 [overflow-wrap:anywhere]">{r.ours ? dataName(r.ours) : '—'}</td>
                <td className="py-2 pl-3 text-right tabular-nums">{num(r.n)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

/** One line of doubles: how many, the button, the list under it. */
function DoubleGroup({ title, hint, n, action, children }) {
  const [open, setOpen] = useState(false)
  return (
    <div className="py-3 space-y-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <p className="flex-1 min-w-0 basis-[220px] text-sm text-slate-800">{title}: <b className="tabular-nums">{num(n)}</b></p>
        {children && <button type="button" aria-expanded={open} onClick={() => setOpen(v => !v)} className="btn text-sm text-slate-700 underline underline-offset-4 decoration-slate-300 hover:decoration-slate-700">{t(open ? 'mv.hide_list' : 'mv.show_list')}</button>}
        {action}
      </div>
      {hint && <p className="text-xs text-slate-500 max-w-[62ch]">{hint}</p>}
      {open && children}
    </div>
  )
}

function DealGroup({ group, busy, onMerge, onOpenLead }) {
  const { people } = useCrm()
  const [main, setMain] = useState(group.deals[0].id)
  const kept = group.deals.find(d => d.id === main)
  return (
    <li className="py-3 space-y-1.5">
      <p className="text-sm font-medium text-slate-900">{group.name || t('crm.no_name')} <span className="font-normal text-slate-500">{dataName(group.pipeline)}</span></p>
      {group.deals.map(d => (
        <div key={d.id} className="flex items-start gap-2 text-sm">
          <input type="radio" name={`${group.contactId}${group.pipeline}`} checked={main === d.id} onChange={() => setMain(d.id)} aria-label={`${d.title || t('crm.no_name')}: ${t('mv.stays')}`} className="mt-1 shrink-0" />
          <button type="button" onClick={() => onOpenLead(d.id)} className="btn flex-1 min-w-0 text-left text-slate-700 hover:text-slate-900 [overflow-wrap:anywhere]">
            {d.title || t('crm.no_name')}
            <span className="block text-xs text-slate-500">{[dataName(d.stage), d.amount > 0 && formatSum(d.amount), people[d.responsibleId]?.name, when(d.createdAt), d.money && t('mv.money'), main === d.id && t('mv.stays')].filter(Boolean).join(' · ')}</span>
          </button>
        </div>
      ))}
      <button type="button" disabled={busy || group.deals.some(d => d.money && d.id !== main)} className={quietBtn}
        onClick={() => window.confirm(t('mv.merge.confirm_one', { title: kept.title || t('crm.no_name') })) && onMerge([{ id: main, ids: group.deals.filter(d => d.id !== main).map(d => d.id) }])}>{t('mv.merge')}</button>
    </li>
  )
}

function Doubles({ version, onOpenLead }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const load = useCallback(() => crm.transferDoubles().then(d => { setData(d); setError(null) }, setError), [])
  useEffect(() => { load() }, [load, version])
  const merge = async (body) => {
    setBusy(true)
    let n = 0
    try {
      // a long list goes in several requests
      for (;;) {
        const { folded, left } = await crm.mergeDoubles(body)
        n += folded
        if (!left || !folded) break
      }
      toast(t('mv.merged', { n: num(n) }), 'success')
    } catch (err) { toast(err.message, 'error') }
    await load()
    setBusy(false)
  }
  if (error) return <Failed error={error} onRetry={load} />
  if (!data) return <Spinner className="py-6" />
  const { contacts, leads } = data
  if (!contacts.total && !leads.total) return <p className="text-sm text-slate-600">{t('mv.doubles.none')}</p>
  const all = (body, ask) => <button type="button" disabled={busy} className={quietBtn} onClick={() => window.confirm(ask) && merge(body)}>{busy && <Loader size={14} className="animate-spin" />}{t('mv.merge_all')}</button>
  const byHand = contacts.total - contacts.same
  const [hand, auto] = [leads.groups.filter(g => g.byHand), leads.groups.filter(g => !g.byHand)]
  const deals = (groups) => <ul className="divide-y divide-slate-100">{groups.map(g => <DealGroup key={g.deals[0].id} group={g} busy={busy} onMerge={l => merge({ leads: l })} onOpenLead={onOpenLead} />)}</ul>
  return (
    <div className="divide-y divide-slate-100">
      {contacts.same > 0 && <DoubleGroup title={t('mv.dc.same')} n={contacts.same} action={all({ contacts: true }, t('mv.merge.confirm_contacts', { n: num(contacts.same) }))} />}
      {byHand > 0 && (
        <DoubleGroup title={t('mv.dc.hand')} n={byHand} hint={t('mv.dc.hand_hint')}>
          <ul className="divide-y divide-slate-100 text-sm">
            {contacts.groups.map(g => <li key={g.phone} className="py-2"><span className="text-slate-500 tabular-nums">{formatPhone(g.phone)}</span> <span className="text-slate-800">{g.contacts.map(c => c.name || t('crm.no_name')).join(', ')}</span></li>)}
          </ul>
        </DoubleGroup>
      )}
      {leads.auto > 0 && <DoubleGroup title={t('mv.dl.auto')} n={leads.auto} hint={t('mv.dl.auto_hint')} action={all({ leads: 'all' }, t('mv.merge.confirm_leads', { n: num(leads.auto) }))}>{auto.length > 0 && deals(auto)}</DoubleGroup>}
      {hand.length > 0 && <DoubleGroup title={t('mv.dl.hand')} n={leads.total - leads.auto}>{deals(hand)}</DoubleGroup>}
    </div>
  )
}

function Mode({ state, onSaved }) {
  const [mode, setMode] = useState(state.mode)
  const [branches, setBranches] = useState(state.branches)
  const [busy, setBusy] = useState(false)
  const same = mode === state.mode && (mode !== 'pilot' || [...branches].sort().join() === [...state.branches].sort().join())
  const save = async () => {
    if (mode !== 'pilot' && !window.confirm(t(`mv.mode.confirm.${mode}`))) return
    setBusy(true)
    try { onSaved(await crm.setTransferMode({ mode, branches })); toast(t('mv.mode.saved'), 'success') } catch (err) { toast(err.message, 'error') }
    setBusy(false)
  }
  return (
    <div className="space-y-1" role="radiogroup" aria-label={t('mv.mode')}>
      {['amo', 'pilot', 'crm'].map(m => (
        <div key={m}>
          <label className="flex items-start gap-3 py-2.5 cursor-pointer">
            <input type="radio" name="mv-mode" className="mt-1 shrink-0" checked={mode === m} onChange={() => setMode(m)} />
            <span className="min-w-0 text-sm">
              <span className="font-medium text-slate-900">{t(`mv.mode.${m}`)}</span>
              {state.mode === m && state.since && <span className="text-slate-500"> · {t('mv.mode.since', { at: when(state.since) })}</span>}
              <span className="block text-slate-600">{t(`mv.mode.${m}_text`)}</span>
            </span>
          </label>
          {m === 'pilot' && mode === 'pilot' && (
            <div className="pl-7 pb-2 flex flex-wrap gap-x-5 gap-y-2">
              {state.branchList.map(b => (
                <label key={b.id} className="flex items-center gap-2 text-sm text-slate-800 cursor-pointer">
                  <input type="checkbox" checked={branches.includes(b.id)} onChange={() => setBranches(l => (l.includes(b.id) ? l.filter(x => x !== b.id) : [...l, b.id]))} />{dataName(b.name)}
                </label>
              ))}
            </div>
          )}
        </div>
      ))}
      <button type="button" disabled={busy || same || (mode === 'pilot' && !branches.length)} onClick={save} className={primaryBtn}>{t('mv.mode.save')}</button>
    </div>
  )
}

function TwoWeeks({ subdomain }) {
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const load = useCallback(() => crm.transferDaily().then(d => { setData(d); setError(null) }, setError), [])
  useEffect(() => { load() }, [load])
  if (error) return <Failed error={error} onRetry={load} />
  if (!data) return <Spinner className="py-6" />
  return (
    <div className="space-y-4">
      {!data.ready && <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('mv.days.not_ready')}</p>}
      <table className="w-full text-sm" data-testid="mv-days">
        <thead><tr className="text-xs text-slate-500">
          <th className="text-left font-medium pb-1.5">{t('mv.days.date')}</th><th className="text-right font-medium pb-1.5 pl-3">{t('mv.amo')}</th><th className="text-right font-medium pb-1.5 pl-3">{t('mv.crm')}</th><th className="text-right font-medium pb-1.5 pl-3">{t('mv.days.missing')}</th>
        </tr></thead>
        <tbody className="divide-y divide-slate-100">
          {data.days.map(d => (
            <tr key={d.date}>
              <td className="py-2 text-slate-800 tabular-nums">{d.date.split('-').reverse().join('.')}</td>
              <td className="py-2 pl-3 text-right tabular-nums">{num(d.amo)}</td><td className="py-2 pl-3 text-right tabular-nums">{num(d.crm)}</td>
              <td className={`py-2 pl-3 text-right tabular-nums ${d.missing ? 'font-semibold text-slate-900' : 'text-slate-400'}`}>{d.missing ? num(d.missing) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.syncedAt && <p className="text-xs text-slate-500">{t('mv.days.synced', { at: when(data.syncedAt) })}</p>}
      {!data.missing.length ? <p className="text-sm text-slate-600">{t('mv.days.all_here')}</p> : (
        <ul className="divide-y divide-slate-100">
          {data.missing.map(m => (
            <li key={m.amoId}>
              <a href={amoLink(subdomain, { amoLead: m.amoId })} target="_blank" rel="noreferrer" className="btn flex items-center gap-3 py-2.5 px-1 text-sm rounded-lg hover:bg-slate-50">
                <span className="flex-1 min-w-0 text-slate-800 [overflow-wrap:anywhere]">{m.name || t('crm.no_name')}</span><span className="text-xs text-slate-500 whitespace-nowrap">{when(m.at)}</span><ExternalLink size={14} className="text-slate-500 shrink-0" />
              </a>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/** The file for going back to amoCRM by hand. */
function WayBack({ since }) {
  const [from, setFrom] = useState(() => new Date((since ? Date.parse(since) : Date.now() - 7 * 86400_000) + 5 * 3600_000).toISOString().slice(0, 10))
  const get = () => crm.transferRollback(from).catch(err => toast(err.message, 'error'))
  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="text-xs text-slate-600 space-y-1"><span className="block">{t('mv.back.from')}</span><input type="date" value={from} onChange={e => setFrom(e.target.value)} className={`${inputCls} !w-auto`} /></label>
      <button type="button" disabled={!from} onClick={get} className={quietBtn}><Download size={14} /> {t('mv.back.go')}</button>
    </div>
  )
}

export default function AmoTransfer({ onOpenLead, onTransferred, leadOpen }) {
  const [state, setState] = useState(null)
  const [error, setError] = useState(null)
  const [kind, setKind] = useState(null) // the open list of differences
  const [whole, setWhole] = useState(false)
  const [busy, setBusy] = useState(false)
  const [version, setVersion] = useState(0) // the doubles change with a transfer
  const load = useCallback(() => crm.transfer().then(s => { setState(s); setError(null); return s }, (err) => { setError(err); return null }), [])
  useEffect(() => { load() }, [load])

  const active = state?.active
  const wasActive = useRef(null)
  useEffect(() => {
    if (wasActive.current && !active) { // just ended
      setVersion(v => v + 1)
      if (wasActive.current === 'import') onTransferred()
    }
    wasActive.current = active?.kind || null
    if (!active) return
    const timer = setInterval(load, POLL_MS)
    return () => clearInterval(timer)
  }, [active?.id, load]) // eslint-disable-line react-hooks/exhaustive-deps

  if (!state) return error ? <Failed error={error} onRetry={load} /> : <Spinner />
  const attempt = async (fn) => {
    setBusy(true)
    try { await fn() } catch (err) { toast(err.message, 'error') }
    await load()
    setBusy(false)
  }
  const { checked, check, import: last, mode, subdomain, connected, lastImportAt } = state
  const off = busy || !!active || !connected || mode === 'crm'
  const phase = active && (active.progress?.phase ? t(`mv.phase.${active.progress.phase}`, { n: num(active.progress.n) }) : t('mv.phase.start'))
  const failed = (run) => run?.status === 'error' && <p className="text-sm text-red-700 bg-red-50 rounded-xl px-3 py-2" role="alert">{t('mv.failed', { error: savedError(run.error) })}</p>
  return (
    <div className="divide-y divide-slate-200 space-y-6" data-testid="amo-transfer">
      <div className="space-y-4">
        <p className="text-sm text-slate-700 max-w-[62ch] text-pretty">{t('mv.intro')}</p>
        {!connected && <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('mv.not_connected')}</p>}
        {active && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border border-slate-200 px-4 py-3" role="status" data-testid="mv-active">
            <Loader size={18} className="animate-spin text-slate-500 shrink-0" />
            <p className="flex-1 min-w-0 basis-[200px] text-sm text-slate-800"><b>{t(`mv.run.${active.kind}`)}</b> · <span className="tabular-nums">{phase}</span><span className="block text-xs text-slate-500">{t('mv.run.note')}</span></p>
            <button type="button" disabled={busy} onClick={() => attempt(() => crm.cancelTransfer(active.id))} className={quietBtn}>{t('mv.run.stop')}</button>
          </div>
        )}
      </div>

      <Section id="mv-check" title={t('mv.check')} hint={t('mv.check.hint')} action={(
        <div className="flex flex-wrap gap-2">
          {checked && <button type="button" onClick={() => crm.transferFile(checked.id).catch(err => toast(err.message, 'error'))} className={quietBtn}><Download size={14} /> {t('mv.file')}</button>}
          <button type="button" disabled={off} onClick={() => attempt(() => crm.startTransfer({ kind: 'check' }))} className={primaryBtn}>{t('mv.check.go')}</button>
        </div>
      )}>
        {failed(check)}
        <p className="text-xs text-slate-500">{t('mv.last', { at: checked ? when(checked.finishedAt) : t('mv.never') })}</p>
        {checked && <CheckResult run={checked} onPick={setKind} />}
      </Section>

      <Section id="mv-import" title={t('mv.import')} hint={t('mv.import.hint')} action={(
        <button type="button" disabled={off} className={quietBtn}
          onClick={() => window.confirm(t('mv.import.confirm')) && attempt(async () => { await crm.startTransfer({ kind: 'import', whole }); setWhole(false) })}>{t(lastImportAt && !whole ? 'mv.import.go' : 'mv.import.first')}</button>
      )}>
        {mode === 'pilot' && <p className="text-sm text-slate-600">{t('mv.import.pilot')}</p>}
        {failed(last)}
        <p className="text-xs text-slate-500">{t('mv.last', { at: lastImportAt ? when(lastImportAt) : t('mv.never') })}</p>
        {last?.status === 'done' && (
          <p className="text-sm text-slate-700 max-w-[62ch]">
            {t('mv.import.done', Object.fromEntries(Object.entries(last.result).map(([k, v]) => [k, num(v)])))}{last.result.kept > 0 && ` ${t('mv.import.kept', { n: num(last.result.kept) })}`}
          </p>
        )}
        {lastImportAt && mode !== 'crm' && (
          <label className="flex items-start gap-2.5 text-sm text-slate-700 cursor-pointer"><input type="checkbox" className="mt-1 shrink-0" checked={whole} onChange={e => setWhole(e.target.checked)} />{t('mv.import.whole')}</label>
        )}
      </Section>

      <Section id="mv-doubles" title={t('mv.doubles')} hint={t('mv.doubles.hint')}><Doubles version={version} onOpenLead={onOpenLead} /></Section>

      <Section id="mv-mode" title={t('mv.mode')} hint={t('mv.mode.hint')}>
        <Mode key={`${state.mode}:${state.branches}`} state={state} onSaved={m => setState(s => ({ ...s, ...m }))} />
      </Section>

      {mode !== 'amo' && <Section id="mv-weeks" title={t('mv.days')} hint={t('mv.days.hint')}><TwoWeeks subdomain={subdomain} /></Section>}
      {mode !== 'amo' && <Section id="mv-back" title={t('mv.back')} hint={t('mv.back.hint')}><WayBack since={state.since} /></Section>}

      {kind && checked && <IssueList run={checked.id} kind={kind} subdomain={subdomain} hidden={leadOpen} onClose={() => setKind(null)} onOpenLead={onOpenLead} />}
    </div>
  )
}
