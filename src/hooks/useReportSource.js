// Screens built on amoCRM (or on hand-typed figures) can show the CRM instead.
// The choice appears once the rule `analytics` is on, is kept in the browser
// and is the same on every such screen. By default nothing changes.

import { useState, useEffect, useRef } from 'react'
import { USE_SERVER } from '../backend/api'
import { crm, watchCrm, ruleOf } from '../backend/crm'

const KEY = 'reportSource'
const saved = () => { try { return localStorage.getItem(KEY) === 'crm' } catch { return false } }

/** @returns { available, crm: the CRM is chosen, choose(boolean) } */
export function useReportSource() {
  const [available, setAvailable] = useState(false)
  const [chosen, setChosen] = useState(saved)
  useEffect(() => {
    if (!USE_SERVER) return
    let here = true
    crm.settings().then(s => here && setAvailable(!!ruleOf(s, 'analytics')))
      .catch(() => { /* an old server, or a role without the CRM: the screen stays as it was */ })
    return () => { here = false }
  }, [])
  const choose = (on) => {
    setChosen(on)
    try { localStorage.setItem(KEY, on ? 'crm' : 'amo') } catch { /* private window */ }
  }
  return { available, crm: available && chosen, choose }
}

/** Calls back when the figures of the CRM may have changed. */
export function useCrmLive(on, onChange) {
  const latest = useRef(onChange)
  latest.current = onChange
  useEffect(() => {
    if (!on) return
    let timer = null
    const stop = watchCrm(['crm_leads', 'crm_calls', 'payments'], () => {
      clearTimeout(timer)
      timer = setTimeout(() => latest.current(), 5000)
    })
    return () => { clearTimeout(timer); stop() }
  }, [on])
}

/** The month of the CRM in the amo shape; `month: null` — not needed now. */
export function useCrmMonth(month) {
  const [state, setState] = useState({ month: null, data: null, error: null })
  const [tick, setTick] = useState(0)
  useCrmLive(!!month, () => setTick(n => n + 1))
  useEffect(() => {
    if (!month) return
    let here = true
    crm.performance(month).then(data => here && setState({ month, data, error: null }))
      .catch(err => here && setState(s => ({ month, data: s.month === month ? s.data : null, error: err.message })))
    return () => { here = false }
  }, [month, tick])
  const now = state.month === month
  return { data: now ? state.data : null, error: now ? state.error : null }
}
