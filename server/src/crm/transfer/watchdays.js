// The two weeks after the switch (docs/ТЗ_CRM.md, 16.6): how many requests a
// day came to amoCRM and how many to the CRM, and which ones only amo has.
// amo's side is the local copy the reports read (vercel/_lib/amoMirror.js), so
// this asks amoCRM for nothing. And the way back: what the CRM has that amo
// doesn't, as a file.

import { csvTime } from '../../lib/csv.js'

const day = (at) => `((${at}) AT TIME ZONE 'Asia/Tashkent')::date`

/** { ready, syncedAt, days: [{ date, amo, crm, missing }], missing: [deals only amo has] } */
export async function dailyComparison(db, tenantId, { days = 14 } = {}) {
  const [{ rows: [state] }, { rows }, { rows: unknown }] = await Promise.all([
    db.query(`SELECT ready, synced_at FROM amo_mirror_state WHERE tenant_id = $1 AND stream = 'leads'`, [tenantId]),
    db.query(
      `WITH d AS (SELECT generate_series((${day('now()')} - $2::int + 1)::timestamp, ${day('now()')}::timestamp, '1 day')::date AS date),
            a AS (SELECT m.id, ${day('to_timestamp(m.created_at)')} AS date FROM amo_mirror m
                   WHERE m.tenant_id = $1 AND m.kind = 'lead' AND m.created_at >= extract(epoch FROM now() - ($2::int + 1) * interval '1 day')),
            c AS (SELECT ${day('l.created_at')} AS date FROM crm_leads l JOIN crm_pipelines p ON p.id = l.pipeline_id
                   WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND l.created_at >= now() - ($2::int + 1) * interval '1 day'
                     AND coalesce(p.code, '') NOT IN ('postpay', 'return')) -- opened by the system, not by a client
       SELECT d.date, (SELECT count(*)::int FROM a WHERE a.date = d.date) AS amo, (SELECT count(*)::int FROM c WHERE c.date = d.date) AS crm
         FROM d ORDER BY d.date DESC`, [tenantId, days]),
    db.query(
      `SELECT m.id, m.data->>'name' AS name, to_timestamp(m.created_at) AS at, ${day('to_timestamp(m.created_at)')} AS date
         FROM amo_mirror m
        WHERE m.tenant_id = $1 AND m.kind = 'lead' AND m.created_at >= extract(epoch FROM now() - $2::int * interval '1 day')
          AND NOT EXISTS (SELECT 1 FROM crm_leads l WHERE l.tenant_id = $1 AND l.amo_id = m.id::bigint)
          AND NOT EXISTS (SELECT 1 FROM crm_leads l WHERE l.tenant_id = $1 AND l.custom->>'amoCopyId' = m.id)
        ORDER BY m.created_at DESC LIMIT 3000`, [tenantId, days]),
  ])
  // the site writes the phone into the deal's name: such a request may be here under its own number
  const phoneIn = (m) => { const d = String(m.name || '').replace(/\D/g, ''); return d.length >= 9 ? `998${d.slice(-9)}` : null }
  const { rows: here } = await db.query(
    `SELECT DISTINCT p FROM crm_contacts c, unnest(c.phones) p WHERE c.tenant_id = $1 AND c.deleted_at IS NULL AND c.phones && $2::text[] AND p = ANY($2::text[])`,
    [tenantId, unknown.map(phoneIn).filter(Boolean)])
  const known = new Set(here.map(r => r.p))
  const missing = unknown.filter(m => !known.has(phoneIn(m)))
  const by = new Map()
  for (const m of missing) by.set(m.date, (by.get(m.date) || 0) + 1)
  return {
    ready: !!state?.ready, syncedAt: state?.synced_at || null,
    days: rows.map(r => ({ ...r, missing: by.get(r.date) || 0 })),
    missing: missing.slice(0, 500).map(({ id, name, at }) => ({ amoId: Number(id), name: name || '', at })),
  }
}

/** Deals made here, or worked on here, since `from`: what to carry back into amoCRM by hand. */
export async function rollbackRows(db, tenantId, from, subdomain) {
  const { rows } = await db.query(
    `SELECT l.id, l.title, l.created_at, l.amount, l.source, l.loss_reason, coalesce(l.amo_id::text, l.custom->>'amoCopyId') AS amo_id, c.name AS contact, c.phones, c.instagram, c.telegram_username,
            p.name AS pipeline, s.name AS stage, e.data->>'name' AS responsible,
            (SELECT max(a.created_at) FROM crm_activities a WHERE a.lead_id = l.id AND a.amo_key IS NULL AND a.created_at >= $2) AS worked,
            (SELECT a.body FROM crm_activities a WHERE a.lead_id = l.id AND a.type = 'note' ORDER BY a.created_at DESC LIMIT 1) AS note,
            (SELECT t.text || ' · ' || to_char(t.due_at AT TIME ZONE 'Asia/Tashkent', 'YYYY-MM-DD HH24:MI') FROM crm_tasks t WHERE t.lead_id = l.id AND t.done_at IS NULL ORDER BY t.due_at LIMIT 1) AS task
       FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
       LEFT JOIN crm_contacts c ON c.id = l.contact_id LEFT JOIN employees e ON e.id = l.responsible_id
      WHERE l.tenant_id = $1 AND l.deleted_at IS NULL
        AND ((l.amo_id IS NULL AND l.created_at >= $2) OR EXISTS (SELECT 1 FROM crm_activities a WHERE a.lead_id = l.id AND a.amo_key IS NULL AND a.created_at >= $2))
      ORDER BY l.amo_id IS NOT NULL, l.created_at LIMIT 20000`, [tenantId, from])
  return [
    ['Что это', 'Сделка в amoCRM', 'Сделка', 'Клиент', 'Телефон', 'Instagram', 'Telegram', 'Воронка', 'Этап', 'Ответственный', 'Сумма', 'Источник', 'Причина отказа', 'Создана', 'Последняя работа в CRM', 'Ближайшая задача', 'Последняя заметка'],
    ...rows.map(r => [
      r.amo_id ? 'изменена в CRM' : 'новая', r.amo_id && subdomain ? `https://${subdomain}.amocrm.ru/leads/detail/${r.amo_id}` : '',
      r.title, r.contact, (r.phones || []).map(p => `+${p}`), r.instagram, r.telegram_username, r.pipeline, r.stage, r.responsible, Number(r.amount) || 0, r.source, r.loss_reason,
      csvTime(r.created_at), csvTime(r.worked), r.task, r.note,
    ]),
  ]
}
