// Payment attachments come in two shapes:
//   older payments: { id, name, type, size, data }  — data is a base64 data URL
//   newer payments: { id, name, type, size, url }   — url is a Firebase Storage download URL
// Use these helpers wherever a payment file is shown or downloaded.

export const fileSrc = (f) => f?.url || f?.data || undefined

// Props for an <a> that opens/downloads the file. `download` is ignored by
// browsers for cross-origin URLs, so Storage files open in a new tab instead.
export const fileLinkProps = (f) => {
  if (f?.url) return { href: f.url, target: '_blank', rel: 'noopener noreferrer' }
  if (f?.data) return { href: f.data, download: f.name }
  return {}
}
