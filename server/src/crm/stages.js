// The three funnels of the school and putting existing stages (from amo or
// made by hand) in line with them. Logic refers to `code`; names, colours and
// order are free to change.

import { badRequest } from '../lib/errors.js'

const s = (code, name, color, kind = 'open') => ({ code, name, color, kind, isInbox: code === 'inbox' })

export const FUNNELS = {
  sales: {
    name: 'Первичная продажа',
    stages: [
      s('inbox', 'Неразобранное', '#94a3b8'),
      s('new', 'Новая заявка', '#3b82f6'),
      s('in_work', 'Взято в работу', '#06b6d4'),
      s('qualified', 'Квалифицирован', '#6366f1'),
      s('lesson_booked', 'Записан на урок', '#8b5cf6'),
      s('lesson_visited', 'Посетил урок', '#d946ef'),
      s('terms', 'Условия согласованы', '#f59e0b'),
      s('booking', 'Бронь', '#f97316'),
      s('won', 'Успешно реализовано', '#10b981', 'won'),
      s('lost', 'Закрыто и не реализовано', '#ef4444', 'lost'),
    ],
  },
  postpay: {
    name: 'Контроль постоплат',
    stages: [
      s('on_schedule', 'По графику', '#94a3b8'),
      s('due_soon', 'Скоро оплата', '#3b82f6'),
      s('overdue', 'Просрочка 1–7 дней', '#f59e0b'),
      s('promised', 'Обещал оплатить', '#8b5cf6'),
      s('overdue_long', 'Просрочка 8+ дней', '#ef4444'),
      s('frozen', 'Заморожен', '#06b6d4'),
      s('won', 'Полностью оплатил', '#10b981', 'won'),
      s('lost', 'Расторжение / долг списан', '#64748b', 'lost'),
    ],
  },
  return: {
    name: 'Возврат лидов',
    stages: [
      s('to_return', 'К возврату', '#94a3b8'),
      s('in_work', 'В работе', '#3b82f6'),
      s('contacted', 'На связи', '#06b6d4'),
      s('postponed', 'Отложен', '#f59e0b'),
      s('won', 'Вернули в продажу', '#10b981', 'won'),
      s('lost', 'Окончательный отказ', '#ef4444', 'lost'),
    ],
  },
}
export const FUNNEL_CODES = Object.keys(FUNNELS)

// Guesses shown on the mapping screen; a person checks them before applying.
/** amo's funnel of payments, told by its name while it isn't mapped yet. */
export const POSTPAY_NAME = /постоплат|доплат|рассроч|долг|дебитор/i
const PIPELINE_HINTS = { postpay: POSTPAY_NAME, return: /возврат|реанимац|повторн/i }
const STAGE_HINTS = {
  sales: [
    ['inbox', /неразобран/i], ['booking', /брон|предоплат|частичн/i], ['lesson_visited', /посет|приш[её]л|был на|провед[её]н/i],
    ['lesson_booked', /запис|пробн|открыт.*урок/i], ['qualified', /квалиф/i], ['terms', /услов|договор|сч[её]т|соглас|оплат/i],
    ['new', /нов|первичн.*заявк/i], ['in_work', /взят|работ|связ|контакт|недозвон|думает/i],
  ],
  postpay: [
    ['frozen', /замор/i], ['promised', /обещ/i], ['overdue_long', /8\+|долг|проблем/i], ['overdue', /просроч/i],
    ['due_soon', /скоро|ожид|напомн/i], ['on_schedule', /график|актив/i],
  ],
  return: [
    ['postponed', /отлож|позже/i], ['contacted', /связ|ответ/i], ['in_work', /работ|взят/i], ['to_return', /возврат|нов|неразобран/i],
  ],
}

function suggestStages(funnel, stages) {
  return Object.fromEntries(stages.map(st => {
    if (st.code) return [st.id, st.code]
    if (st.kind !== 'open') return [st.id, st.kind]
    if (st.isInbox && funnel === 'sales') return [st.id, 'inbox']
    return [st.id, STAGE_HINTS[funnel].find(([, re]) => re.test(st.name))?.[0] || 'keep']
  }))
}

