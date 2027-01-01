// CRM settings → «Каналы»: which Instagram accounts and Telegram bots bring
// their messages here, whether they work and whether the CRM may answer.
// Keys are only ever entered here; the server never shows them back.

import { useState, useEffect } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { Copy, Plus, RotateCw, Loader, Instagram, Send, ChevronDown } from 'lucide-react'
import { crm, formatDateTime, ago } from '../../backend/crm'
import { tr as t, currentLanguage } from '../../i18n'
import { errorUz } from '../../locales/crmDataUz'
import { toast } from '../Toaster'
import { Spinner, Failed, Stale, inputCls, primaryBtn, quietBtn } from './common'
import { useLive } from './useLive'
import { Dialog, Field } from './PlanDialogs'
import { ChannelIcon } from './CrmChats'

const DAY = 86_400_000

export default function ChannelSettings() {
  const { data, error, reload } = useLive(() => crm.channels(), 'channels', ['crm_channels'])
  const [adding, setAdding] = useState(false)
  useLoginResult(reload)
  if (!data) return error ? <Failed error={error} onRetry={reload} /> : <Spinner />
  const { channels, meta } = data
  const instagram = channels.filter(c => c.type === 'instagram')
  const telegram = channels.filter(c => c.type === 'telegram')
  return (
    <div className="space-y-6">
      <Stale error={error} onRetry={reload} />
      <section className="space-y-3">
        <Head icon={Instagram} title="Instagram" text={t('crm.ch.ig_text')}>
          {meta.hasSecret && <ConnectInstagram again={instagram.length > 0} />}
        </Head>
        {instagram.map(c => <Channel key={c.id} c={c} onChanged={reload} />)}
        {instagram.length === 0 && meta.hasSecret && <p className="text-sm text-slate-500">{t('crm.ch.ig_none')}</p>}
        <MetaApp key={`${meta.appId}:${meta.configId}:${meta.hasSecret}`} meta={meta} onSaved={reload} />
      </section>
      <section className="space-y-3">
        <Head icon={Send} title="Telegram" text={t('crm.ch.tg_text')}>
          <button type="button" onClick={() => setAdding(true)} className={telegram.length ? quietBtn : primaryBtn}><Plus size={16} /> {t('crm.ch.tg_add')}</button>
        </Head>
        {telegram.map(c => <Channel key={c.id} c={c} onChanged={reload} />)}
      </section>
      {adding && <TelegramForm onClose={() => setAdding(false)} onSaved={() => { setAdding(false); toast(t('crm.ch.connected'), 'success'); reload() }} />}
    </div>
  )
}

/** Meta's window sends the person back here with the result in the address. */
function useLoginResult(reload) {
  const { search, pathname } = useLocation()
  const navigate = useNavigate()
  useEffect(() => {
    const p = new URLSearchParams(search)
    const failed = p.get('channelError')
    if (!failed && !p.get('connected')) return
    if (failed) toast(failed === 'cancelled' ? t('crm.ch.ig_cancelled') : (currentLanguage() === 'uz' && errorUz(failed)) || failed, 'error', 8000)
    else toast(t('crm.ch.ig_done'), 'success', 6000)
    navigate(pathname, { replace: true })
    reload()
  }, [search]) // eslint-disable-line react-hooks/exhaustive-deps
}

const Head = ({ icon: Icon, title, text, children }) => (
  <div className="flex flex-wrap items-start gap-3">
    <div className="flex-1 min-w-[220px]">
      <h3 className="flex items-center gap-2 text-base font-semibold text-slate-900"><Icon size={18} /> {title}</h3>
      <p className="text-sm text-slate-500 mt-0.5">{text}</p>
    </div>
    {children}
  </div>
)

function ConnectInstagram({ again }) {
  const [busy, setBusy] = useState(false)
  const go = async () => {
    setBusy(true)
    try { window.location.assign((await crm.instagramLogin()).url) } catch (err) { toast(err.message, 'error'); setBusy(false) }
  }
  return <button type="button" onClick={go} disabled={busy} className={again ? quietBtn : primaryBtn}>{busy ? <Loader size={16} className="animate-spin" /> : <Plus size={16} />} {t(again ? 'crm.ch.ig_again' : 'crm.ch.ig_connect')}</button>
}

