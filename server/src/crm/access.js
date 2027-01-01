// Who sees and does what in the CRM (docs/ТЗ_CRM.md, section 12).
//
// The rules live here, once, as SQL conditions: every query that returns
// deals or contacts adds scope.lead() / scope.contact(), so a deal someone
// may not see is absent everywhere — board, search, files, export — and
// opening it by link answers "not found".
//
// While the school's `access` switch is off everyone in CRM_ROLES works with
// every deal, as before.

import { forbidden } from '../lib/errors.js'
import { branchKey } from '../../shared/branchMatch.js'
import { EXTRA_BRANCH_ACCESS, EXTRA_BRANCH_ROLES } from '../../shared/branchAccess.js'
import { loadRules } from './rules.js'

export const CRM_ROLES = new Set(['owner', 'admin', 'branch_director', 'branch_admin', 'rop', 'sales', 'smm'])
export const CRM_MANAGER_ROLES = new Set(['owner', 'admin', 'branch_director', 'rop'])
// Come in only when `access` is on, and only to look at «Контроль постоплат»
export const FINANCE_ROLES = new Set(['financier', 'accountant'])
/** Roles that may listen to live CRM events (ids only, no data). */
export const CRM_LIVE_ROLES = new Set([...CRM_ROLES, ...FINANCE_ROLES])

const ADMINS = new Set(['owner', 'admin'])

const FULL = {
  all: true, kind: 'all',
  readOnly: false, hideMoney: false, hidePhones: false,
  canAssign: true, canConfigure: true, canEditReasons: true, canExport: true, canDelete: true, canSync: true,
  canChat: true, canCalls: true, canEditTemplates: true,
  records: 'all', // all | own | none
}

/** What a role may do; `restricted` — the school's `access` switch. */
function permissions(role, restricted) {
  const manager = CRM_MANAGER_ROLES.has(role)
  if (!restricted) {
    return { ...FULL, canConfigure: manager, canEditReasons: manager, canExport: manager, canDelete: manager, canSync: manager, canEditTemplates: manager || role === 'smm' }
  }
  if (ADMINS.has(role)) return { ...FULL }
  const base = {
    ...FULL, all: false, canConfigure: false, canEditReasons: false, canExport: false, canDelete: false, canSync: false, canEditTemplates: false,
  }
  switch (role) {
    case 'rop': return { ...base, kind: 'branch', canEditReasons: true, canExport: true, canDelete: true, canSync: true, canEditTemplates: true }
    case 'branch_director': return { ...base, kind: 'branch', canExport: true, canDelete: true, canSync: true }
    case 'branch_admin': return { ...base, kind: 'branch', hideMoney: true, records: 'none' }
    case 'sales': return { ...base, kind: 'own', canAssign: false, records: 'own' }
    case 'smm': return { ...base, all: true, kind: 'all', readOnly: true, hideMoney: true, hidePhones: true, canAssign: false, canCalls: false, canEditTemplates: true, records: 'none' } // changes no deals, but answers in chats
    default: return { ...base, kind: 'postpay', readOnly: true, canChat: false, canCalls: false, canAssign: false, canExport: true, records: 'none' } // financier, accountant
  }
}

/** Every spelling (slug, document id) of the branches this user works with. */
async function userBranches(db, user, { extra = true } = {}) {
  if (user.branch === 'all') return { any: true, refs: [], staff: [] }
  if (!user.branch) return { any: false, refs: [], staff: [] }
  const { rows } = await db.query(
    `SELECT id, data->>'name' AS name, data->>'slug' AS slug FROM branches WHERE tenant_id = $1`, [user.tenantId])
  const own = branchKey(user.branch, rows)
  const keys = new Set([own, ...(extra && EXTRA_BRANCH_ROLES.includes(user.role) ? EXTRA_BRANCH_ACCESS[own] || [] : [])])
  const refs = [...new Set([user.branch, ...keys, ...rows.filter(b => keys.has(branchKey(b.id, rows))).map(b => b.id)])]
  const { rows: staff } = await db.query(
    `SELECT id FROM employees WHERE tenant_id = $1 AND data->>'branch' = ANY($2::text[])`, [user.tenantId, refs])
  return { any: false, refs, staff: staff.map(e => e.id) }
}