/** What there is now, how many deals stand where, and a suggested mapping. */
export async function mappingState(db, tenantId) {
  const { rows: pipes } = await db.query(
    'SELECT id, name, code, is_default, amo_id FROM crm_pipelines WHERE tenant_id = $1 AND NOT archived ORDER BY sort, created_at', [tenantId])
  const { rows: stages } = await db.query(
    `SELECT s.id, s.pipeline_id, s.name, s.color, s.kind, s.code, s.is_inbox,
            (SELECT count(*) FROM crm_leads l WHERE l.stage_id = s.id AND l.deleted_at IS NULL)::int AS leads
       FROM crm_stages s WHERE s.tenant_id = $1 AND s.merged_into IS NULL ORDER BY s.sort, s.created_at`, [tenantId])
  const pipelines = pipes.map(p => ({
    id: p.id, name: p.name, code: p.code, isDefault: p.is_default, fromAmo: p.amo_id !== null,
    stages: stages.filter(x => x.pipeline_id === p.id)
      .map(x => ({ id: x.id, name: x.name, color: x.color, kind: x.kind, code: x.code, isInbox: x.is_inbox, leads: x.leads })),
  }))
  // The page asks for any pipeline ↔ funnel pair, so all of them are here
  const suggestions = Object.fromEntries(FUNNEL_CODES.map(f => [f, Object.fromEntries(pipelines.map(p => [p.id, suggestStages(f, p.stages)]))]))
  const taken = new Set()
  const pick = (find) => { const p = pipelines.find(x => !taken.has(x.id) && find(x)); if (p) taken.add(p.id); return p?.id || null }
  const chosen = {}
  for (const f of FUNNEL_CODES) chosen[f] = pick(p => p.code === f)
  for (const f of ['postpay', 'return']) chosen[f] ||= pick(p => !p.code && !p.isDefault && PIPELINE_HINTS[f].test(p.name))
  chosen.sales ||= pick(p => !p.code && p.isDefault) || pick(p => !p.code)
  return {
    applied: pipelines.some(p => p.code === 'sales'),
    funnels: FUNNEL_CODES.map(code => ({ code, ...FUNNELS[code] })),
    pipelines, chosen, suggestions,
  }
}

/**
 * Apply the mapping: { sales: { pipelineId | null, stages: { <stageId>: code | 'keep' } }, … }.
 * pipelineId null — make a new funnel. Several old stages may go into one:
 * their deals move, the emptied stages stay hidden (merged_into). Everything
 * runs in the caller's transaction.
 */
export async function applyMapping(db, tenantId, plan) {
  await db.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`crm-mapping:${tenantId}`])
  const summary = { created: 0, renamed: 0, merged: 0, movedLeads: 0 }
  const used = new Set()
  for (const funnel of FUNNEL_CODES) {
    const { pipelineId = null, stages: choice = {} } = plan?.[funnel] || {}
    if (pipelineId && used.has(pipelineId)) throw badRequest('Одна воронка выбрана дважды')
    if (pipelineId) used.add(pipelineId)
    await applyFunnel(db, tenantId, funnel, pipelineId, choice, summary)
  }
  // New requests land in the first funnel
  await db.query('UPDATE crm_pipelines SET is_default = false WHERE tenant_id = $1 AND is_default AND code IS DISTINCT FROM $2', [tenantId, 'sales'])
  await db.query(`UPDATE crm_pipelines SET is_default = true WHERE tenant_id = $1 AND code = 'sales'`, [tenantId])
  return summary
}

