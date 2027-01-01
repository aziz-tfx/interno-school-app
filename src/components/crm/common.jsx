// Small pieces used on every CRM screen: loading / error states and the
// «Позвонить» / «Написать» buttons.

import { createContext, useContext, useState, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { Link, useLocation } from 'react-router-dom'
import { Loader, RotateCw, WifiOff, Phone, MessageCircle } from 'lucide-react'
import { crm, writeLinks, formatPhone, ruleOf } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { usePhone, dial as dialHere } from '../../phone/store'

/** What every CRM screen needs: funnels, people, rights… (filled by pages/Crm.jsx) */
export const CrmContext = createContext(null)
export const useCrm = () => useContext(CrmContext)

export const inputCls = 'w-full px-3 py-2 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'
export const primaryBtn = 'inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-xl text-sm font-medium bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40'
export const quietBtn = 'inline-flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl text-sm text-slate-700 bg-white/70 border border-slate-200 hover:bg-white disabled:opacity-40'

export function Spinner({ className = 'py-16' }) {
  return (
    <div className={`flex items-center justify-center ${className}`} role="status" aria-label={t('crm.loading')}>
      <Loader size={22} className="animate-spin text-slate-400" />
    </div>
  )
}

/** Nothing could be loaded. */
export function Failed({ error, onRetry }) {
  return (
    <div className="text-center py-12 px-4 space-y-3" role="alert">
      <p className="text-sm text-slate-600">{error?.status === 0 ? t('crm.offline') : error?.message || t('crm.load_failed')}</p>
      <button type="button" onClick={onRetry} className={quietBtn}><RotateCw size={14} /> {t('crm.retry')}</button>
    </div>
  )
}

/** Something is on screen, but the last refresh failed. */
export function Stale({ error, onRetry }) {
  if (!error) return null
  return (
    <div className="flex items-center gap-2 text-xs text-amber-800 bg-amber-50 rounded-xl px-3 py-1.5" role="status">
      <WifiOff size={13} className="shrink-0" />
      <span className="flex-1 min-w-0">{t('crm.stale')}</span>
      <button type="button" onClick={onRetry} className="font-medium underline">{t('crm.retry')}</button>
    </div>
  )
}

/** A menu under its button; `children(close)` gives the items. */
export function Popover({ button, buttonProps, children, width = 224, align = 'end' }) {
  const [box, setBox] = useState(null) // the button's place on screen while open
  const btn = useRef(null)
  const menu = useRef(null)
  const close = () => setBox(null)

  useEffect(() => {
    if (!box) return
    const outside = (e) => { if (!menu.current?.contains(e.target) && !btn.current?.contains(e.target)) close() }
    const key = (e) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      close()
      btn.current?.focus()
    }
    const moved = (e) => { if (!menu.current?.contains(e.target)) close() }
    document.addEventListener('mousedown', outside)
    document.addEventListener('keydown', key, true)
    window.addEventListener('resize', close)
    document.addEventListener('scroll', moved, true)
    return () => {
      document.removeEventListener('mousedown', outside)
      document.removeEventListener('keydown', key, true)
      window.removeEventListener('resize', close)
      document.removeEventListener('scroll', moved, true)
    }
  }, [box])

  // Portal: glass cards and the board's scroll areas would clip it
  const w = Math.min(width, window.innerWidth - 16)
  const place = box && {
    width: w,
    left: Math.max(8, Math.min(align === 'end' ? box.right - w : box.left, window.innerWidth - w - 8)),
    ...(box.bottom > window.innerHeight * 0.6 ? { bottom: window.innerHeight - box.top + 4 } : { top: box.bottom + 4 }),
  }
  return (
    <>
      <button type="button" ref={btn} aria-haspopup="true" aria-expanded={!!box} {...buttonProps}
        onClick={(e) => { e.stopPropagation(); setBox(box ? null : btn.current.getBoundingClientRect()) }}>
        {button}
      </button>
      {box && createPortal(
        <div ref={menu} data-popover style={place} onClick={e => e.stopPropagation()}
          className="crm fixed z-[60] max-h-[55vh] overflow-y-auto rounded-xl bg-white shadow-xl border border-slate-200 p-1.5">
          {children(close)}
        </div>, document.body)}
    </>
  )
}
export const menuItem = 'w-full flex items-center gap-2 px-3 py-2.5 rounded-lg text-sm text-left text-slate-700 hover:bg-slate-100'