/**
 * The CRM context of a request: { rules, scope }. Throws 403 for roles that
 * have no business in the CRM.
 */
export async function crmContext(db, user) {
  const rules = await loadRules(db, user.tenantId)
  const restricted = rules.access.enabled
  if (!CRM_ROLES.has(user.role) && !(restricted && FINANCE_ROLES.has(user.role))) throw forbidden('Нет доступа к CRM')
  const perms = permissions(user.role, restricted)
  const branches = perms.all || perms.kind === 'postpay' ? null : await userBranches(db, user)
  const scope = createScope(perms, user.employeeId, branches)
  return { rules, scope: { ...scope, soundByCrm: rules.calls.enabled } }
}

/**
 * Whose figures a person sees in the reports: always by role, whether or not
 * the school's `access` switch is on. A manager — only their own, without the
 * free deals; a head — their own branch, as «Финансы» counts it.
 */
export async function reportScope(db, user) {
  const perms = permissions(user.role, true)
  const branches = perms.all || perms.kind === 'postpay' ? null : await userBranches(db, user, { extra: false })
  const scope = createScope(perms, user.employeeId, branches)
  if (perms.kind !== 'own') return scope
  const mine = (params, col) => { params.push(user.employeeId); return `${col} = $${params.length}` }
  return {
    ...scope,
    lead: (params, l = 'l') => mine(params, `${l}.responsible_id`),
    payer: (params, { s = 's', owner = `${s}.data->>'paymentOwnerId'` } = {}) => mine(params, owner),
    call: (params, k = 'k', l = 'l') => {
      const own = mine(params, `${k}.employee_id`)
      return `(${own} OR (${k}.direction = 'in' AND ${k}.status = 'unanswered' AND ${l}.responsible_id = $${params.length}))`
    },
    chat: (params, l = 'l') => mine(params, `${l}.responsible_id`),
  }
}

/** No limits — for the system itself (channels, import, queue). */
export const SYSTEM_SCOPE = createScope({ ...FULL }, null, null)

