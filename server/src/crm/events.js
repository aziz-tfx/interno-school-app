// Put an event into the queue (outbox_events); crm/outbox.js handles it.
export async function enqueue(db, tenantId, topic, entityId) {
  await db.query('INSERT INTO outbox_events (tenant_id, topic, entity_id) VALUES ($1, $2, $3)', [tenantId, topic, String(entityId)])
}
