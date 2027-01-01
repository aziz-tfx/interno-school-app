// One conversation: messages, the bar «кто отвечает», the input with what the
// channel allows right now, and the client beside it. Nothing here decides
// what may be sent — the server says so in `chat.send`.

import { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from 'react'
import { ArrowLeft, Bot, UserRound, Paperclip, SendHorizontal, MessageSquareText, X, Info, Loader, Phone, CheckCheck, CalendarPlus, Plus, ExternalLink } from 'lucide-react'
import { crm, duration, formatPhone, formatDue, dueState, DUE_TEXT, dataName, taskText, ruleOf } from '../../backend/crm'
import { fillTemplate, gapsOf } from '../../utils/chatTemplates'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useCrm, Spinner, Failed, Stale, CallButton, Popover, primaryBtn, quietBtn } from './common'
import { useLive, useMinute } from './useLive'
import { BookLessonDialog } from './CrmLessons'
import { ChannelIcon } from './CrmChats'
import ChatMessage from './ChatMessage'

const MAX_FILE = 25 * 1024 * 1024
// Unfinished answers, per chat: looking into another one must not lose them
const drafts = new Map()
const newKey = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2, 12)}`)
// «21 ч», and days only when there are several: the last day is counted in hours
const left = (iso) => {
  const min = Math.max(1, Math.ceil((Date.parse(iso) - Date.now()) / 60000))
  return min < 60 || min > 2 * 1440 ? duration(min) : t('crm.time.h', { n: Math.floor(min / 60) })
}
const dayOf = (iso) => new Date(iso).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric' })

export default function ChatView({ chatId, refreshKey, onClose, onOpenLead, onOpenContact, onChanged }) {
  const { settings } = useCrm()
  const [older, setOlder] = useState([]) // loaded by «Показать раньше»
  const [moreOlder, setMoreOlder] = useState(null)
  const [loadingOlder, setLoadingOlder] = useState(false)
  const [replyTo, setReplyTo] = useState(null) // { message, isPrivate }
  const [showClient, setShowClient] = useState(false)
  useMinute()

  const live = useLive(async () => {
    const [chat, page] = await Promise.all([crm.chat(chatId), crm.messages(chatId)])
    return { chat, items: page.items, more: page.more }
  }, chatId, ['crm_messages', 'crm_conversations', 'crm_channels'], { delay: 250 })
  const { data, error, reload, setData } = live
  useEffect(() => { if (refreshKey) reload() }, [refreshKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // The latest page is always fresh; what was scrolled up to stays above it
  const latest = data?.items
  const messages = useMemo(() => {
    if (!latest) return []
    const from = latest[0]?.seq ?? Infinity
    const head = older.filter(m => m.seq < from)
    return [...head, ...latest]
  }, [latest, older])
  // messages pushed off the latest page by newer ones are kept
  const previous = useRef([])
  useEffect(() => {
    if (!latest?.length) return
    const from = latest[0].seq
    const pushed = previous.current.filter(m => m.seq < from)
    // more than a page came at once: what is between is unknown, start from the page
    if (previous.current.length && previous.current.at(-1).seq < from) setOlder([])
    else if (pushed.length) setOlder(o => [...o.filter(m => m.seq < pushed[0].seq), ...pushed])
    previous.current = latest
  }, [latest])

  // ─── Scrolling: stay at the end unless the person has gone up ───
  const box = useRef(null)
  const atEnd = useRef(true)
  const keep = useRef(null)
  const last = messages.at(-1)?.id
  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    if (keep.current !== null) { el.scrollTop = el.scrollHeight - keep.current; keep.current = null } else if (atEnd.current) el.scrollTop = el.scrollHeight
  }, [messages, last])
  const loaded = (e) => { if (atEnd.current && e.target.tagName === 'IMG') box.current.scrollTop = box.current.scrollHeight } // a photo has taken its place
  const loadOlder = async () => {
    setLoadingOlder(true)
    try {
      const page = await crm.messages(chatId, messages[0].seq)
      keep.current = box.current.scrollHeight - box.current.scrollTop
      setOlder(o => [...page.items, ...o.filter(m => !page.items.some(x => x.id === m.id))])
      setMoreOlder(page.more)
    } catch (err) { toast(err.message, 'error') }
    setLoadingOlder(false)
  }

  // ─── Read: when it is really on screen ───
  const unread = data?.chat.unread
  useEffect(() => {
    if (!unread) return
    const read = () => { if (document.visibilityState === 'visible') crm.readChat(chatId).catch(() => {}) }
    read()
    document.addEventListener('visibilitychange', read)
    return () => document.removeEventListener('visibilitychange', read)
  }, [chatId, unread])

  const put = useCallback((items) => setData(d => {
    const ids = new Set(items.map(m => m.id))
    return d && { ...d, items: [...d.items.filter(m => !ids.has(m.id)), ...items].sort((a, b) => a.seq - b.seq) }
  }), [setData])
  const setChat = (chat) => setData(d => d && { ...d, chat })
  const attempt = async (fn) => { try { await fn() } catch (err) { toast(err.message, 'error'); reload() } }

  if (!data) {
    return (
      <section className="flex-1 min-w-0">
        {error?.status === 404 ? (
          <div className="text-center py-16 space-y-3"><p className="text-sm text-slate-600">{t('crm.chat.missing')}</p><button type="button" onClick={onClose} className={quietBtn}>{t('crm.back')}</button></div>
        ) : error ? <Failed error={error} onRetry={reload} /> : <Spinner />}
      </section>
    )
  }
  const { chat } = data
  const { send } = chat
  const sent = (items) => { atEnd.current = true; put(items); reload() }
  const canAnswer = !['off', 'read_only', 'broken'].includes(send.code)
  const byId = Object.fromEntries(messages.map(m => [m.id, m]))
  const timer = send.ok && send.until && t(send.late ? 'crm.chat.window_late' : 'crm.chat.window', { left: left(send.until) })
  const client = <ClientPanel chat={chat} withLessons={!!ruleOf(settings, 'lessons')} {...{ onOpenLead, onOpenContact }} onClose={() => setShowClient(false)}
    onLead={() => attempt(async () => { setChat(await crm.chatLead(chatId)); onChanged() })} onBooked={() => { toast(t('crm.lessons.booked'), 'success', 2000); onChanged() }} refreshKey={refreshKey} />

  return (
    <>
      <section className="relative flex-1 min-w-0 flex flex-col min-h-0" data-testid="chat">
        <header className="shrink-0 flex items-center gap-2 px-2 md:px-4 h-14 border-b border-slate-200">
          <button type="button" onClick={onClose} aria-label={t('crm.back')} className="md:hidden p-2 rounded-xl text-slate-600 hover:bg-slate-100"><ArrowLeft size={20} /></button>
          <ChannelIcon type={chat.channel.type} size={18} />
          <div className="flex-1 min-w-0">
            <h2 className="text-sm md:text-base font-semibold text-slate-900 truncate leading-tight">{chat.contact.name || t('crm.no_name')}</h2>
            <p className="text-xs text-slate-500 truncate">{[chat.username && `@${chat.username}`, chat.channel.name].filter(Boolean).join(' · ')}</p>
          </div>
          {timer && <span className={`shrink-0 text-xs ${Date.parse(send.until) - Date.now() < 2 * 3600_000 || send.late ? 'text-amber-700 font-medium' : 'text-slate-500'}`}>{timer}</span>}
          {chat.waitingSince && (
            <button type="button" onClick={() => attempt(async () => { await crm.readChat(chatId, true); await reload() })} title={t('crm.chat.no_answer_hint')} aria-label={t('crm.chat.no_answer')}
              className="shrink-0 inline-flex items-center gap-1 px-2 py-2 rounded-xl text-xs font-medium text-slate-600 hover:bg-slate-100"><CheckCheck size={16} /> <span className="hidden lg:inline">{t('crm.chat.no_answer')}</span></button>
          )}
          <button type="button" onClick={() => setShowClient(s => !s)} aria-label={t('crm.chat.client')} title={t('crm.chat.client')} aria-expanded={showClient}
            className="xl:hidden shrink-0 p-2 rounded-xl text-slate-600 hover:bg-slate-100"><Info size={19} /></button>
        </header>

        {error && <div className="shrink-0 p-2"><Stale error={error} onRetry={reload} /></div>}
        <div ref={box} onLoadCapture={loaded} onScroll={e => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60 }}
          className="flex-1 min-h-0 overflow-y-auto px-3 md:px-4 py-3">
          {(moreOlder ?? data.more) && (
            <div className="text-center pb-3"><button type="button" onClick={loadOlder} disabled={loadingOlder} className="text-xs font-medium text-blue-600 hover:text-blue-700 disabled:opacity-50 p-2">{t('crm.chat.earlier')}</button></div>
          )}
          <ul className="space-y-2.5" aria-live="polite">
            {messages.map((m, i) => (
              <DayMark key={m.id} at={m.at} before={messages[i - 1]?.at}>
                <ChatMessage m={m} parent={byId[m.replyTo]} canAnswer={canAnswer} onReply={(message, isPrivate) => setReplyTo({ message, isPrivate })}
                  onRetry={async (x) => { put([await crm.retryMessage(x.id)]) }} onChanged={(x) => { put([x]); reload() }} />
              </DayMark>
            ))}
          </ul>
        </div>

        <AgentBar chat={chat} onMode={(mode) => attempt(async () => setChat(await crm.setChatMode(chatId, mode)))} />
        <Composer chat={chat} chatId={chatId} replyTo={replyTo} onCancelReply={() => setReplyTo(null)} onSent={(items) => { setReplyTo(null); sent(items) }} />
        {showClient && <div className="xl:hidden absolute inset-0 z-10 bg-white overflow-y-auto">{client}</div>}
      </section>
      <aside className="hidden xl:block w-72 shrink-0 border-l border-slate-200 overflow-y-auto">{client}</aside>
    </>
  )
}

/** A date over the first message of a day. */
function DayMark({ at, before, children }) {
  const day = dayOf(at)
  return <>{(!before || dayOf(before) !== day) && <li className="text-center text-xs text-slate-500 py-1">{day === dayOf(Date.now()) ? t('crm.time.today') : day}</li>}{children}</>
}

/** Who answers in this chat: the agent or a person. */
function AgentBar({ chat, onMode }) {
  const [busy, setBusy] = useState(false)
  if (!chat.aiWorks) return null
  const set = async (mode) => { setBusy(true); await onMode(mode); setBusy(false) }
  const ai = chat.mode === 'ai'
  // it is on, but this message stays with a person: the window is closed, a failure, the test mode
  const silent = ai && chat.waitingSince && !chat.aiBusy && Date.now() - Date.parse(chat.waitingSince) > 60_000
  const until = chat.aiResumeAt && new Date(chat.aiResumeAt).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' })
  return (
    <div className={`shrink-0 flex items-center gap-2 px-3 md:px-4 py-1.5 border-t border-slate-200 text-sm ${ai && !silent ? 'bg-blue-50 text-blue-700' : silent || chat.handoffReason ? 'bg-amber-50 text-amber-800' : 'text-slate-600'}`} data-testid="agent-bar">
      {ai ? <Bot size={16} className="shrink-0" /> : <UserRound size={16} className="shrink-0" />}
      <span className="flex-1 min-w-0 text-[13px]">
        {silent ? t('crm.chat.ai_silent') : ai ? t(chat.aiBusy ? 'crm.chat.ai_writing' : 'crm.chat.ai_answers') : chat.handoffReason ? t('crm.chat.handed', { reason: chat.handoffReason }) : until ? t('crm.chat.human_until', { time: until }) : t('crm.chat.ai_off')}
      </span>
      <button type="button" disabled={busy} onClick={() => set(ai ? 'human' : 'ai')} className="shrink-0 text-[13px] font-medium underline underline-offset-2 py-1 disabled:opacity-50">{t(ai ? 'crm.chat.take' : 'crm.chat.give_ai')}</button>
    </div>
  )
}

function Composer({ chat, chatId, replyTo, onCancelReply, onSent }) {
  const [text, setText] = useState(() => drafts.get(chatId)?.text || '')
  const [file, setFile] = useState(() => drafts.get(chatId)?.file || null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const key = useRef(null) // the same answer sent again after a broken connection must not double
  const area = useRef(null)
  const picker = useRef(null)
  const { send, contact } = chat
  const touch = useMemo(() => window.matchMedia?.('(pointer: coarse)').matches, [])

  useEffect(() => { (text || file ? drafts.set(chatId, { text, file }) : drafts.delete(chatId)); key.current = null }, [chatId, text, file, replyTo])
  useEffect(() => { if (replyTo) { setError(''); area.current?.focus() } }, [replyTo])
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight + 2, 160)}px`
  }, [text, replyTo, send.ok])

  const open = send.ok || (replyTo && !['off', 'read_only', 'broken'].includes(send.code))
  if (!open) {
    return (
      <div className="shrink-0 border-t border-slate-200 px-3 md:px-4 py-3 flex flex-wrap items-center gap-3 bg-slate-50" data-testid="closed">
        <p className="flex-1 min-w-[200px] text-sm text-slate-600">{t(`crm.chat.closed.${send.code}`)}</p>
        {contact.phone && ['window', 'no_direct'].includes(send.code) && <CallButton contact={{ phones: [contact.phone] }} look="head" />}
        {!contact.phone && send.code === 'window' && <span className="inline-flex items-center gap-1 text-xs text-slate-500"><Phone size={13} /> {t('crm.no_phone')}</span>}
      </div>
    )
  }
  const gaps = gapsOf(text)
  const ready = (text.trim() || file) && !gaps.length && !busy
  const choose = (f) => {
    if (!f) return
    if (f.size > MAX_FILE) { setError(t('crm.err.file_big')); return }
    setError('')
    setFile(f)
  }
  const submit = async () => {
    if (!ready) return
    setBusy(true)
    setError('')
    key.current ||= newKey()
    try {
      const { items } = file && !replyTo ? await crm.sendFile(chatId, file, { key: key.current, text: text.trim() })
        : await crm.sendMessage(chatId, { text: text.trim(), key: key.current, ...(replyTo && { replyTo: replyTo.message.id, isPrivate: replyTo.isPrivate }) })
      setText('')
      if (!replyTo) setFile(null)
      onSent(items)
    } catch (err) { setError(err.status === 0 ? t('crm.chat.not_sent') : err.message) }
    setBusy(false)
    area.current?.focus()
  }
  const insert = (value) => {
    setText(now => (now.trim() ? `${now.trimEnd()}\n${value}` : value))
    setTimeout(() => area.current?.focus(), 0)
  }
  return (
    <form onSubmit={e => { e.preventDefault(); submit() }} className="shrink-0 border-t border-slate-200 px-2 md:px-3 py-2 space-y-1.5"
      onDragOver={e => !replyTo && e.preventDefault()} onDrop={e => { if (!replyTo) { e.preventDefault(); choose(e.dataTransfer.files[0]) } }}>
      {replyTo && (
        <Chip onClose={onCancelReply} label={t('crm.cancel')}><b className="font-medium">{t(replyTo.isPrivate ? 'crm.chat.to_private' : 'crm.chat.to_public')}</b> {replyTo.message.text}</Chip>
      )}
      {replyTo?.isPrivate && <p className="text-xs text-amber-800 px-1">{t('crm.chat.once')}</p>}
      {file && !replyTo && <Chip onClose={() => setFile(null)} label={t('crm.chat.drop_file')}>{file.name}</Chip>}
      {send.late && !replyTo && <p className="text-xs text-amber-800 px-1">{t('crm.chat.late_hint')}</p>}
      <div className="flex items-end gap-1">
        {!replyTo && (
          <>
            <input ref={picker} type="file" hidden onChange={e => { choose(e.target.files[0]); e.target.value = '' }} accept={chat.channel.type === 'instagram' ? 'image/jpeg,image/png,video/*,audio/*,application/pdf' : undefined} />
            <button type="button" onClick={() => picker.current.click()} disabled={busy} title={t('crm.chat.attach')} aria-label={t('crm.chat.attach')} className="shrink-0 w-10 h-10 inline-flex items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100"><Paperclip size={18} /></button>
          </>
        )}
        <Templates chat={chat} onPick={insert} />
        <textarea ref={area} rows={1} value={text} onChange={e => setText(e.target.value)} maxLength={8000} aria-label={t('crm.chat.write')} placeholder={t('crm.chat.write')}
          onPaste={e => { const f = e.clipboardData.files[0]; if (f && !replyTo) { e.preventDefault(); choose(f) } }}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !touch && !e.nativeEvent.isComposing) { e.preventDefault(); submit() } }}
          className="flex-1 min-w-0 px-3 py-2 bg-white border border-slate-200 rounded-xl text-base md:text-sm resize-none focus:outline-none focus:ring-2 focus:ring-blue-500" />
        <button type="submit" disabled={!ready} title={t('crm.chat.send')} aria-label={t('crm.chat.send')} className={`${primaryBtn} shrink-0 h-10 !px-3`}>{busy ? <Loader size={18} className="animate-spin" /> : <SendHorizontal size={18} />}</button>
      </div>
      {gaps.length > 0 && <p className="text-xs text-amber-800 px-1">{t('crm.chat.gaps', { list: gaps.join(', ') })}</p>}
      {error && <p role="alert" className="text-xs text-red-600 px-1">{error}</p>}
    </form>
  )
}

