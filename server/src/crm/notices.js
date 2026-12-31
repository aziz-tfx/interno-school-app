// What the rules tell people: rows of crm_notices, shown by the bell
// (routes/workday.js). `key` makes a notice single: the same occasion found
// again by the next check is not told twice.

export async function notify(db, tenantId, employeeId, { type, leadId = null, data = {}, key }) {
  if (!employeeId) return false
  const { rowCount } = await db.query(
    `INSERT INTO crm_notices (tenant_id, employee_id, type, lead_id, data, key) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (tenant_id, employee_id, key) DO NOTHING`, [tenantId, employeeId, type, leadId, data, key])
  return rowCount > 0
}