async function applyFunnel(db, tenantId, funnel, pipelineId, choice, summary) {
  const template = FUNNELS[funnel]
  const { rows: [coded] } = await db.query('SELECT id FROM crm_pipelines WHERE tenant_id = $1 AND code = $2', [tenantId, funnel])
  if (!pipelineId && coded) throw badRequest(`Воронка «${template.name}» уже есть — выберите её`)
  if (pipelineId && coded && coded.id !== pipelineId) throw badRequest(`«${template.name}» уже привязана к другой воронке`)

  let id = pipelineId
  if (id) {
    const { rowCount } = await db.query(
      `UPDATE crm_pipelines SET name = CASE WHEN code IS NULL THEN $4 ELSE name END, code = $3, updated_at = now() WHERE id = $1 AND tenant_id = $2 AND NOT archived AND (code IS NULL OR code = $3)`,
      [id, tenantId, funnel, template.name])
    if (!rowCount) throw badRequest('Воронка не найдена')
  } else {
    const { rows: [p] } = await db.query(
      `INSERT INTO crm_pipelines (tenant_id, name, code, sort)
       SELECT $1, $2, $3, coalesce(max(sort) + 1, 0) FROM crm_pipelines WHERE tenant_id = $1 RETURNING id`, [tenantId, template.name, funnel])
    id = p.id
  }

  const { rows: current } = await db.query(
    'SELECT * FROM crm_stages WHERE pipeline_id = $1 AND merged_into IS NULL ORDER BY sort, created_at FOR UPDATE', [id])
  const byCode = Object.fromEntries(template.stages.map(t => [t.code, t]))
  for (const st of current) {
    const to = choice[st.id] || 'keep'
    if (to === 'keep') {
      if (st.kind !== 'open') throw badRequest(`Укажите, чему соответствует этап «${st.name}»`)
      continue
    }
    if (!byCode[to]) throw badRequest(`Неизвестный этап: ${to}`)
    // Changing open ↔ closed would rewrite history: closing dates, conversion
    if (byCode[to].kind !== st.kind) throw badRequest(`Этап «${st.name}» нельзя сделать этапом «${byCode[to].name}»`)
  }
  await db.query('UPDATE crm_stages SET code = NULL, is_inbox = false WHERE pipeline_id = $1', [id])

  // Stages kept as they are stand right after the working ones
  const kept = current.filter(st => (choice[st.id] || 'keep') === 'keep')
  const gate = template.stages.findIndex(t => t.code === 'booking' || t.kind !== 'open')
  for (const [i, t] of template.stages.entries()) {
    const sort = i * 10 + (i >= gate ? kept.length * 10 : 0)
    const sources = current.filter(st => choice[st.id] === t.code)
    const main = sources.find(st => st.code === t.code) || sources[0]
    if (!main) {
      await db.query(
        `INSERT INTO crm_stages (tenant_id, pipeline_id, name, color, sort, kind, is_inbox, code) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [tenantId, id, t.name, t.color, sort, t.kind, t.isInbox, t.code])
      summary.created++
      continue
    }
    // A stage already renamed by the school after an earlier mapping keeps its name
    const rename = main.code !== t.code && main.name !== t.name
    if (rename) summary.renamed++
    await db.query(
      `UPDATE crm_stages SET code = $2, is_inbox = $3, sort = $4, name = CASE WHEN $5 THEN $6 ELSE name END,
         color = CASE WHEN $5 OR color IS NULL THEN $7 ELSE color END, updated_at = now() WHERE id = $1`,
      [main.id, t.code, t.isInbox, sort, rename, t.name, t.color])
    for (const st of sources) {
      if (st.id === main.id) continue
      await db.query(
        `INSERT INTO crm_stage_moves (tenant_id, lead_id, from_stage_id, to_stage_id)
         SELECT tenant_id, id, stage_id, $2 FROM crm_leads WHERE stage_id = $1`, [st.id, main.id])
      const { rowCount } = await db.query('UPDATE crm_leads SET stage_id = $2 WHERE stage_id = $1', [st.id, main.id])
      await db.query('UPDATE crm_stages SET merged_into = $2, updated_at = now() WHERE id = $1 OR merged_into = $1', [st.id, main.id])
      summary.merged++
      summary.movedLeads += rowCount
    }
  }
  for (const [i, st] of kept.entries()) {
    await db.query('UPDATE crm_stages SET sort = $2 WHERE id = $1', [st.id, (gate + i) * 10])
  }
}
