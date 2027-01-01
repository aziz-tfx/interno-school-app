// «Чаты»: the list, the conversation and the client, side by side on a wide
// screen; on a phone — the list, and a chat over the whole screen. Which chat
// is open and how the list is filtered live in the address.
// The server decides who sees what — server/src/routes/crm/chats.js.

import { useState, useEffect, useRef } from 'react'
import { Search, Instagram, Send, X, MessageCircle } from 'lucide-react'
import { crm, ago, dataName } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { useCrm, Spinner, Failed, Stale } from './common'
import { useLive, useMinute } from './useLive'
import ChatView from './ChatView'

const TABS = ['mine', 'waiting', 'all']
const TAB_KEY = 'interno_crm_chats'
const remembered = () => { try { return localStorage.getItem(TAB_KEY) } catch { return null } }

export const ChannelIcon = ({ type, size = 14, className = '' }) => {
  const Icon = type === 'instagram' ? Instagram : type === 'telegram' ? Send : MessageCircle
  return <Icon size={size} aria-label={t(`crm.source.${type}`)} className={`shrink-0 ${type === 'instagram' ? 'text-pink-600' : 'text-sky-600'} ${className}`} />
}

/** One line about a message: the list shows the last one. */
export function previewOf(m) {
  if (!m) return ''
  if (m.unsent) return t('crm.chat.unsent')
  return m.text || (m.attachment ? t(`crm.chat.file.${m.attachment}`) : t('crm.chat.a_message'))
}
const BY = { ai: 'crm.chat.by_ai', employee: 'crm.chat.by_us', app: 'crm.chat.by_us' }

export default function CrmChats({ params, onParams, onOpenLead, onOpenContact, onChanged, refreshKey }) {
  const { can, isOwner } = useCrm()
  const chatId = params.get('chat')
  const tab = TABS.includes(params.get('tab')) ? params.get('tab') : TABS.includes(remembered()) ? remembered() : 'all'
  const channel = params.get('channel') || ''
  const q = params.get('q') || ''
  const setTab = (v) => {
    try { localStorage.setItem(TAB_KEY, v) } catch { /* not critical */ }
    onParams({ tab: v }, { replace: true })
  }
  const open = (id) => onParams({ chat: id }, { replace: !!chatId })
  return (
    <div className="flex-1 min-h-0 glass-card rounded-2xl overflow-hidden flex max-md:-mx-1" data-testid="chats">
      <aside className={`w-full md:w-72 lg:w-80 md:shrink-0 md:border-r border-slate-200 flex flex-col min-h-0 ${chatId ? 'max-md:hidden' : ''}`}>
        <ChatList {...{ tab, channel, q, chatId, isOwner }} onTab={setTab} onOpen={open}
          onSearch={(v) => onParams({ q: v }, { replace: true })} onChannel={(v) => onParams({ channel: v }, { replace: true })} />
      </aside>
      {chatId ? (
        <ChatView key={chatId} chatId={chatId} canWrite={can.write} refreshKey={refreshKey} {...{ onOpenLead, onOpenContact, onChanged }} onClose={() => onParams({ chat: null }, { replace: true })} />
      ) : (
        <div className="flex-1 hidden md:flex flex-col items-center justify-center gap-2 text-slate-500 text-sm">
          <MessageCircle size={28} className="text-slate-400" /> {t('crm.chat.choose')}
        </div>
      )}
    </div>
  )
}

