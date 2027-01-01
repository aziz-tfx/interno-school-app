// Automation of the CRM (docs/ТЗ_CRM.md, section 9):
//
//   PATCH /api/crm/settings/rules/:key   { enabled?, params? } — owner and admin;
//                                        rop — the parameters of the distribution
//   PUT   /api/crm/settings/work-hours   { days: { 1: { start, end } … } } — owner and admin
//   GET   /api/crm/line                  am I on the line; heads — everybody
//   POST  /api/crm/line                  { online, pause?, employeeId? } — a colleague's by a head;
//                                        pause: 'dnd' (requests, no calls) | 'break'

import { tx } from '../../db.js'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { audit } from '../../lib/audit.js'
import { AUTOMATION_KEYS, loadRules, setRule, workHours } from '../../crm/rules.js'
import { cleanParams, defaultParams } from '../../../shared/crmRules.js'
import { codedPipeline } from '../../crm/sales.js'
import { returnFunnel } from '../../crm/returns.js'
import { lineState, lineUsed, setOnline } from '../../crm/distribution.js'
import { ownPbx } from '../../crm/pbx/own.js'
import { CRM_MANAGER_ROLES } from '../../crm/access.js'
import { crmGuards } from './guard.js'

const LABELS = {
  distribution: 'распределение заявок', no_answer: 'передача заявки без ответа', auto_in_work: '«Взято в работу» ставит система',
  response_time: 'время ответа по звонкам и сообщениям', lessons: 'открытые уроки', return_leads: 'возврат лидов',
  missed_calls: 'задача по пропущенному звонку', stuck: 'зависшие сделки', chats: 'чаты', calls: 'раздел «Звонки»', own_pbx: 'своя АТС', analytics: 'отчёты CRM', work_hours: 'рабочие часы школы',
}
const ANY_FUNNEL = new Set(['missed_calls', 'response_time', 'chats', 'calls', 'own_pbx'])
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/

/** The rules as the site needs them: { distribution: { enabled, params }, … }. */
export const automationView = (rules) => Object.fromEntries(AUTOMATION_KEYS.map((k) => {
  const { since = null, ...params } = rules[k].params
  return [k, { enabled: rules[k].enabled, since, params }]
}))