function createScope(perms, me, branches) {
  const bind = (params, v) => { params.push(v); return `$${params.length}` }
  const NO_BRANCH = (l) => `coalesce(${l}.branch_id, '') = ''`

  /** Condition on a crm_leads alias; values go to `params`. */
  function lead(params, l = 'l') {
    if (perms.all) return 'true'
    if (perms.kind === 'postpay') {
      return `EXISTS (SELECT 1 FROM crm_pipelines xp WHERE xp.id = ${l}.pipeline_id AND xp.code = 'postpay')`
    }
    const mine = `${l}.responsible_id = ${bind(params, me)}`
    if (perms.kind === 'own') { // sales: own, and nobody's deals of the branch
      if (branches.any) return `(${mine} OR ${l}.responsible_id IS NULL)`
      return `(${mine} OR (${l}.responsible_id IS NULL AND (${NO_BRANCH(l)} OR ${l}.branch_id = ANY(${bind(params, branches.refs)}::text[]))))`
    }
    if (branches.any) return 'true'
    // A deal without a branch (amo has none) belongs to its manager's branch;
    // with neither branch nor manager everybody sees it, or it would be lost.
    return `(${mine} OR ${l}.branch_id = ANY(${bind(params, branches.refs)}::text[])
      OR (${NO_BRANCH(l)} AND (${l}.responsible_id IS NULL OR ${l}.responsible_id = ANY(${bind(params, branches.staff)}::text[]))))`
  }

  /** Condition on a crm_contacts alias: seen through a deal, or has none yet. */
  function contact(params, c = 'c') {
    if (perms.all) return 'true'
    const viaLead = `EXISTS (SELECT 1 FROM crm_leads xl WHERE xl.contact_id = ${c}.id AND xl.deleted_at IS NULL AND ${lead(params, 'xl')})`
    if (perms.kind === 'postpay') return viaLead
    const own = [`${c}.responsible_id IS NULL`, `${c}.responsible_id = ${bind(params, me)}`, `${c}.created_by = $${params.length}`]
    if (perms.kind === 'branch') own.push(branches.any ? 'true' : `${c}.responsible_id = ANY(${bind(params, branches.staff)}::text[])`)
    return `(${viaLead} OR (NOT EXISTS (SELECT 1 FROM crm_leads xn WHERE xn.contact_id = ${c}.id AND xn.deleted_at IS NULL) AND (${own.join(' OR ')})))`
  }

  /** Condition on a crm_tasks alias: mine, given by me, or on a deal I see. */
  function task(params, t = 't') {
    if (perms.all && !perms.readOnly) return 'true'
    const p = bind(params, me)
    const mine = `${t}.assignee_id = ${p} OR ${t}.created_by = ${p}`
    if (perms.readOnly) return `(${mine})`
    return `(${mine} OR EXISTS (SELECT 1 FROM crm_leads xl WHERE xl.id = ${t}.lead_id AND xl.deleted_at IS NULL AND ${lead(params, 'xl')}))`
  }

  /**
   * Condition on a student (alias of `students`) as somebody who pays: through
   * the deal, the person who collects (`owner` — an SQL expression), or the branch.
   */
  function payer(params, { s = 's', owner = `${s}.data->>'paymentOwnerId'` } = {}) {
    if (perms.all || perms.kind === 'postpay') return 'true'
    const any = [`${owner} = ${bind(params, me)}`,
      `EXISTS (SELECT 1 FROM crm_leads xs WHERE xs.student_id = ${s}.id AND xs.tenant_id = ${s}.tenant_id AND xs.deleted_at IS NULL AND ${lead(params, 'xs')})`]
    if (perms.kind === 'branch') any.push(branches.any ? 'true' : `${s}.data->>'branch' = ANY(${bind(params, branches.refs)}::text[])`)
    return `(${any.join(' OR ')})`
  }

  /**
   * Condition on a chat: `l` — its deal (LEFT JOIN, deleted ones left out),
   * `c` — its contact. Seen with the same rights as the deal.
   */
  const chat = (params, l = 'l', c = 'c') => {
    if (!perms.canChat) return 'false'
    return perms.all ? 'true' : `((${l}.id IS NOT NULL AND ${lead(params, l)}) OR (${l}.id IS NULL AND ${contact(params, c)}))`
  }

  /**
   * Condition on a call: `k` — the call, `l` — its deal (deleted ones left out),
   * `c` — its contact, both LEFT JOINed. Own calls, calls of deals one sees,
   * and missed calls of numbers nobody knows: anybody may call back.
   */
  const call = (params, k = 'k', l = 'l', c = 'c') => {
    if (!perms.canCalls) return 'false'
    if (perms.all) return 'true'
    const nobody = [`${k}.employee_id IS NULL`, `${k}.status <> 'answered'`] // not deals and clients that were deleted
    if (perms.kind === 'branch') nobody.push(branches.any ? 'true' : `${k}.employee_id = ANY(${bind(params, branches.staff)}::text[])`)
    return `(${k}.employee_id = ${bind(params, me)} OR (${l}.id IS NOT NULL AND ${lead(params, l)})
      OR (${l}.id IS NULL AND ${c}.id IS NOT NULL AND ${contact(params, c)}) OR (${k}.contact_id IS NULL AND ${k}.lead_id IS NULL AND (${nobody.join(' OR ')})))`
  }

  /** …whose recording one may listen to: managers — their own calls and the calls of their own deals. */
  const record = (params, k = 'k', l = 'l', c = 'c') => {
    if (perms.records === 'none' || !perms.canCalls) return 'false'
    if (perms.all) return 'true'
    if (perms.records === 'all') return call(params, k, l, c)
    const mine = bind(params, me)
    return `(${k}.employee_id = ${mine} OR (${l}.id IS NOT NULL AND ${l}.responsible_id = ${mine}))`
  }

  /** Is it a branch this person works with (any spelling)? For lessons. */
  const seesBranch = (id) => perms.all || !branches || branches.any || !id || branches.refs.includes(id)

  return { ...perms, me, lead, contact, task, payer, chat, call, record, seesBranch }
}

