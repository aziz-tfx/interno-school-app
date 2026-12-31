// Server-side entries of the school's action log (audit_log), in the shape
// the site writes and shows them — see src/utils/auditLog.js, pages/AuditLog.

import { randomUUID } from 'node:crypto'

/**
 * @param db  pool or transaction client
 * @param user  req.user, or null for the system
 * @param {{action: 'create'|'update'|'delete', collection: string, documentId?: string,
 *          before?: object, after?: object, description: string}} entry
 */
export async function audit(db, tenantId, user, { action, collection, documentId = '', before = null, after = null, description }) {
  await db.query('INSERT INTO audit_log (id, tenant_id, data) VALUES ($1, $2, $3)', [randomUUID(), tenantId, {
    action, collection, documentId: String(documentId), tenantId,
    userId: user?.id || user?.employeeId || '', userName: user?.name || 'Система', userRole: user?.role || '',
    before, after, description, timestamp: new Date().toISOString(),
  }])
}
