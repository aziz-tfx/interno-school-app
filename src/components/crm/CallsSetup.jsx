// Under the rule «Звонки»: is the telephony connected, who has no extension,
// and the address for OnlinePBX to report calls to at once.

import { useState } from 'react'
import { Link } from 'react-router-dom'
import { CheckCircle, AlertTriangle, Copy, Loader } from 'lucide-react'
import { crm, formatDateTime } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { Failed, Spinner, quietBtn } from './common'
import { useLive } from './useLive'

const Line = ({ ok, children }) => (
  <p className="flex items-start gap-2 text-sm text-slate-700">
    {ok ? <CheckCircle size={16} className="text-emerald-600 shrink-0 mt-0.5" /> : <AlertTriangle size={16} className="text-amber-600 shrink-0 mt-0.5" />}
    <span className="min-w-0">{children}</span>
  </p>
)

export default function CallsSetup({ own }) {
  const { data: s, error, reload } = useLive(() => crm.callsSetup(), 'setup', ['crm_calls'], { delay: 3000 })
  const [busy, setBusy] = useState(false)
  if (!s) return error ? <Failed error={error} onRetry={reload} /> : <Spinner className="py-4" />
  if (own && !s.connected) return <p className="mt-3 md:ml-7 text-sm text-slate-500">{t('crm.pbx.instead')}</p>
  const copy = () => navigator.clipboard.writeText(s.eventUrl).then(() => toast(t('crm.copied'), 'success', 1500), () => toast(t('crm.calls.setup.copy_failed'), 'error'))
  const sync = async () => {
    setBusy(true)
    try {
      const r = await crm.syncCalls()
      toast(r.busy ? t('crm.calls.setup.busy') : t('crm.calls.setup.loaded', { n: r.stored }), 'success')
      reload()
    } catch (err) { toast(err.message, 'error') }
    setBusy(false)
  }
  return (
    <div className="mt-3 md:ml-7 space-y-3" data-testid="calls-setup">
      <Line ok={s.connected}>
        {s.connected ? <>{t('crm.calls.setup.on')}{s.syncedAt && <span className="text-slate-500"> · {t('crm.calls.setup.synced', { at: formatDateTime(s.syncedAt) })}</span>}</>
          : <>{t('crm.calls.setup.off')} <Link to="/integrations" className="font-medium text-blue-600 hover:text-blue-700">{t('crm.calls.setup.open')}</Link></>}
      </Line>
      {!s.accessOn && <Line>{t('crm.calls.setup.no_access')}</Line>}
      {s.noExtension.length > 0 && <Line>{t('crm.calls.setup.no_ext', { names: s.noExtension.join(', ') })}</Line>}
      {s.eventUrl && (
        <>
          <Line ok={!!s.eventAt}>{s.eventAt ? t('crm.calls.setup.events_on', { at: formatDateTime(s.eventAt) }) : t('crm.calls.setup.events_off')}</Line>
          <div className="rounded-xl bg-white/60 border border-slate-200 p-3 space-y-2">
            <p className="text-sm text-slate-600">{t('crm.calls.setup.events_how')}</p>
            <div className="flex gap-2">
              <input readOnly value={s.eventUrl} onFocus={e => e.target.select()} aria-label={t('crm.calls.setup.address')} className="flex-1 min-w-0 px-3 py-2 bg-white/70 border border-slate-200 rounded-xl text-xs font-mono text-slate-700" />
              <button type="button" onClick={copy} className={quietBtn}><Copy size={14} /> <span className="max-sm:hidden">{t('crm.copy')}</span></button>
            </div>
            <p className="text-xs text-slate-500">{t('crm.calls.setup.events_secret')}</p>
          </div>
        </>
      )}
      {s.connected && <button type="button" onClick={sync} disabled={busy} className={quietBtn}>{busy && <Loader size={14} className="animate-spin" />} {t('crm.calls.setup.sync')}</button>}
    </div>
  )
}
