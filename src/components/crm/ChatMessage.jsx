// One message of a chat: text, files, where it came from, and — for ours —
// whether it has gone. Comments carry the post and the actions Instagram gives.

import { useState, useEffect } from 'react'
import { Bot, Check, CheckCheck, Clock, AlertTriangle, Download, Play, Loader, ExternalLink, FileText, Lock, EyeOff } from 'lucide-react'
import { crm } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { useCrm } from './common'

const time = (iso) => new Date(iso).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })
// Reasons with an explanation of ours; the rest show what the channel said
const KNOWN = ['window', 'blocked', 'not_found', 'comment_used', 'comment_old', 'closed_dm', 'taken', 'file', 'file_big', 'file_type', 'permission', 'network', 'rate', 'token', 'too_long', 'read_only', 'broken', 'off', 'no_direct']
const link = 'inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:text-blue-700 py-1 disabled:opacity-50'

export default function ChatMessage({ m, parent, canAnswer, onReply, onRetry, onChanged }) {
  const { people, can } = useCrm()
  const [busy, setBusy] = useState(false)
  const ours = m.direction === 'out'
  const comment = m.kind === 'comment'
  const act = async (fn) => {
    setBusy(true)
    try { await fn() } catch (err) { toast(err.message, 'error') }
    setBusy(false)
  }
  const moderate = (action) => {
    if (action === 'delete' && !window.confirm(t('crm.chat.comment.delete_sure'))) return
    act(async () => onChanged(await crm.moderateComment(m.id, action)))
  }
  const retry = () => {
    // nobody knows whether it has arrived: a second copy may reach the client
    if (m.unclear && !window.confirm(t('crm.chat.unclear_sure'))) return
    act(() => onRetry(m))
  }
  const author = m.authorType === 'ai' ? t(m.followUp ? 'crm.chat.ai_reminder' : 'crm.chat.ai')
    : m.authorType === 'app' ? t('crm.chat.from_app') : ours ? people[m.authorId]?.name : ''
  const about = [
    m.story && t('crm.chat.story'), m.mention && t('crm.chat.mention'), m.ad && t('crm.chat.ad'),
    m.start && `${t('crm.chat.start')}: ${m.start}`, m.privateReply && t('crm.chat.private_reply'),
  ].filter(Boolean)
  const canPrivate = canAnswer && m.privateUntil && Date.parse(m.privateUntil) > Date.now()
  const gone = m.unsent || m.removed
  const empty = !gone && !m.text && !m.attachments.length
  return (
    <li className={`flex ${ours ? 'justify-end' : 'justify-start'}`} data-message={m.id}>
      <div className={`max-w-[85%] md:max-w-[75%] flex flex-col ${ours ? 'items-end' : 'items-start'}`}>
        {comment && !ours && (
          <p className="text-xs text-slate-500 mb-0.5 max-w-full truncate">
            {t('crm.chat.comment')}{m.media?.caption ? `: ${m.media.caption}` : ''}
            {m.media?.link && <> · <a href={m.media.link} target="_blank" rel="noreferrer" className="text-blue-600 hover:underline">{t('crm.chat.comment.post')}</a></>}
          </p>
        )}
        {comment && ours && <p className="text-xs text-slate-500 mb-0.5">{t('crm.chat.public_reply')}</p>}
        {about.length > 0 && <p className="text-xs text-slate-500 mb-0.5">{about.join(' · ')}</p>}
        <div className={`rounded-2xl px-3 py-2 text-sm [overflow-wrap:anywhere] max-w-full ${ours ? 'bg-blue-50 text-slate-900' : 'bg-white border border-slate-200 text-slate-900'} ${m.status === 'error' ? '!bg-red-50' : ''} ${m.hidden ? 'opacity-60' : ''}`}>
          {parent && !comment && <p className="border-l-2 border-slate-300 pl-2 mb-1 text-xs text-slate-500 line-clamp-2">{parent.unsent ? t('crm.chat.unsent') : parent.text || t('crm.chat.a_message')}</p>}
          {gone ? <p className="text-slate-500 italic">{t(m.removed ? 'crm.chat.comment.removed' : 'crm.chat.unsent')}</p> : (
            <>
              {m.attachments.map((a, i) => <Attachment key={a.fileId || i} a={a} />)}
              {m.text && <p className="whitespace-pre-wrap">{m.text}</p>}
              {m.transcript && <p className="whitespace-pre-wrap text-xs text-slate-600 mt-1">{t('crm.chat.transcript')}: {m.transcript}</p>}
              {empty && <p className="text-slate-500 italic">{t('crm.chat.unsupported')}</p>}
            </>
          )}
        </div>
        {m.reaction && <span className="-mt-1.5 ml-2 px-1.5 rounded-full bg-white border border-slate-200 text-xs">{m.reaction}</span>}
        {m.actions.map((a, i) => <p key={i} className="text-xs text-slate-500 mt-0.5 whitespace-pre-wrap text-right">{a}</p>)}
        <p className="flex items-center gap-1 text-[11px] text-slate-500 mt-0.5">
          {m.authorType === 'ai' && <Bot size={12} />}{author && <span>{author} ·</span>}
          {m.hidden && <span className="inline-flex items-center gap-1"><EyeOff size={12} /> {t('crm.chat.comment.hidden')} ·</span>}
          {m.edited && <span>{t('crm.chat.edited')} ·</span>}
          <time dateTime={m.at} title={new Date(m.at).toLocaleString('ru-RU')}>{time(m.at)}</time>
          {ours && <Status m={m} />}
        </p>
        {m.status === 'error' && (
          <div className="text-xs text-red-700 text-right max-w-full">
            <p title={m.errorDetail || undefined}>{t(KNOWN.includes(m.error) ? `crm.chat.err.${m.error}` : 'crm.chat.err.refused')}{!KNOWN.includes(m.error) && m.errorDetail ? `: ${m.errorDetail}` : ''}</p>
            {m.unclear && <p>{t('crm.chat.unclear')}</p>}
            {canAnswer && <button type="button" disabled={busy} onClick={retry} className={link}>{t('crm.chat.repeat')}</button>}
          </div>
        )}
        {comment && !ours && !gone && canAnswer && (
          <div className="flex flex-wrap gap-x-3">
            <button type="button" className={link} onClick={() => onReply(m, false)}>{t('crm.chat.comment.reply')}</button>
            {canPrivate && <button type="button" className={link} onClick={() => onReply(m, true)}><Lock size={12} /> {t('crm.chat.comment.private')}</button>}
            {m.answeredPrivately && <span className="text-xs text-slate-500 py-1">{t('crm.chat.comment.answered')}</span>}
            <button type="button" className={link} disabled={busy} onClick={() => moderate(m.hidden ? 'unhide' : 'hide')}>{t(m.hidden ? 'crm.chat.comment.unhide' : 'crm.chat.comment.hide')}</button>
            {can.templates && <button type="button" className={`${link} !text-red-600`} disabled={busy} onClick={() => moderate('delete')}>{t('crm.chat.comment.delete')}</button>}
          </div>
        )}
      </div>
    </li>
  )
}