const Chip = ({ children, onClose, label }) => (
  <div className="flex items-center gap-2 rounded-xl bg-slate-100 px-3 py-1.5 text-xs text-slate-700">
    <span className="flex-1 min-w-0 truncate">{children}</span>
    <button type="button" onClick={onClose} aria-label={label} title={label} className="p-1 -m-1 text-slate-500 hover:text-slate-900"><X size={15} /></button>
  </div>
)

function Templates({ chat, onPick }) {
  return (
    <Popover align="start" width={340} button={<MessageSquareText size={18} />}
      buttonProps={{ title: t('crm.chat.templates'), 'aria-label': t('crm.chat.templates'), className: 'shrink-0 w-10 h-10 inline-flex items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100' }}>
      {close => <TemplateList chat={chat} onPick={(text) => { close(); onPick(text) }} />}
    </Popover>
  )
}

function TemplateList({ chat, onPick }) {
  const { courses, branches, can } = useCrm()
  const [lang, setLang] = useState(null)
  const { data, error, reload } = useLive(async () => {
    const [list, lead] = await Promise.all([crm.templates(), chat.lead ? crm.lead(chat.lead.id).catch(() => null) : null])
    return { list, lead }
  }, chat.id, ['crm_templates'])
  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner className="py-6" />
  const { list, lead } = data
  if (!list.length) return <p className="text-sm text-slate-600 p-3">{t(can.templates ? 'crm.chat.no_templates_yours' : 'crm.chat.no_templates')}</p>
  const language = lang || (lead?.language === 'uz' ? 'uz' : 'ru')
  const branch = branches.find(b => b.id === lead?.branchId)
  // the first word of the name: «Азиза», not «Азиза Каримова»
  const values = { name: (chat.contact.name || '').replace(/^@.*|^\+?\d[\d\s]*$/, '').trim().split(/\s+/)[0], course: courses.find(c => c.id === lead?.courseId)?.name, address: branch?.address }
  return (
    <div>
      <div className="flex gap-1 px-1 pb-1.5">
        {['ru', 'uz'].map(l => <button key={l} type="button" aria-pressed={language === l} onClick={() => setLang(l)} className={`px-2.5 py-1 rounded-lg text-xs ${language === l ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-600 hover:bg-slate-100'}`}>{t(`crm.lang.${l}`)}</button>)}
      </div>
      {list.map(x => {
        const text = fillTemplate(x[language] || x.ru || x.uz, values)
        return (
          <button key={x.id} type="button" onClick={() => onPick(text)} className="block w-full text-left px-3 py-2 rounded-lg hover:bg-slate-100">
            <span className="block text-sm font-medium text-slate-800">{x.name}{!x[language] && <span className="text-xs font-normal text-slate-500"> · {t('crm.tpl.other_language')}</span>}</span>
            <span className="block text-xs text-slate-500 line-clamp-2">{text}</span>
          </button>
        )
      })}
    </div>
  )
}

