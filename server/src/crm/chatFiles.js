// Files of chat messages. They lie with the files of deals (crm_files,
// FILES_DIR) and belong to a message: unsent or erased, they go with it.

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { readToken, signToken } from '../lib/secretBox.js'
import { fileKind } from './channels/common.js'

const pathOf = (config, tenantId, id) => join(config.filesDir, tenantId, id)
export const cleanName = (name) => String(name || 'файл').replace(/[\\/\0\r\n]/g, '_').slice(0, 200)

/** On the disk first, then in the database: a row without its file would be worse. */
export async function saveFile(db, config, { tenantId, contactId, messageId = null, name, mime, buf, uploadedBy = null }) {
  const id = randomUUID()
  await mkdir(join(config.filesDir, tenantId), { recursive: true })
  await writeFile(pathOf(config, tenantId, id), buf)
  try {
    const { rows: [f] } = await db.query(
      `INSERT INTO crm_files (id, tenant_id, contact_id, message_id, name, mime, size, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [id, tenantId, contactId, messageId, cleanName(name), mime || null, buf.length, uploadedBy])
    return { ...f, kind: fileKind(mime) }
  } catch (err) {
    await unlink(pathOf(config, tenantId, id)).catch(() => {})
    throw err
  }
}

export const readStored = (config, tenantId, id) => readFile(pathOf(config, tenantId, id))

// Instagram takes a file by its address, so it gets one that works for an hour
export const publicFileUrl = (config, tenantId, id) =>
  `${config.publicUrl}/api/channels/files?t=${signToken(config.jwtSecret, 'chat-file', { t: tenantId, f: id }, 3600_000)}`
export const openFileUrl = (config, token) => readToken(config.jwtSecret, 'chat-file', token)
