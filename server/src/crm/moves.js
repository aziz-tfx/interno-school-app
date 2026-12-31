// Moving a deal by the rules: the stage, its history and the reason in words.

import { addActivity } from './service.js'

export async function moveStage(db, tenantId, lead, stage, { authorId = null, body = null, meta = {} } = {}) {
  const { rows: [row] } = await db.query(
    `UPDATE crm_leads SET stage_id = $2, pipeline_id = $3, stage_changed_at = now(),
       closed_at = CASE WHEN $4 THEN NULL ELSE coalesce(closed_at, now()) END WHERE id = $1 RETURNING *`,
    [lead.id, stage.id, stage.pipeline_id, stage.kind === 'open'])
  await addActivity(db, tenantId, {
    leadId: lead.id, contactId: lead.contact_id, type: 'stage_change', authorId, meta: { from: lead.stage_id, to: stage.id, ...(!authorId && { system: true }) },
  })
  if (body) await systemNote(db, tenantId, lead, body, meta)
  return row
}

/** A rule says in the deal's history what it did and why. */
export const systemNote = (db, tenantId, lead, body, meta = {}) =>
  addActivity(db, tenantId, { leadId: lead.id, contactId: lead.contact_id, type: 'system', body, meta: { system: true, ...meta } })

/** A deal with its stage and funnel codes, locked; null when it is gone. */
export async function lockLead(db, tenantId, id) {
  const { rows: [l] } = await db.query(
    `SELECT l.*, s.code AS stage_code, s.kind, p.code AS funnel, c.name AS contact_name
       FROM crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines p ON p.id = l.pipeline_id
       LEFT JOIN crm_contacts c ON c.id = l.contact_id
      WHERE l.id = $1 AND l.tenant_id = $2 AND l.deleted_at IS NULL FOR UPDATE OF l`, [id, tenantId])
  return l || null
}
