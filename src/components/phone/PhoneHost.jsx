// The phone lives in the frame of the site, not on a page: the conversation
// goes on while the person walks around the CRM. Draws nothing for those
// without an extension; the window itself is loaded once the phone is on.

import { useEffect, lazy, Suspense } from 'react'
import { useAuth } from '../../contexts/AuthContext'
import { watchCrm } from '../../backend/crm'
import { USE_SERVER, TOKEN_KEY } from '../../backend/api'
import { tr as t } from '../../i18n'
import { toast } from '../Toaster'
import { LINE_EVENT } from '../crm/LineToggle'
import { usePhone, loadPhone, stopPhone } from '../../phone/store'

const PhoneWindow = lazy(() => import('./PhoneWindow'))

export default function PhoneHost() {
  const { user, hasPermission } = useAuth()
  const { on, pad, call, after } = usePhone()
  const id = USE_SERVER && user?.role !== 'student' && hasPermission('crm') ? user?._docId : null

  useEffect(() => {
    if (!id) return
    let off = false
    const load = () => { if (!off) loadPhone(id) }
    load()
    const stop = watchCrm(['crm_pbx'], load) // the owner gave me an extension or switched the telephony off
    window.addEventListener(LINE_EVENT, load)
    window.addEventListener('online', load)
    // signed out, or in as somebody else, in another tab: this phone is nobody's now
    const left = (e) => { if (e.key === TOKEN_KEY || e.key === null) { off = true; stopPhone() } }
    window.addEventListener('storage', left)
    return () => { stop(); window.removeEventListener(LINE_EVENT, load); window.removeEventListener('online', load); window.removeEventListener('storage', left); stopPhone() }
  }, [id])

  useEffect(() => {
    const tell = ({ detail }) => toast(t(`phone.problem.${detail}`), ['busy', 'silent', 'in_call'].includes(detail) ? 'info' : 'error', 6000)
    window.addEventListener('phone-problem', tell)
    return () => window.removeEventListener('phone-problem', tell)
  }, [])

  if (!on && !pad && !call && !after) return null
  return <Suspense fallback={null}><PhoneWindow /></Suspense>
}
