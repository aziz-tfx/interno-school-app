// Is the «График доплат» module on for this school — for screens outside the
// CRM (payment form, payments, menu). The switch itself is in the CRM settings.

import { useState, useEffect } from 'react'
import { api, USE_SERVER } from './api'
import { useAuth } from '../contexts/AuthContext'

const OFF = { enabled: false, crm: false }
const FRESH_MS = 60_000
let cache = { who: null, at: 0, value: OFF, request: null }

/**
 * { enabled, crm } — crm: the server lets this person into the CRM.
 * Never throws: with no answer it is the last known value, at first «off» —
 * then a payment is saved the old way and the server still makes the schedule.
 */
export function plansStatus(who) {
  if (!USE_SERVER || !who) return Promise.resolve(OFF)
  if (cache.who !== who) cache = { who, at: 0, value: OFF, request: null }
  if (Date.now() - cache.at < FRESH_MS) return Promise.resolve(cache.value)
  const mine = cache
  mine.request ||= api('/api/payment-plans/status')
    .then(value => { mine.value = value; mine.at = Date.now() }, () => {})
    .then(() => { mine.request = null; return mine.value })
  return mine.request
}

/** May this person open the CRM: by the role's rights, or let in by the server (accounts department). */
export function useCrmAllowed() {
  const { user, hasPermission } = useAuth()
  const { crm, ready } = usePlansStatus()
  if (hasPermission('crm')) return { allowed: true, ready: true }
  const accounts = ['financier', 'accountant'].includes(user?.role) && user.customPermissions?.crm === undefined
  return { allowed: accounts && crm, ready: ready || !accounts }
}

/** After the switch is changed on this very screen. */
export const forgetPlansStatus = () => { cache.at = 0 }

/** The same as { enabled, crm, ready } for a component. */
export function usePlansStatus() {
  const { user } = useAuth()
  const who = user && user.role !== 'student' ? user._docId : null
  const [status, setStatus] = useState({ ...(cache.who === who ? cache.value : OFF), ready: false })
  useEffect(() => {
    let alive = true
    plansStatus(who).then(s => { if (alive) setStatus({ ...s, ready: true }) })
    return () => { alive = false }
  }, [who])
  return status
}