function Status({ m }) {
  const [Icon, key, cls] = m.status === 'read' ? [CheckCheck, 'read', 'text-blue-600'] : m.status === 'sent' ? [Check, 'sent', '']
    : m.status === 'error' ? [AlertTriangle, 'error', 'text-red-600'] : [Clock, 'queued', '']
  return <span className={`inline-flex items-center gap-0.5 ${cls}`}><Icon size={13} aria-hidden /> {t(`crm.chat.status.${key}`)}</span>
}

/** A photo is shown at once; sound and video are fetched when asked for. */
function Attachment({ a }) {
  // a story is a photo or a video: the file itself says which
  // and only what the browser shows as a picture is opened in a tab: an SVG could run a script
  const kind = /^image\/(jpeg|png|webp|gif)$/.test(a.mime || '') ? 'image' : /^(video|audio)\//.exec(a.mime || '')?.[1] || 'file'
  const isImage = kind === 'image'
  const [url, setUrl] = useState(null)
  const [state, setState] = useState('') // '' | 'loading' | error text
  const load = async (alive = () => true) => {
    setState('loading')
    try {
      const made = URL.createObjectURL(await crm.fileBlob(a.fileId))
      if (!alive()) { URL.revokeObjectURL(made); return }
      setUrl(made)
      setState('')
    } catch (err) { if (alive()) setState(err.message) }
  }
  useEffect(() => {
    if (!isImage || !a.fileId) return
    let on = true
    load(() => on)
    return () => { on = false }
  }, [a.fileId, isImage]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => { if (url) URL.revokeObjectURL(url) }, [url])

  const name = a.name || t(`crm.chat.file.${a.type}`)
  if (a.state === 'link' && a.url) return <a href={a.url} target="_blank" rel="noreferrer" className={link}><ExternalLink size={13} /> {t(`crm.chat.file.${a.type}`)}</a>
  if (!a.fileId) return <p className="text-slate-500 italic text-xs">{t(a.state === 'pending' ? 'crm.chat.file_loading' : a.type === 'gone' ? 'crm.chat.file.gone' : 'crm.chat.file_lost', { name: t(`crm.chat.file.${a.type}`) })}</p>
  if (url && isImage) return <a href={url} target="_blank" rel="noreferrer"><img src={url} alt={name} className="rounded-xl max-h-72 max-w-full my-0.5" /></a>
  if (url && kind === 'audio') return <audio controls autoPlay src={url} className="h-9 w-60 max-w-full my-0.5" />
  if (url && kind === 'video') return <video controls autoPlay src={url} className="rounded-xl max-h-72 max-w-full my-0.5" />
  const playable = kind === 'audio' || kind === 'video'
  return (
    <div>
      <button type="button" disabled={state === 'loading'} className={link}
        onClick={() => (playable || isImage ? load() : crm.downloadFile({ id: a.fileId, name }).catch(err => setState(err.message)))}>
        {state === 'loading' ? <Loader size={13} className="animate-spin" /> : playable ? <Play size={13} /> : isImage ? <Download size={13} /> : <FileText size={13} />}
        {playable || isImage ? t(`crm.chat.file.${a.type}`) : name}
      </button>
      {state && state !== 'loading' && <p className="text-xs text-red-600">{state}</p>}
    </div>
  )
}