/** Throws unless this person may make this change to the deal. */
export function assertLeadPatch(scope, lead, patch) {
  if (scope.readOnly) throw forbidden('Сделки доступны только для просмотра')
  if (scope.hideMoney && patch.amount !== undefined) throw forbidden('Сумму меняет менеджер или руководитель')
  if (!scope.canAssign && patch.responsibleId !== undefined) {
    const next = patch.responsibleId || null
    const current = lead?.responsible_id || null
    // a manager may take a free deal, not hand deals out
    if (next !== current && !(current === null && next === scope.me)) {
      throw forbidden('Назначить другого ответственного может руководитель')
    }
  }
}

// ─── What a role must not see inside a deal it may open ──────────────────

const PHONE_RE = /\+?\d[\d\s()-]{7,}\d/g
export const maskPhones = (s) => (typeof s === 'string' ? s.replace(PHONE_RE, '•••') : s)
const MONEY_RE = /\d[\d\s\u00a0]*(?= сум)/g // the system's own lines name sums
const maskMoney = (s) => (typeof s === 'string' ? s.replace(MONEY_RE, '•••') : s)

export function redactLead(scope, lead) {
  if (!lead || (!scope.hideMoney && !scope.hidePhones)) return lead
  const out = { ...lead }
  if (scope.hideMoney) {
    out.amount = null
    const st = out.saleState
    if (st) {
      out.saleState = st.kind === 'postpay'
        ? { kind: st.kind, state: st.state, overdueDays: st.overdueDays, broken: st.broken, risk: st.risk, frozenUntil: st.frozenUntil, next: st.next && { date: st.next.date }, promise: st.promise && { date: st.promise.date } }
        : { signed: st.signed, monthPaid: !st.remaining }
    }
    if (out.nextTaskText) out.nextTaskText = maskMoney(out.nextTaskText)
  }
  if (scope.hidePhones) {
    out.title = maskPhones(out.title)
    if (out.nextTaskText) out.nextTaskText = maskPhones(out.nextTaskText)
    out.custom = {}
    if (out.contact) out.contact = redactContact(scope, out.contact)
  }
  return out
}

export function redactContact(scope, contact) {
  if (!contact || !scope.hidePhones) return contact
  return { ...contact, name: maskPhones(contact.name), phones: [], ...('email' in contact && { email: null }), ...('custom' in contact && { custom: {} }) }
}

export const redactTask = (scope, t) => (scope.hideMoney && t ? { ...t, text: maskMoney(t.text) } : t)

export function redactActivity(scope, a) {
  if (a.messageId && !scope.canChat) a = { ...a, body: null, attachments: [] } // that there was a message, not what it said
  if (scope.hideMoney) a = { ...a, body: maskMoney(a.body) }
  // With «Звонки» on, or without the right to listen, only whether there is a recording, not where it lies
  if (a.type === 'call' && (scope.soundByCrm || scope.records === 'none')) {
    const { link, uuid, ...meta } = a.meta || {}
    a = { ...a, meta: { ...meta, hasRecord: scope.records !== 'none' && !!(link || uuid) } }
  }
  if (!scope.hidePhones) return a
  const { phone, link, uuid, ...meta } = a.meta || {}
  return { ...a, body: maskPhones(a.body), meta, ...('leadTitle' in a && { leadTitle: maskPhones(a.leadTitle) }) }
}
