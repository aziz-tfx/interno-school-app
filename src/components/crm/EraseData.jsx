// «Удаление данных»: a client asked the school to forget them. Find their
// cards, see what goes and what stays, erase. The server does the work and
// the checks — server/src/crm/erase.js.

import { useState } from 'react'
import { Search, ShieldAlert, CheckCircle2, Trash2 } from 'lucide-react'
import { crm, formatPhone, formatSum } from '../../backend/crm'
import { tr as t, currentLanguage } from '../../i18n'
import { toast } from '../Toaster'
import { inputCls, quietBtn } from './common'

const COUNTS = ['contacts', 'deals', 'students', 'accounts', 'requests', 'history', 'calls', 'tasks', 'files', 'lessons', 'plans',
  'learning', 'attendance', 'chats', 'messages', 'conversations', 'amoCopy', 'log']
const phone = (p) => formatPhone(p.length === 9 ? `998${p}` : p)
const key = (c) => `${c.kind}:${c.id}`
const date = (at) => (at ? new Date(at).toLocaleDateString(currentLanguage() === 'uz' ? 'uz-UZ' : 'ru-RU') : '')

function Card({ card, checked, onToggle }) {
  return (
    <label className="flex items-start gap-3 rounded-xl bg-white/60 border border-slate-100 px-3 py-2.5 cursor-pointer hover:border-slate-300">
      <input type="checkbox" checked={checked} onChange={onToggle} className="mt-0.5 h-4 w-4 shrink-0 accent-blue-600" />
      <span className="min-w-0 flex-1 text-sm">
        <span className="text-slate-900 font-medium [overflow-wrap:anywhere]">{card.name || t('crm.no_name')}</span>
        {card.hidden && <span className="ml-2 text-xs text-amber-800 bg-amber-50 rounded-md px-1.5 py-0.5 whitespace-nowrap">{t('crm.erase.hidden')}</span>}
        <span className="block text-xs text-slate-500 [overflow-wrap:anywhere]">
          {[t(`crm.erase.kind.${card.kind}`), ...card.phones.map(phone), card.note, date(card.createdAt)].filter(Boolean).join(' · ')}
        </span>
      </span>
    </label>
  )
}

const Section = ({ title, children }) => (
  <section className="rounded-2xl bg-white/60 border border-slate-100 p-4 space-y-2">
    <p className="text-sm font-semibold text-slate-800">{title}</p>
    {children}
  </section>
)

const Counts = ({ counts }) => (
  <ul className="grid sm:grid-cols-2 gap-x-6 gap-y-1 text-sm text-slate-700">
    {COUNTS.filter(k => counts[k]).map(k => (
      <li key={k} className="flex justify-between gap-3"><span>{t(`crm.erase.n.${k}`)}</span><span className="tabular-nums font-medium">{counts[k]}</span></li>
    ))}
  </ul>
)

/** Copies this server cannot reach. */
function ByHand({ outside, students }) {
  const amo = [
    outside.amoLeads.length && t('crm.erase.hand.amo_leads', { ids: outside.amoLeads.join(', ') }),
    outside.amoContacts.length && t('crm.erase.hand.amo_contacts', { ids: outside.amoContacts.join(', ') }),
  ].filter(Boolean).join('; ')
  const items = [
    `amoCRM: ${amo || t('crm.erase.hand.amo')}`,
    outside.calls > 0 && t('crm.erase.hand.calls'),
    t('crm.erase.hand.chats'),
    students && t('crm.erase.hand.contract'),
  ].filter(Boolean)
  return (
    <Section title={t('crm.erase.hand')}>
      <ul className="list-disc pl-5 space-y-1 text-sm text-slate-700 [overflow-wrap:anywhere]">{items.map(x => <li key={x}>{x}</li>)}</ul>
      <p className="text-xs text-slate-500">{t('crm.erase.hand.backup')}</p>
    </Section>
  )
}

