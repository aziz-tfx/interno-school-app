// Payment attachments come in two shapes:
//   older payments: { id, name, type, size, data }  — data is a base64 data URL
//   newer payments: { id, name, type, size, url }   — url is a Firebase Storage download URL
//
// Lists of payments come from the server without the base64 (it was ~92 MB
// of the payments table): such a file has `hasData: true` instead of `data`,
// and a signed contract `hasSignature: true` instead of `signatureData`.
// The helpers below fetch the single payment, which is always whole, when a
// file or a signature is actually opened.

import { db } from '../firebase'
import { doc, getDoc } from '../backend/firestore'

export const fileSrc = (f) => f?.url || f?.data || undefined

// Props for an <a> to a file already at hand. `download` is ignored by
// browsers for cross-origin URLs, so Storage files open in a new tab instead.
export const fileLinkProps = (f) => {
  if (f?.url) return { href: f.url, target: '_blank', rel: 'noopener noreferrer' }
  if (f?.data) return { href: f.data, download: f.name }
  return {}
}

/** Is there anything to open — here or on the server? */
export const hasFile = (f) => !!(f?.url || f?.data || f?.hasData)

export const isContractSigned = (p) => p?.contractSigned === true || !!p?.signatureData || !!p?.hasSignature

// One request per payment, however many of its files are opened
const wholePayments = new Map()

/** The payment with everything the lists leave out. */
export function loadWholePayment(paymentId) {
  const key = String(paymentId)
  if (!wholePayments.has(key)) {
    const p = getDoc(doc(db, 'payments', key))
      .then(snap => (snap.exists() ? { ...snap.data(), id: snap.id } : null))
      .catch((err) => { wholePayments.delete(key); throw err })
    wholePayments.set(key, p)
  }
  return wholePayments.get(key)
}

/** → the file's URL / data URL, loading it from the payment when the list left it out. */
export async function resolveFileSrc(f, paymentId) {
  const src = fileSrc(f)
  if (src || !f?.hasData || paymentId == null) return src
  const whole = await loadWholePayment(paymentId)
  const files = whole?.files || []
  const full = files.find(x => x && x.id === f.id) || files.find(x => x && x.name === f.name)
  const loaded = fileSrc(full)
  if (!loaded) wholePayments.delete(String(paymentId)) // changed since? ask again next time
  return loaded
}

/** → the payment with its signature image, loading it when the list left it out. */
export async function withSignature(p) {
  if (!p || p.signatureData || !p.hasSignature) return p
  const whole = await loadWholePayment(p.id)
  if (!whole?.signatureData) { wholePayments.delete(String(p.id)); return p }
  return { ...p, signatureData: whole.signatureData }
}

/**
 * Open (Storage URL, new tab) or download (data URL) a payment file.
 * Must be called from a click: a Storage file opens before anything is
 * awaited, so the browser doesn't treat it as a popup.
 */
export async function openPaymentFile(f, paymentId) {
  if (f?.url) {
    window.open(f.url, '_blank', 'noopener')
    return
  }
  const src = await resolveFileSrc(f, paymentId)
  if (!src) throw new Error('file not found')
  const a = document.createElement('a')
  a.href = src
  a.download = f.name || 'file'
  document.body.appendChild(a)
  a.click()
  a.remove()
}
