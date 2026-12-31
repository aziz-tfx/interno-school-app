// Data of a CRM screen: loaded on opening, again whenever one of `tables`
// changes on the server (someone else's edit) and when the network returns.
// A failed refresh keeps what is already on screen — `error` says it is stale.

import { useState, useEffect, useRef, useCallback } from 'react'
import { watchCrm } from '../../backend/crm'

/**
 * @param fetcher  () => Promise<data>
 * @param key      what is being shown; a new key loads anew (old data stays until then)
 * @param tables   server tables to watch
 * @param hold     a ref: while true, refreshes wait (a card is being dragged)
 */
export function useLive(fetcher, key, tables, { delay = 400, hold } = {}) {
  const [state, setState] = useState({ data: null, error: null, key: null })
  const latest = useRef(fetcher)
  latest.current = fetcher
  const request = useRef(0)
  const timer = useRef(null)

  const reload = useCallback(async () => {
    const n = ++request.current
    const ok = () => n === request.current // a newer request or key has taken over
    try {
      const data = await latest.current()
      if (ok()) setState({ data, error: null, key })
    } catch (error) {
      if (ok()) setState(s => ({ ...s, error }))
    }
  }, [key])

  const soon = useCallback(() => {
    clearTimeout(timer.current)
    timer.current = setTimeout(function run() {
      if (hold?.current) timer.current = setTimeout(run, 500)
      else reload()
    }, delay)
  }, [reload, delay, hold])

  useEffect(() => {
    reload()
    return () => { request.current++; clearTimeout(timer.current) }
  }, [reload])

  const names = tables.join(',')
  useEffect(() => {
    const stop = watchCrm(names.split(','), soon)
    window.addEventListener('online', soon)
    return () => { stop(); window.removeEventListener('online', soon) }
  }, [names, soon])

  const setData = useCallback((fn) => setState(s => ({ ...s, data: fn(s.data) })), [])
  return { data: state.data, error: state.error, loading: state.key !== key && !state.error, reload, setData }
}

/** Re-renders every minute: «без ответа 14 мин» grows while you look at it. */
export function useMinute() {
  const [, tick] = useState(0)
  useEffect(() => {
    const timer = setInterval(() => tick(n => n + 1), 60_000)
    return () => clearInterval(timer)
  }, [])
}