export default function EraseData() {
  const [q, setQ] = useState('')
  const [found, setFound] = useState(null)
  const [picked, setPicked] = useState([]) // the chosen cards themselves
  const [preview, setPreview] = useState(null)
  const [word, setWord] = useState('')
  const [done, setDone] = useState(null)
  const [busy, setBusy] = useState(false)

  const attempt = async (fn) => {
    setBusy(true)
    try { await fn() } catch (err) { toast(err.message, 'error') }
    setBusy(false)
  }
  const look = (cards) => attempt(async () => {
    setPreview(await crm.erasePreview(cards))
    setPicked(cards)
    setWord('')
  })
  const search = (e) => {
    e.preventDefault()
    attempt(async () => {
      const { items } = await crm.eraseSearch(q.trim())
      setFound(items)
      setPicked([])
      setPreview(null)
    })
  }
  const toggle = (card) => {
    setPreview(null)
    setPicked(list => (list.some(c => key(c) === key(card)) ? list.filter(c => key(c) !== key(card)) : [...list, card]))
  }
  const restart = () => { setDone(null); setFound(null); setPicked([]); setPreview(null); setQ('') }
  const confirmWord = t('crm.erase.word')
  const ready = word.trim().toUpperCase().replace(/[’‘ʻʼ`]/g, "'") === confirmWord

  if (done) {
    return (
      <div className="space-y-4">
        <p className="flex items-center gap-2 text-sm text-emerald-700 bg-emerald-50 rounded-xl px-3 py-2" role="status"><CheckCircle2 size={16} className="shrink-0" /> {t('crm.erase.done')}</p>
        {done.filesLeft > 0 && <p className="text-sm text-red-700 bg-red-50 rounded-xl px-3 py-2" role="alert">{t('crm.erase.files_left', { n: done.filesLeft })}</p>}
        <ByHand outside={done.outside} students={done.keeps.payments > 0} />
        <button type="button" onClick={restart} className={quietBtn}>{t('crm.erase.again')}</button>
      </div>
    )
  }

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600">{t('crm.erase.intro')}</p>
      <form onSubmit={search} className="flex gap-2">
        <input value={q} onChange={e => setQ(e.target.value)} placeholder={t('crm.erase.search_hint')} aria-label={t('crm.erase.search_hint')} className={inputCls} />
        <button type="submit" disabled={busy || q.trim().length < 3} className={quietBtn + ' shrink-0'}><Search size={15} /> {t('crm.erase.search')}</button>
      </form>

      {found && !found.length && <p className="text-sm text-slate-500">{t('crm.erase.nothing')}</p>}
      {found?.length > 0 && (
        <div className="space-y-1.5">
          <p className="text-sm text-slate-600">{t('crm.erase.pick')}</p>
          {found.map(c => <Card key={key(c)} card={c} checked={picked.some(p => key(p) === key(c))} onToggle={() => toggle(c)} />)}
          {/* cards added from «С этим же телефоном» that the search itself had not shown */}
          {picked.filter(p => !found.some(c => key(c) === key(p))).map(c => <Card key={key(c)} card={c} checked onToggle={() => toggle(c)} />)}
        </div>
      )}
      {picked.length > 0 && !preview && (
        <button type="button" disabled={busy} onClick={() => look(picked)} className={quietBtn}>{t('crm.erase.preview', { n: picked.length })}</button>
      )}

      {preview && (
        <>
          <Section title={t('crm.erase.goes')}>
            <Counts counts={preview.counts} />
            {preview.counts.deals > 0 && <p className="text-xs text-slate-500">{t('crm.erase.reports')}</p>}
          </Section>
          <Section title={t('crm.erase.stays')}>
            <p className="text-sm text-slate-700">
              {preview.keeps.payments ? t('crm.erase.keeps', { n: preview.keeps.payments, c: preview.keeps.contracts }) : t('crm.erase.keeps_none')}
            </p>
          </Section>
          <ByHand outside={preview.outside} students={preview.keeps.payments > 0} />
          {preview.related.length > 0 && (
            <Section title={t('crm.erase.related')}>
              <p className="text-xs text-slate-500">{t('crm.erase.related_hint')}</p>
              {preview.related.map(c => <Card key={key(c)} card={c} checked={false} onToggle={() => look([...picked, c])} />)}
            </Section>
          )}
          {preview.unpaid > 0 && <p className="text-sm text-amber-800 bg-amber-50 rounded-xl px-3 py-2">{t('crm.erase.unpaid', { sum: formatSum(preview.unpaid) })}</p>}
          {preview.blocked.length > 0 ? (
            <div className="text-sm text-red-700 bg-red-50 rounded-xl px-3 py-2 space-y-1" role="alert">
              {preview.blocked.map((b, i) => <p key={i}>{t(`crm.erase.blocked.${b.reason}`, { name: b.name || t('crm.no_name') })}</p>)}
            </div>
          ) : (
            <form className="rounded-2xl bg-red-50 p-4 space-y-3"
              onSubmit={e => { e.preventDefault(); if (ready) attempt(async () => setDone(await crm.erase(picked))) }}>
              <p className="flex items-start gap-2 text-sm text-red-700"><ShieldAlert size={17} className="shrink-0 mt-0.5" /> {t('crm.erase.warning')}</p>
              <label className="block text-sm text-slate-700 space-y-1">
                <span>{t('crm.erase.type_word', { word: confirmWord })}</span>
                <input value={word} onChange={e => setWord(e.target.value)} autoComplete="off" className={inputCls} />
              </label>
              <button type="submit" disabled={busy || !ready}
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-sm font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-40">
                <Trash2 size={15} /> {t('crm.erase.go')}
              </button>
            </form>
          )}
        </>
      )}
    </div>
  )
}
