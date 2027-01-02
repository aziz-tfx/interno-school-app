// Tables for Excel with Russian regional settings: BOM and «;» between cells.

const cell = (v) => {
  let s = v === null || v === undefined ? '' : Array.isArray(v) ? v.join(', ') : String(v)
  // a client's name that looks like a formula must stay text (a phone like +998… is left as it is)
  if (/^[=@\t\r]/.test(s) || (/^[+-]/.test(s) && !/^[+-][\d\s().,+-]*$/.test(s))) s = `'${s}`
  return /[;"\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

export const toCsv = (rows) => '\ufeff' + rows.map(r => r.map(cell).join(';')).join('\r\n')

export const sendCsv = (reply, name, rows) => reply
  .header('Content-Type', 'text/csv; charset=utf-8')
  .header('Content-Disposition', `attachment; filename="${name}-${new Date().toISOString().slice(0, 10)}.csv"`)
  .send(toCsv(rows))

/** «2027-01-02 14:05» in Tashkent. */
export const csvTime = (d) => d ? new Date(new Date(d).getTime() + 5 * 3600_000).toISOString().slice(0, 16).replace('T', ' ') : ''
