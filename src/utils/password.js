/** A new six-digit password for a student's account. Shown once, never stored in clear. */
export function newPassword() {
  const range = 900_000
  const limit = Math.floor(2 ** 32 / range) * range // above it the remainder would favour small numbers
  const n = new Uint32Array(1)
  do crypto.getRandomValues(n); while (n[0] >= limit)
  return String(100_000 + (n[0] % range))
}
