// The calculation is one for the site and the server — see server/shared/README.md
export * from '../../server/shared/paymentPlan.js'
import { buildParts } from '../../server/shared/paymentPlan.js'

/** What the schedule editor holds: { mode, parts } — `parts` are kept only for «Свой». */
export const EMPTY_SCHEDULE = { mode: 'monthly', parts: [] }
export const scheduleParts = (value, basis) => (value.mode === 'custom' ? value.parts : buildParts(value.mode, basis))

/** The amount to ask the student for now: the nearest part, else the whole debt. */
export function nearestAmount(student, debt) {
  const next = Number(student?.nextPaymentAmount) || 0
  return student?.paymentState && next > 0 ? Math.min(next, debt) : debt
}
/** Is the price change going to change a schedule already agreed? */
export const hasSchedule = (student) => ['on_schedule', 'due_soon', 'overdue', 'paid'].includes(student?.paymentState)
/** With schedules on, an overdue student studies until a head closes the LMS; `debtor` alone used to close it. */
export const lmsOpen = (student) =>
  student?.lmsAccess === true && (student.status === 'active' || (student.status === 'debtor' && !!student.paymentState))
/** The contract is terminated: what is left of the price is no longer a debt. */
export const isTerminated = (student) => student?.paymentState === 'cancelled'
/** Who collects the rest, when the CRM knows (else — whoever took the latest payment). */
export const collectsFrom = (student, user) => (student?.paymentOwnerId ? student.paymentOwnerId === user?._docId : null)