export default async function crmAutomationRoutes(app, { pool }) {
  const { crm, write, owner } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId
  const isOwner = (req) => ['owner', 'admin'].includes(req.user.role)

  app.patch('/api/crm/settings/rules/:key', {
    ...crm,
    schema: { body: { type: 'object', properties: { enabled: { type: 'boolean' }, params: { type: 'object' } } } },
  }, async (req) => {
    const { key } = req.params
    const { enabled, params } = req.body || {}
    if (!AUTOMATION_KEYS.includes(key)) throw notFound('Правило не найдено')
    if (!isOwner(req) && !(req.user.role === 'rop' && key === 'distribution' && enabled === undefined)) {
      throw forbidden('Это может только владелец или администратор')
    }
    const view = await tx(pool, async (db) => {
      await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-rules:${T(req)}`])
      const before = (await loadRules(db, T(req)))[key]
      const on = enabled ?? before.enabled
      if (key === 'chats' && before.enabled && !on) {
        const { rows: [live] } = await db.query(`SELECT 1 FROM crm_channels WHERE tenant_id = $1 AND status <> 'off' LIMIT 1`, [T(req)])
        if (live) throw badRequest('Сначала отключите каналы: иначе сообщения клиентов некому будет показать')
      }
      if (key === 'own_pbx' && on && !before.enabled) {
        if (!(await loadRules(db, T(req))).calls.enabled) throw badRequest('Сначала включите раздел «Звонки»')
        if (!await ownPbx(db, T(req))) throw badRequest('Сначала подключите сервер АТС')
      }
      let clean
      try { clean = cleanParams(key, params || {}) } catch (err) { throw badRequest(err.message) }
      const next = { ...before.params, ...clean }
      if (on && !before.enabled) {
        if (!ANY_FUNNEL.has(key)) {
          const sales = await codedPipeline(db, T(req), 'sales')
          if (!sales?.stages.new || !sales.stages.in_work) throw badRequest('Сначала примените новые этапы воронок')
          if (key === 'return_leads' && !await returnFunnel(db, T(req))) throw badRequest('Сначала примените новые этапы воронок')
        }
        next.since = new Date().toISOString() // rules leave alone what happened before them
      }
      await setRule(db, T(req), key, on, next, req.user.employeeId)
      // phones in open browsers look again whether they are still there
      if (['calls', 'own_pbx'].includes(key)) await db.query('UPDATE crm_pbx SET config = config WHERE tenant_id = $1', [T(req)])
      if (before.enabled && !on && ['distribution', 'calls', 'own_pbx'].includes(key) && !lineUsed(await loadRules(db, T(req)))) { // nothing needs the line any more
        await db.query(`UPDATE crm_agent_status SET online = false, pause = NULL, source = 'schedule', since = now() WHERE tenant_id = $1 AND (online OR pause IS NOT NULL)`, [T(req)])
      }
      await audit(db, T(req), req.user, {
        action: 'update', collection: 'crm_rules', documentId: key, before: { enabled: before.enabled, params: before.params }, after: { enabled: on, params: next },
        description: on === before.enabled ? `CRM: изменены настройки — ${LABELS[key]}` : `CRM: ${on ? 'включено' : 'выключено'} — ${LABELS[key]}`,
      })
      return automationView(await loadRules(db, T(req)))[key]
    })
    if (['calls', 'own_pbx'].includes(key)) app.ownPbx.poke(T(req))
    return view
  })

  app.put('/api/crm/settings/work-hours', {
    ...owner,
    schema: { body: { type: 'object', required: ['days'], properties: { days: { type: 'object' } } } },
  }, async (req) => {
    const days = {}
    for (const [d, h] of Object.entries(req.body.days)) {
      if (!/^[1-7]$/.test(d) || !TIME.test(h?.start || '') || !TIME.test(h?.end || '') || h.start >= h.end) throw badRequest('Проверьте рабочие часы: конец дня позже начала')
      days[d] = { start: h.start, end: h.end }
    }
    if (!Object.keys(days).length) throw badRequest('Нужен хотя бы один рабочий день')
    const before = workHours(await loadRules(pool, T(req)))
    await setRule(pool, T(req), 'work_hours', true, { hours: { days } }, req.user.employeeId)
    await audit(pool, T(req), req.user, {
      action: 'update', collection: 'crm_rules', documentId: 'work_hours', before, after: { days }, description: `CRM: изменены ${LABELS.work_hours}`,
    })
    app.ownPbx.poke(T(req))
    return { days }
  })

  app.get('/api/crm/line', crm, async (req) => {
    const { rules } = req.crm
    if (!lineUsed(rules)) return { enabled: false, me: null, people: null }
    const people = await lineState(pool, T(req), rules)
    const mine = people.find(p => p.id === req.user.employeeId)
    return { enabled: true, me: mine?.onLine ? mine : null, people: CRM_MANAGER_ROLES.has(req.user.role) ? people.filter(p => p.onLine) : null }
  })

  app.post('/api/crm/line', {
    ...write,
    schema: { body: { type: 'object', required: ['online'], properties: { online: { type: 'boolean' }, pause: { type: ['string', 'null'], enum: ['break', 'dnd', null] }, employeeId: { type: 'string', maxLength: 200 } } } },
  }, async (req) => {
    const { rules } = req.crm
    if (!lineUsed(rules)) throw badRequest('Распределение заявок выключено')
    const id = req.body.employeeId || req.user.employeeId
    if (id !== req.user.employeeId && !CRM_MANAGER_ROLES.has(req.user.role)) throw forbidden('Это может руководитель')
    const person = (await lineState(pool, T(req), rules)).find(p => p.id === id)
    if (!person) throw notFound('Сотрудник не найден')
    if (!person.onLine) throw badRequest('Сотрудник не участвует в распределении заявок')
    // «Не беспокоить» is about calls: only for whoever has a phone; a break is time off the line
    const pause = req.body.pause && person.hasPhone ? req.body.pause : null
    const online = pause ? pause === 'dnd' : req.body.online
    await tx(pool, db => setOnline(db, T(req), id, online, 'manual', new Date(), pause))
    return (await lineState(pool, T(req), rules)).find(p => p.id === id)
  })
}