function Channel({ c, onChanged }) {
  const [busy, setBusy] = useState('')
  const act = async (name, fn) => {
    setBusy(name)
    try { await fn() } catch (err) { toast(err.message, 'error') }
    await onChanged()
    setBusy('')
  }
  const check = () => act('check', async () => {
    const r = await crm.checkChannel(c.id)
    toast(r.ok ? t('crm.ch.works') : `${t('crm.ch.check_failed')}: ${r.error}`, r.ok ? 'success' : 'error')
  })
  const disconnect = () => { if (window.confirm(t('crm.ch.disconnect_sure', { name: c.name }))) act('off', () => crm.disconnectChannel(c.id)) }
  const allow = () => {
    // from here on both could answer one client
    if (!c.canSend && c.type === 'instagram' && !window.confirm(t('crm.ch.can_send_sure'))) return
    act('send', () => crm.updateChannel(c.id, { canSend: !c.canSend }))
  }
  const soon = c.expiresAt && Date.parse(c.expiresAt) - Date.now() < 7 * DAY
  const [tone, word] = c.status === 'error' ? ['bg-red-100 text-red-700', 'broken'] : c.canSend ? ['bg-emerald-100 text-emerald-700', 'ok'] : ['bg-slate-200 text-slate-700', 'reads']
  const facts = [
    [t('crm.ch.last_in'), c.lastInboundAt ? `${formatDateTime(c.lastInboundAt)} (${t('crm.ch.ago', { time: ago(c.lastInboundAt) })})` : t('crm.ch.never')],
    [t('crm.ch.checked'), c.checkedAt ? formatDateTime(c.checkedAt) : t('crm.ch.never')],
    c.lastErrorAt && [t('crm.ch.last_error'), `${formatDateTime(c.lastErrorAt)}${c.lastError ? `: ${c.lastError}` : ''}`],
    c.expiresAt && [t('crm.ch.expires'), `${formatDateTime(c.expiresAt)} ${t('crm.ch.renews')}`],
  ].filter(Boolean)
  return (
    <article className="rounded-2xl bg-white/60 border border-slate-200 p-4 space-y-3" data-channel={c.id}>
      <div className="flex flex-wrap items-center gap-2">
        <ChannelIcon type={c.type} size={18} />
        <h4 className="text-sm font-semibold text-slate-900">{c.name}</h4>
        <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${tone}`}>{t(`crm.ch.st.${word}`)}</span>
      </div>
      {c.status === 'error' && <p className="text-sm text-red-700">{t('crm.ch.broken_text')}</p>}
      {soon && <p className="text-sm text-amber-800">{t('crm.ch.expires_soon')}</p>}
      <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-1.5">
        {facts.map(([k, v]) => <div key={k}><dt className="text-xs text-slate-500">{k}</dt><dd className="text-sm text-slate-800 [overflow-wrap:anywhere]">{v}</dd></div>)}
      </dl>
      <div className="space-y-2">
        <Tick checked={c.canSend} disabled={!!busy} onChange={allow} label={t('crm.ch.can_send')} hint={t(c.type === 'instagram' ? 'crm.ch.can_send_ig' : 'crm.ch.can_send_tg')} />
        {c.type === 'instagram' && <Tick checked={c.humanAgent} disabled={!!busy} onChange={() => act('human', () => crm.updateChannel(c.id, { humanAgent: !c.humanAgent }))} label={t('crm.ch.human')} hint={t('crm.ch.human_text')} />}
      </div>
      <div className="flex flex-wrap gap-2">
        <button type="button" onClick={check} disabled={!!busy} className={quietBtn}><RotateCw size={15} className={busy === 'check' ? 'animate-spin' : ''} /> {t('crm.ch.check')}</button>
        <button type="button" onClick={disconnect} disabled={!!busy} className="px-3 py-2 rounded-xl text-sm text-red-600 hover:bg-red-50 disabled:opacity-50">{t('crm.ch.disconnect')}</button>
      </div>
    </article>
  )
}

const Tick = ({ checked, disabled, onChange, label, hint }) => (
  <label className="flex items-start gap-3 cursor-pointer">
    <input type="checkbox" className="mt-0.5 w-4 h-4 shrink-0" checked={checked} disabled={disabled} onChange={onChange} />
    <span><span className="block text-sm text-slate-800">{label}</span><span className="block text-xs text-slate-500">{hint}</span></span>
  </label>
)

/** The school's app at Meta: set once, folded away afterwards. */
function MetaApp({ meta, onSaved }) {
  const [open, setOpen] = useState(!meta.hasSecret)
  const [form, setForm] = useState({ appId: meta.appId, configId: meta.configId, secret: '' })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const set = (k, clean = (v) => v) => (e) => setForm(f => ({ ...f, [k]: clean(e.target.value) }))
  const digits = (v) => v.replace(/\D/g, '')
  const ready = form.appId.length > 4 && form.configId.length > 4 && (meta.hasSecret || form.secret.trim())
  const save = async (e) => {
    e.preventDefault()
    setBusy(true)
    setError('')
    try {
      await crm.saveMetaApp({ appId: form.appId, configId: form.configId, ...(form.secret.trim() && { secret: form.secret.trim() }) })
      toast(t('crm.saved'), 'success', 1500)
      await onSaved()
    } catch (err) { setError(err.message) }
    setBusy(false)
  }
  return (
    <div className="rounded-2xl border border-slate-200 bg-white/40">
      <button type="button" aria-expanded={open} onClick={() => setOpen(o => !o)} className="w-full flex items-center gap-2 px-4 py-3 text-sm font-medium text-slate-800 text-left">
        <span className="flex-1">{t('crm.ch.app')}</span><ChevronDown size={16} className={`text-slate-500 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="px-4 pb-4 space-y-4">
          <form onSubmit={save} className="space-y-3" autoComplete="off">
            <p className="text-sm text-slate-500">{t('crm.ch.app_text')}</p>
            <div className="grid sm:grid-cols-3 gap-3">
              <Field label="App ID"><input className={inputCls} inputMode="numeric" value={form.appId} onChange={set('appId', digits)} /></Field>
              <Field label="Configuration ID"><input className={inputCls} inputMode="numeric" value={form.configId} onChange={set('configId', digits)} /></Field>
              <Field label="App Secret"><input className={inputCls} type="password" autoComplete="new-password" value={form.secret} onChange={set('secret')} placeholder={meta.hasSecret ? t('crm.ch.secret_saved') : ''} /></Field>
            </div>
            {error && <p role="alert" className="text-sm text-red-600">{error}</p>}
            <button type="submit" disabled={!ready || busy} className={primaryBtn}>{t('crm.pay.save')}</button>
          </form>
          <div className="space-y-2">
            <p className="text-sm text-slate-500">{t('crm.ch.addresses')}</p>
            <CopyLine label="Callback URL" value={meta.webhookUrl} />
            <CopyLine label="Verify token" value={meta.verifyToken} empty={t('crm.ch.verify_later')} />
            <CopyLine label="Valid OAuth Redirect URI" value={meta.redirectUrl} />
          </div>
        </div>
      )}
    </div>
  )
}

