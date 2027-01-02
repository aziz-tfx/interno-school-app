// Reading amoCRM for the check and the transfer. Only GET requests exist here:
// nothing in amoCRM can be changed through this client.
//
// It runs in its own process next to the API, whose calls have their own queue
// (vercel/_lib/amoFetch.js: up to 5 a second), and amoCRM blocks the
// integration over ~7 a second. Hence 2 a second here.

import { amoFetch, configureAmoFetch, AmoBlockedError } from '../../vercel/_lib/amoFetch.js'
import { refreshAmoToken } from '../../vercel/_lib/amoClient.js'

const PAGE = 250
const INTERVAL_MS = 500
// A dropped connection, a timeout or a 5xx mustn't end a transfer of many minutes
const RETRY_MS = [2000, 5000, 15_000, 30_000, 60_000]
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

/** For a process that does nothing but read amo. */
export const slowDown = () => configureAmoFetch({ minIntervalMs: INTERVAL_MS, retries429: 5 })

/**
 * @param amo       resolveAmo() of the school
 * @param check     called before every request; throws to stop
 */
export function createAmoReader(amo, { check = async () => {}, log = () => {}, retryMs = RETRY_MS } = {}) {
  const state = { ...amo }
  async function get(path) {
    let refreshed = false
    for (let attempt = 0; ; attempt++) {
      await check()
      let res = null
      let problem
      try {
        res = await amoFetch(`https://${state.subdomain}.amocrm.ru${path}`, { headers: { Authorization: `Bearer ${state.accessToken}` } }, { timeoutMs: 60_000 })
      } catch (err) {
        if (err instanceof AmoBlockedError) throw new Error('amoCRM временно закрыл доступ из-за частых запросов. Повторите через час')
        problem = err.cause?.code || err.message
      }
      if (res?.status === 401) {
        if (refreshed) throw new Error('amoCRM не принимает ключ доступа. Обновите его в «Интеграциях»')
        refreshed = true
        const fresh = await refreshAmoToken(state, state.tenantId)
        if (!fresh?.access_token) throw new Error('amoCRM не принимает ключ доступа. Обновите его в «Интеграциях»')
        state.accessToken = fresh.access_token
        state.refreshToken = fresh.refresh_token
        continue
      }
      if (res && (res.status === 429 || res.status >= 500)) problem = `HTTP ${res.status}`
      if (problem) {
        if (attempt >= retryMs.length) throw new Error(`amoCRM не отвечает (${problem}). Повторите позже`)
        log(`amoCRM: ${problem}, retry in ${retryMs[attempt] / 1000} s`)
        await sleep(retryMs[attempt])
        continue
      }
      if (res.status === 204) return null
      if (!res.ok) throw new Error(`amoCRM ответил ${res.status} на ${path.split('?')[0]}`)
      return res.json()
    }
  }
  return { get }
}

/** An amo list, page by page. */
export async function* pages(amo, path, key, size = PAGE) {
  for (let page = 1; ; page++) {
    const sep = path.includes('?') ? '&' : '?'
    const data = await amo.get(`${path}${sep}limit=${size}&page=${page}`)
    const items = data?._embedded?.[key] || []
    if (items.length) yield items
    if (!data?._links?.next || items.length < size) return
  }
}

export const amoField = (entity, code) =>
  ((entity.custom_fields_values || []).find(x => x.field_code === code)?.values || []).map(v => v.value).filter(Boolean)

/** amo users → employees: by the id on the employee's card, then by name. */
export function matchUsers(users, employees) {
  const map = new Map()
  for (const u of users) {
    const name = String(u.name || '').trim().toLowerCase()
    const emp = employees.find(e => Number(e.amo_user_id) === u.id) || employees.find(e => name && (e.amo_name === name || e.name === name))
    if (emp) map.set(u.id, emp.id)
  }
  return map
}

export const amoEmployees = async (db, tenantId) => (await db.query(
  `SELECT id, amo_user_id, lower(btrim(data->>'name')) AS name, lower(btrim(data->>'amoUserName')) AS amo_name
     FROM employees WHERE tenant_id = $1`, [tenantId])).rows
