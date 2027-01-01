// Whose sale a payment is, and which branch it counts for. One copy of the
// rule for «Финансы», «Отчёты» and the reports of the CRM: their totals must
// be equal to the last сум.
//
// Each payment gets exactly one owner, so sums by manager never count money
// twice. A managerId / createdBy that points at a non-sales account (the
// owner made the sale on behalf of a manager) is skipped. In order:
// managerId → createdBy → createdByName → who created the student.
//
// A payment split between managers (two or more in `splits`) belongs to all
// of them, each with their share.

import { sameBranch } from './branchMatch.js'

export const isSalesCapable = (e) =>
  !!e && (e.role === 'sales' || e.role === 'rop' || e.role === 'branch_director')

export const isSplit = (p) => Array.isArray(p?.splits) && p.splits.length >= 2

/** The first employee with each value of `key`. */
function firstBy(employees, key) {
  const map = new Map()
  for (const e of employees) if (e[key] && !map.has(e[key])) map.set(e[key], e)
  return map
}

/**
 * @param employees  [{ id, managerId, name, role, branch }]
 * @param branches   the branches collection
 * @param studentOf  (studentId) => { createdBy, createdByName } | undefined
 */
export function paymentOwners({ employees, branches, studentOf }) {
  const sellers = (employees || []).filter(isSalesCapable)
  const byManagerId = firstBy(sellers, 'managerId')
  const byId = firstBy(sellers, 'id')
  const byName = firstBy(sellers, 'name')
  const anyByManagerId = firstBy(employees || [], 'managerId') // a share may be anybody's

  const ownerOf = (p) => {
    const own = byManagerId.get(p.managerId) || byId.get(p.createdBy) || byName.get(p.createdByName)
    if (own || !p.studentId) return own || null
    const s = studentOf(p.studentId)
    return (s && (byId.get(s.createdBy) || byName.get(s.createdByName))) || null
  }

  /** [{ employee | null, amount }] — who gets how much of the payment. */
  const sharesOf = (p) => (isSplit(p)
    ? p.splits.map(s => ({ employee: anyByManagerId.get(s.managerId) || null, amount: Number(s.amount) || 0 }))
    : [{ employee: ownerOf(p), amount: Number(p.amount) || 0 }])

  const matchesManager = (p, emp) => (isSplit(p)
    ? p.splits.some(s => s.managerId && s.managerId === emp.managerId)
    : ownerOf(p)?.id === emp.id)

  /** The share of `emp`, or the whole payment when it is theirs. */
  const amountForManager = (p, emp) => {
    if (isSplit(p)) return Number(p.splits.find(s => s.managerId && s.managerId === emp.managerId)?.amount) || 0
    return matchesManager(p, emp) ? Number(p.amount) || 0 : 0
  }

  // A sale counts for the branch of the manager who closed it: a Tashkent
  // manager selling to a Samarkand client still earns for Tashkent.
  const matchesBranch = (p, branchId) => {
    if (isSplit(p)) return sharesOf(p).some(s => sameBranch(s.employee?.branch, branchId, branches))
    const owner = ownerOf(p)
    if (owner?.branch && owner.branch !== 'all') return sameBranch(owner.branch, branchId, branches)
    return sameBranch(p.branch, branchId, branches)
  }
  const amountForBranch = (p, branchId) => (isSplit(p)
    ? sharesOf(p).reduce((sum, s) => (sameBranch(s.employee?.branch, branchId, branches) ? sum + s.amount : sum), 0)
    : Number(p.amount) || 0)

  return { ownerOf, sharesOf, matchesManager, amountForManager, matchesBranch, amountForBranch }
}