function CopyLine({ label, value, empty = t('crm.ch.no_domain') }) {
  const copy = () => navigator.clipboard?.writeText(value).then(() => toast(t('crm.copied'), 'success', 1500)).catch(() => {})
  return (
    <div className="flex items-center gap-2">
      <div className="flex-1 min-w-0"><p className="text-xs text-slate-500">{label}</p><p className={`text-sm [overflow-wrap:anywhere] ${value ? 'text-slate-800' : 'text-slate-500'}`}>{value || empty}</p></div>
      {value && <button type="button" onClick={copy} aria-label={`${t('crm.copy')}: ${label}`} title={t('crm.copy')} className="p-2 rounded-xl text-slate-500 hover:text-slate-900 hover:bg-white"><Copy size={16} /></button>}
    </div>
  )
}

function TelegramForm({ onClose, onSaved }) {
  const [token, setToken] = useState('')
  const [taken, setTaken] = useState(null) // another program gets this bot's messages now
  const save = async () => {
    const r = await crm.connectTelegram(token.trim(), !!taken)
    if (r.needsConfirm) { setTaken(r); throw new Error(t('crm.ch.tg_taken', { name: r.name, host: r.host })) }
    onSaved()
  }
  return (
    <Dialog title={t('crm.ch.tg_add')} submit={t(taken ? 'crm.ch.tg_anyway' : 'crm.ch.connect')} ready={!!token.trim()} danger={!!taken} onClose={onClose} onSave={save}>
      <p className="text-sm text-slate-600">{t('crm.ch.tg_how')}</p>
      <Field label={t('crm.ch.tg_token')}><input className={inputCls} type="password" autoComplete="new-password" value={token} onChange={e => { setToken(e.target.value); setTaken(null) }} autoFocus /></Field>
    </Dialog>
  )
}