const Line = ({ label, children }) => <div><dt className="text-xs text-slate-500">{label}</dt><dd className="text-sm text-slate-800">{children}</dd></div>

/** The third column: who this is and what goes on with the deal. */
function ClientPanel({ chat, withLessons, refreshKey, onOpenLead, onOpenContact, onLead, onBooked, onClose }) {
  const { can, people, allStages, pipelines, branchName, courses } = useCrm()
  const [booking, setBooking] = useState(false)
  const leadId = chat.lead?.id
  const { data: lead, reload } = useLive(async () => (leadId ? crm.lead(leadId).catch(() => null) : null), leadId || 'none', ['crm_leads', 'crm_tasks', 'crm_lesson_bookings'])
  useEffect(() => { if (refreshKey) reload() }, [refreshKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const { contact } = chat
  const shown = lead?.id === leadId ? lead : null
  const task = shown?.tasks?.filter(x => !x.doneAt).sort((a, b) => Date.parse(a.dueAt) - Date.parse(b.dueAt))[0]
  const stage = shown && allStages[shown.stageId]
  const isSale = shown && pipelines.find(p => p.id === shown.pipelineId)?.code === 'sales' && stage?.kind === 'open'
  return (
    <div className="p-4 space-y-4" data-testid="client-panel">
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0">
          <button type="button" onClick={() => onOpenContact(contact.id)} className="text-base font-semibold text-slate-900 hover:text-blue-700 text-left [overflow-wrap:anywhere]">{contact.name || t('crm.no_name')}</button>
          {contact.phone && <p className="text-sm text-slate-600">{formatPhone(contact.phone)}</p>}
        </div>
        <button type="button" onClick={onClose} aria-label={t('crm.close')} className="xl:hidden p-2 -m-1 rounded-xl text-slate-500 hover:bg-slate-100"><X size={18} /></button>
      </div>
      {contact.phone && <CallButton contact={{ phones: [contact.phone] }} look="head" />}
      {leadId ? (
        <>
          <dl className="space-y-2.5">
            <Line label={t('crm.chat.stage')}>{dataName(chat.lead.stage.name)}</Line>
            <Line label={t('crm.field.responsible')}>{people[chat.responsibleId]?.name || t('crm.nobody')}</Line>
            {shown && (
              <>
                {(shown.courseId || shown.branchId) && <Line label={t('crm.chat.wants')}>{[courses.find(c => c.id === shown.courseId)?.name, branchName(shown.branchId)].filter(Boolean).join(' · ')}</Line>}
                <Line label={t('crm.chat.task')}>{task ? <>{taskText(task.text)} <span className={`text-xs ${DUE_TEXT[dueState(task.dueAt)]}`}>{formatDue(task.dueAt)}</span></> : t('crm.no_task')}</Line>
              </>
            )}
          </dl>
          <div className="flex flex-wrap gap-2">
            <button type="button" onClick={() => onOpenLead(leadId)} className={quietBtn}><ExternalLink size={15} /> {t('crm.chat.open_deal')}</button>
            {withLessons && can.write && isSale && <button type="button" onClick={() => setBooking(true)} className={quietBtn}><CalendarPlus size={15} /> {t('crm.lessons.book')}</button>}
          </div>
        </>
      ) : (
        <div className="space-y-2">
          <p className="text-sm text-slate-600">{t('crm.chat.no_deal')}</p>
          {can.write && <button type="button" onClick={onLead} className={quietBtn}><Plus size={15} /> {t('crm.chat.make_deal')}</button>}
        </div>
      )}
      {booking && shown && <BookLessonDialog lead={shown} onClose={() => setBooking(false)} onBooked={() => { setBooking(false); onBooked() }} />}
    </div>
  )
}
