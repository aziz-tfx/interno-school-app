// Per-school switches of the CRM (table crm_rules). Everything new is off
// until the owner turns it on.
//
//   auto_stages  «Бронь» and «Успешно» are set from the payments, nobody moves
//                a deal there by hand. params.since — when it was turned on:
//                earlier sales are left as they are.
//   access       who sees which deals (crm/access.js)
//   dedupe       one open deal per contact and funnel: a repeat request is
//                added to the open deal
//   next_task    the last task of an open deal is closed only together with
//                setting the next one
//   stage_fields a deal enters a stage only with the fields that stage needs
//                (shared/stageFields.js)
//   payment_plans  schedules of payments: only a missed date makes a debtor,
//                «Контроль постоплат» is moved by the system (crm/plans.js)

export const RULE_KEYS = ['auto_stages', 'access', 'dedupe', 'next_task', 'stage_fields', 'payment_plans']

/** { auto_stages: { enabled, params }, access: …, dedupe: … } */
export async function loadRules(db, tenantId) {
  const { rows } = await db.query('SELECT key, enabled, params, updated_at FROM crm_rules WHERE tenant_id = $1', [tenantId])
  const byKey = Object.fromEntries(rows.map(r => [r.key, { enabled: r.enabled, params: r.params, updatedAt: r.updated_at }]))
  return Object.fromEntries(RULE_KEYS.map(k => [k, byKey[k] || { enabled: false, params: {} }]))
}

export async function setRule(db, tenantId, key, enabled, params, userId) {
  await db.query(
    `INSERT INTO crm_rules (tenant_id, key, enabled, params, updated_by) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (tenant_id, key) DO UPDATE SET enabled = EXCLUDED.enabled, params = EXCLUDED.params,
       updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [tenantId, key, enabled, params, userId]
  )
}
