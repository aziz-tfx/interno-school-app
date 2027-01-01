// Contacts tab: everyone who ever came to the CRM, with search, filters and
// the number of their deals; duplicates (same phone) can be merged here.

import { useState, useEffect, useCallback } from 'react'
import { Search, Loader, ChevronLeft, ChevronRight, ArrowUp, ArrowDown, Copy as CopyIcon, UserPlus, GraduationCap, Merge } from 'lucide-react'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { crm, formatPhone, formatDateTime } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { useLive } from './useLive'
import { useCrm, Spinner, Failed, Stale, PageHead, Empty } from './common'

const PAGE = 50
const inputCls = 'px-3 h-9 bg-white border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
const selectCls = 'bg-white border border-slate-200 text-sm rounded-xl px-3 py-2 max-w-[200px] focus:outline-none focus:ring-2 focus:ring-blue-500'

export default function CrmContacts({ onOpenContact }) {
  const { can, staff, people } = useCrm()
  const [q, setQ] = useState('')
  const [search, setSearch] = useState('')
  const [responsibleId, setResponsibleId] = useState('')
  const [student, setStudent] = useState('')
  const [sort, setSort] = useState({ key: 'activity', direction: 'desc' })
  const [page, setPage] = useState(0)
  const [dupOpen, setDupOpen] = useState(false)
  const [newOpen, setNewOpen] = useState(false)

  useEffect(() => {
    const timer = setTimeout(() => { setSearch(q.trim()); setPage(0) }, 300)
    return () => clearTimeout(timer)
  }, [q])

  const params = { q: search, responsibleId, student, sort: sort.key, direction: sort.direction }
  const key = JSON.stringify(params)
  useEffect(() => { setPage(0) }, [responsibleId, student, sort])

  const { data, error, loading, reload } = useLive(
    () => crm.contacts({ ...params, limit: PAGE, offset: page * PAGE }), `${key}:${page}`, ['crm_contacts', 'crm_leads'], { delay: 600 })
  const duplicates = useLive(crm.duplicates, 'duplicates', ['crm_contacts'], { delay: 1000 })
  const dupCount = duplicates.data?.length || 0

  const sortBy = (k) => setSort(s => ({ key: k, direction: s.key === k && s.direction === 'desc' ? 'asc' : 'desc' }))
  const th = (label, k) => (
    <th className="p-3 font-medium whitespace-nowrap">
      {k ? (
        <button onClick={() => sortBy(k)} className="inline-flex items-center gap-1 hover:text-slate-800">
          {label}{sort.key === k && (sort.direction === 'asc' ? <ArrowUp size={12} /> : <ArrowDown size={12} />)}
        </button>
      ) : label}
    </th>
  )

  const items = data?.items || []
  const total = data?.total || 0

  return (
    <div className="space-y-3">
      <PageHead title={t('crm.nav.contacts')} mark={total}>
      <div className="flex flex-wrap gap-2 items-center md:justify-end w-full md:w-auto md:flex-1 md:max-w-4xl">
        <div className="relative flex-1 min-w-[200px] md:max-w-xs">
          <Search size={18} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
          <input value={q} onChange={e => setQ(e.target.value)} placeholder={t('crm.contacts.search')} aria-label={t('crm.contacts.search')}
            className="w-full pl-10 pr-4 h-9 bg-white border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
        </div>
        <select value={responsibleId} aria-label={t('crm.field.responsible')} onChange={e => setResponsibleId(e.target.value)} className={selectCls}>
          <option value="">{t('crm.filter.who_all')}</option>
          <option value="none">{t('crm.filter.who_none')}</option>
          {staff.map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
        </select>
        <select value={student} aria-label={t('crm.contacts.student')} onChange={e => setStudent(e.target.value)} className={selectCls}>
          <option value="">{t('crm.contacts.everyone')}</option>
          <option value="yes">{t('crm.contacts.students')}</option>
          <option value="no">{t('crm.contacts.not_students')}</option>
        </select>
        {dupCount > 0 && (
          <button onClick={() => setDupOpen(true)} className="px-3 py-2 rounded-xl text-sm bg-amber-50 text-amber-700 hover:bg-amber-100 flex items-center gap-1.5">
            <CopyIcon size={15} /> {t('crm.contacts.duplicates', { n: dupCount })}
          </button>
        )}
        {can.write && <button onClick={() => setNewOpen(true)} className="px-3 py-2 rounded-xl text-sm bg-white border border-slate-200 hover:bg-white flex items-center gap-1.5">
          <UserPlus size={15} /> {t('crm.contact')}
        </button>}
      </div>
      </PageHead>

      {!data ? (error ? <Failed error={error} onRetry={reload} /> : <Spinner />) : (
        <div className={`space-y-3 ${loading ? 'opacity-60' : ''}`}>
          <Stale error={error} onRetry={reload} />
          <div className="md:hidden flex justify-end">
            {/* phones: the column headers (sorting) are hidden in the card view */}
            <select value={`${sort.key}:${sort.direction}`} aria-label={t('crm.sort')}
              onChange={e => { const [key, direction] = e.target.value.split(':'); setSort({ key, direction }) }}
              className="md:hidden bg-white/50 text-sm rounded-xl px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500">
              <option value="activity:desc">{t('crm.sort.activity')}</option>
              <option value="created:desc">{t('crm.sort.new')}</option>
              <option value="created:asc">{t('crm.sort.old')}</option>
              <option value="name:asc">{t('crm.sort.name')}</option>
            </select>
          </div>
          <div className="glass-card overflow-x-auto">
            <table className="table-cards w-full text-sm">
              <thead>
                <tr className="text-left text-xs text-slate-500 border-b border-slate-100">
                  {th(t('crm.contacts.name'), 'name')}{th(t('crm.phone'))}{th(t('crm.deals'))}{th(t('crm.field.responsible'))}{th(t('crm.contacts.activity'), 'activity')}{th(t('crm.contacts.added'), 'created')}
                </tr>
              </thead>
              <tbody>
                {items.length === 0 && <tr><td colSpan={6}><Empty title={t('crm.contacts.none')} /></td></tr>}
                {items.map(c => (
                  <tr key={c.id} onClick={() => onOpenContact(c.id)} className="border-b border-slate-50 hover:bg-slate-50 cursor-pointer">
                    <td data-card="title" className="p-3">
                      <span className="font-medium text-slate-800">{c.name || t('crm.no_name')}</span>
                      {c.studentId && (
                        <span className="ml-2 inline-flex items-center gap-1 text-[10px] font-medium text-emerald-700 bg-emerald-50 rounded-full px-2 py-0.5 align-middle">
                          <GraduationCap size={11} /> {t('crm.contacts.is_student')}
                        </span>
                      )}
                      {(c.instagram || c.telegramUsername) && (
                        <p className="text-xs text-slate-400">{[c.instagram, c.telegramUsername && `@${c.telegramUsername}`].filter(Boolean).join(' · ')}</p>
                      )}
                    </td>
                    <td className="p-3 whitespace-nowrap text-slate-600">
                      {formatPhone(c.phones?.[0])}{c.phones?.length > 1 && <span className="text-xs text-slate-400"> +{c.phones.length - 1}</span>}
                    </td>
                    <td className="p-3 whitespace-nowrap">
                      {c.leadsCount ? <span className="text-slate-700">{t('crm.contacts.open_of', { open: c.openLeads, total: c.leadsCount })}</span> : <span className="text-slate-400">—</span>}
                    </td>
                    <td className="p-3 whitespace-nowrap text-slate-600">{people[c.responsibleId]?.name || '—'}</td>
                    <td className="p-3 whitespace-nowrap text-xs text-slate-500">{formatDateTime(c.lastActivityAt) || '—'}</td>
                    <td className="p-3 whitespace-nowrap text-xs text-slate-500">{formatDateTime(c.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {total > PAGE && (
            <div className="flex items-center justify-center gap-3 text-sm text-slate-600">
              <button disabled={page === 0} onClick={() => setPage(p => p - 1)} aria-label={t('crm.prev')} className="p-2 rounded-lg hover:bg-slate-100 disabled:opacity-30"><ChevronLeft size={16} /></button>
              <span>{t('crm.page', { from: page * PAGE + 1, to: Math.min(total, (page + 1) * PAGE), total })}</span>
              <button disabled={(page + 1) * PAGE >= total} onClick={() => setPage(p => p + 1)} aria-label={t('crm.next')} className="p-2 rounded-lg hover:bg-slate-100 disabled:opacity-30"><ChevronRight size={16} /></button>
            </div>
          )}
        </div>
      )}

      {dupOpen && <DuplicatesDialog onClose={() => { setDupOpen(false); reload(); duplicates.reload() }} />}
      {newOpen && (
        <NewContactDialog
          onClose={() => setNewOpen(false)}
          onCreated={(c) => { setNewOpen(false); onOpenContact(c.id) }}
          onExisting={(c) => { setNewOpen(false); onOpenContact(c.id) }}
        />
      )}
    </div>
  )
}

function NewContactDialog({ onClose, onCreated, onExisting }) {
  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [busy, setBusy] = useState(false)
  const submit = async (e) => {
    e.preventDefault()
    setBusy(true)
    try {
      onCreated(await crm.createContact({ name: name.trim(), phone: phone.trim() }))
    } catch (err) {
      if (err.status === 409 && err.body?.existing) {
        toast(t('crm.contacts.exists'), 'info')
        onExisting(err.body.existing)
      } else toast(err.message, 'error')
    }
    setBusy(false)
  }
  return (
    <Modal isOpen closeOnEscape onClose={onClose} title={t('crm.contacts.new')} size="sm">
      <form onSubmit={submit} className="space-y-3">
        <input autoFocus required value={name} onChange={e => setName(e.target.value)} placeholder={t('crm.contacts.name')} aria-label={t('crm.contacts.name')} className={inputCls + ' w-full'} />
        <input type="tel" inputMode="tel" autoComplete="tel" value={phone} onChange={e => setPhone(e.target.value)} placeholder="+998 90 123 45 67" aria-label={t('crm.phone')} className={inputCls + ' w-full'} />
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-2 text-sm rounded-xl text-slate-600 hover:bg-white">{t('crm.cancel')}</button>
          <button disabled={busy || !name.trim()} className="px-4 py-2 text-sm rounded-xl bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40">{t('crm.create')}</button>
        </div>
      </form>
    </Modal>
  )
}

// Groups of contacts sharing a phone; pick the one to keep, the rest fold into it.
function DuplicatesDialog({ onClose }) {
  const [groups, setGroups] = useState(null)
  const [keep, setKeep] = useState({}) // phone → contact id to keep
  const [busy, setBusy] = useState(null)

  const load = useCallback(async () => {
    try { setGroups(await crm.duplicates()) } catch (err) { toast(err.message, 'error'); setGroups([]) }
  }, [])
  useEffect(() => { load() }, [load])

  const merge = async (g) => {
    // default: the contact with the most deals, else the oldest
    const target = keep[g.phone] || [...g.contacts].sort((a, b) => b.leadsCount - a.leadsCount)[0].id
    setBusy(g.phone)
    try {
      await crm.mergeContacts(target, g.contacts.map(c => c.id).filter(id => id !== target))
      toast(t('crm.contacts.merged'), 'success')
      await load()
    } catch (err) {
      toast(err.message, 'error')
    }
    setBusy(null)
  }

  return (
    <Modal isOpen closeOnEscape onClose={onClose} title={t('crm.contacts.dup_title')} size="lg">
      {groups === null ? (
        <div className="flex justify-center py-10"><Loader size={22} className="animate-spin text-slate-400" /></div>
      ) : groups.length === 0 ? (
        <p className="text-sm text-slate-500 text-center py-8">{t('crm.contacts.dup_none')}</p>
      ) : (
        <div className="space-y-3">
          <p className="text-sm text-slate-500">{t('crm.contacts.dup_text')}</p>
          {groups.map(g => {
            const chosen = keep[g.phone] || [...g.contacts].sort((a, b) => b.leadsCount - a.leadsCount)[0].id
            return (
              <div key={g.phone} className="rounded-xl bg-white/60 border border-slate-100 p-3 space-y-2">
                <p className="text-sm font-medium text-slate-700">{formatPhone(g.phone)}</p>
                {g.contacts.map(c => (
                  <label key={c.id} className="flex items-center gap-2 text-sm cursor-pointer">
                    <input type="radio" name={g.phone} checked={chosen === c.id} onChange={() => setKeep(k => ({ ...k, [g.phone]: c.id }))} />
                    <span className="font-medium text-slate-800">{c.name || t('crm.no_name')}</span>
                    <span className="text-xs text-slate-400">{t('crm.contacts.dup_line', { n: c.leadsCount, date: formatDateTime(c.createdAt) })}</span>
                    {c.studentId && <span className="text-[10px] text-emerald-700 bg-emerald-50 rounded-full px-2">{t('crm.contacts.is_student')}</span>}
                  </label>
                ))}
                <div className="flex justify-end">
                  <button onClick={() => merge(g)} disabled={busy === g.phone}
                    className="px-3 py-1.5 text-xs rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 flex items-center gap-1.5">
                    {busy === g.phone ? <Loader size={13} className="animate-spin" /> : <Merge size={13} />} {t('crm.contacts.merge')}
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      )}
    </Modal>
  )
}