const ACTION = {
  // rows of a list: icons on a computer, words on a phone
  row: 'btn inline-flex items-center justify-center gap-1.5 rounded-lg text-xs font-medium px-2.5 py-2 max-md:flex-1',
  // the head of a deal
  head: 'btn inline-flex items-center justify-center gap-1.5 rounded-xl text-sm font-medium px-3.5 py-2 max-md:flex-1 max-md:px-2',
}

/** Calls from the browser by the school's own telephony, by OnlinePBX when the school wants it, else opens the phone. */
export function CallButton({ contact, look = 'row' }) {
  const { me, people, settings } = useCrm() || {}
  const [dialing, setDialing] = useState(false)
  const { ext, call } = usePhone()
  const phone = contact?.phones?.[0]
  const cls = `${ACTION[look]} ${look === 'head' ? 'bg-blue-600 text-white hover:bg-blue-700' : 'bg-blue-50 text-blue-700 hover:bg-blue-100'}`
  const body = <><Phone size={look === 'head' ? 16 : 14} className="shrink-0" /> <span>{t('crm.call')}</span></>
  if (!phone) return <button type="button" disabled title={t('crm.no_phone')} className={`${cls} opacity-40`}>{body}</button>
  if (ext) return <button type="button" disabled={!!call} onClick={(e) => { e.stopPropagation(); dialHere(phone) }} title={formatPhone(phone)} className={`${cls} disabled:opacity-50`}>{body}</button>
  if (ruleOf(settings, 'calls')?.dial && settings.can?.calls && people?.[me]?.pbxExt && /^998\d{9}$/.test(phone)) {
    const dial = async (e) => {
      e.stopPropagation()
      setDialing(true)
      try {
        await crm.dial(phone)
        toast(t('crm.calls.dialing'), 'success')
      } catch (err) { toast(err.message, 'error') }
      setTimeout(() => setDialing(false), 4000) // a second press would make a second call
    }
    return <button type="button" disabled={dialing} onClick={dial} title={formatPhone(phone)} className={`${cls} disabled:opacity-50`}>{body}</button>
  }
  return <a href={`tel:+${phone}`} title={formatPhone(phone)} onClick={e => e.stopPropagation()} className={cls}>{body}</a>
}

/** Opens the client's chat in the CRM (`chats`), else their Telegram or Instagram; with several, asks which. */
export function WriteButton({ contact, source, look = 'row', chats = [] }) {
  const own = chats.map(c => ({ id: c.id, to: `/crm/chats?chat=${c.id}`, label: `${t('crm.chat.in_crm')} · ${c.channel.name}` }))
  const links = own.length ? own : writeLinks(contact, source)
  const cls = `${ACTION[look]} bg-white/70 border border-slate-200 text-slate-700 hover:bg-white`
  const body = <><MessageCircle size={look === 'head' ? 16 : 14} className="shrink-0" /> <span>{t('crm.write')}</span></>
  if (!links.length) return <button type="button" disabled title={t('crm.no_messenger')} className={`${cls} opacity-40`}>{body}</button>
  if (links.length === 1) {
    if (links[0].to) return <Link to={links[0].to} title={links[0].label} onClick={e => e.stopPropagation()} className={cls}>{body}</Link>
    return <a href={links[0].href} target="_blank" rel="noreferrer" title={links[0].label} onClick={e => e.stopPropagation()} className={cls}>{body}</a>
  }
  return (
    <Popover button={body} buttonProps={{ className: cls }}>
      {close => links.map(l => (l.to ? <Link key={l.id} to={l.to} onClick={close} className={menuItem}>{l.label}</Link> : (
        <a key={l.id} href={l.href} target="_blank" rel="noreferrer" onClick={close} className={menuItem}>{l.label}</a>
      )))}
    </Popover>
  )
}

/** One row that scrolls sideways; the current tab is brought into view. */
export function NavTabs({ ready, children, ...rest }) {
  const row = useRef(null)
  const { pathname, search } = useLocation()
  useEffect(() => {
    const now = row.current?.querySelector('[aria-current]')
    if (!now) return
    const left = now.offsetLeft - row.current.offsetLeft
    if (left < row.current.scrollLeft || left + now.offsetWidth > row.current.scrollLeft + row.current.clientWidth) row.current.scrollTo({ left: left - 40 })
  }, [pathname, search, ready])
  return <div ref={row} {...rest} className="flex-1 min-w-0 flex gap-0.5 overflow-x-auto no-scrollbar">{children}</div>
}