function ChatList({ tab, channel, q, chatId, isOwner, onTab, onOpen, onSearch, onChannel }) {
  const key = `${tab}:${channel}:${q}`
  const shown = useRef(key)
  const pages = useRef(1) // how much has been scrolled through: a refresh loads as much
  if (shown.current !== key) { shown.current = key; pages.current = 1 }
  const [more, setMore] = useState(false)
  const load = async () => {
    const items = []
    let next = null
    for (let i = 0; i < pages.current; i++) {
      const page = await crm.chats({ tab, channel, q, after: next })
      items.push(...page.items.filter(x => !items.some(y => y.id === x.id)))
      next = page.next
      if (!next) break
    }
    return { items, next }
  }
  const { data, error, reload } = useLive(load, key, ['crm_conversations', 'crm_messages'], { delay: 500 })
  const { data: counts } = useLive(() => crm.chatCounts(), 'counts', ['crm_conversations'], { delay: 800 })
  useMinute()
  const loadMore = async () => {
    if (more || !data?.next) return
    setMore(true)
    pages.current++
    await reload()
    setMore(false)
  }
  const number = { mine: counts?.mine, waiting: counts?.waiting }
  return (
    <>
      <div className="shrink-0 p-2.5 space-y-2 border-b border-slate-200">
        <div role="tablist" className="flex gap-1">
          {TABS.map(id => (
            <button key={id} type="button" role="tab" aria-selected={tab === id} onClick={() => onTab(id)}
              className={`flex-1 h-9 px-2 rounded-xl text-sm whitespace-nowrap ${tab === id ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-600 hover:bg-white/70'}`}>
              {t(`crm.chat.tab.${id}`)}{number[id] > 0 && <span className={`ml-1 text-xs ${tab === id ? '' : 'text-red-600 font-medium'}`}>{number[id]}</span>}
            </button>
          ))}
        </div>
        <div className="flex gap-1.5">
          <SearchBox value={q} onSearch={onSearch} />
          <select value={channel} onChange={e => onChannel(e.target.value)} aria-label={t('crm.chat.channel')}
            className="w-32 shrink-0 h-9 px-2 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500">
            <option value="">{t('crm.chat.any_channel')}</option>
            <option value="instagram">Instagram</option>
            <option value="telegram">Telegram</option>
          </select>
        </div>
      </div>
      {data && error && <div className="p-2"><Stale error={error} onRetry={reload} /></div>}
      {!data ? (error ? <Failed error={error} onRetry={reload} /> : <Spinner />) : data.items.length === 0 ? (
        <p className="text-sm text-slate-500 text-center px-6 py-12">{t(q || channel ? 'crm.chat.nothing_found' : tab === 'waiting' ? 'crm.chat.none_waiting' : isOwner ? 'crm.chat.none_owner' : 'crm.chat.none')}</p>
      ) : (
        <ul className="flex-1 min-h-0 overflow-y-auto divide-y divide-slate-100">
          {data.items.map(c => <ChatRow key={c.id} c={c} active={c.id === chatId} onOpen={() => onOpen(c.id)} />)}
          {data.next && <li><button type="button" onClick={loadMore} disabled={more} className="w-full py-3 text-xs font-medium text-blue-600 hover:text-blue-700 disabled:opacity-50">{t('crm.chat.more')}</button></li>}
        </ul>
      )}
    </>
  )
}

function ChatRow({ c, active, onOpen }) {
  const { people } = useCrm()
  const by = c.last?.direction === 'out' && BY[c.last.authorType]
  const waits = !!c.waitingSince
  return (
    <li>
      <button type="button" onClick={onOpen} aria-current={active ? 'true' : undefined} data-chat={c.id}
        className={`w-full text-left px-3 py-2.5 flex gap-2.5 border-l-2 ${active ? 'bg-blue-50 border-blue-600' : 'border-transparent hover:bg-white/60'}`}>
        <ChannelIcon type={c.channel.type} size={17} className="mt-0.5" />
        <span className="flex-1 min-w-0">
          <span className="flex items-baseline gap-2">
            <span className={`flex-1 truncate text-sm ${c.unread ? 'font-semibold text-slate-900' : 'font-medium text-slate-800'}`}>{c.contact.name || t('crm.no_name')}</span>
            <span className={`shrink-0 text-xs ${waits && !c.aiBusy ? 'text-red-600 font-medium' : 'text-slate-500'}`} title={waits ? t('crm.chat.waits') : undefined}>{ago(waits ? c.waitingSince : c.lastMessageAt)}</span>
          </span>
          <span className="flex items-center gap-2">
            <span className={`flex-1 truncate text-[13px] ${c.unread ? 'text-slate-800' : 'text-slate-500'}`}>{by && <span className="text-slate-500">{t(by)}: </span>}{previewOf(c.last)}</span>
            {c.last?.status === 'error' && <span className="shrink-0 text-xs font-medium text-red-600">{t('crm.chat.failed')}</span>}
            {c.unread > 0 && <span className="shrink-0 min-w-[20px] h-5 px-1.5 rounded-full bg-blue-600 text-white text-[11px] font-medium inline-flex items-center justify-center">{c.unread}</span>}
          </span>
          <span className="block truncate text-xs text-slate-500">{[dataName(c.lead?.stage.name), people[c.responsibleId]?.name || t('crm.nobody')].filter(Boolean).join(' · ')}</span>
        </span>
      </button>
    </li>
  )
}

function SearchBox({ value, onSearch }) {
  const [text, setText] = useState(value)
  const latest = useRef(onSearch)
  latest.current = onSearch
  useEffect(() => {
    if (text.trim() === value) return
    const timer = setTimeout(() => latest.current(text.trim()), 500)
    return () => clearTimeout(timer)
  }, [text, value])
  return (
    <label className="relative flex-1 min-w-0">
      <Search size={15} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
      <input value={text} onChange={e => setText(e.target.value)} placeholder={t('crm.chat.find')} title={t('crm.chat.search')} aria-label={t('crm.chat.search')}
        className="w-full h-9 pl-8 pr-7 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500" />
      {text && <button type="button" onClick={() => setText('')} aria-label={t('crm.chat.clear')} className="absolute right-1.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700"><X size={14} /></button>}
    </label>
  )
}
