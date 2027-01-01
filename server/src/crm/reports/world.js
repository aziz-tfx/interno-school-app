// What the reports are counted from (docs/ТЗ_CRM.md, section 13): requests,
// payments, calls and returns of a period, as far as this person may see them
// and the filters let through. Definitions come only from 13.1:
//
//   new requests  deals of funnel 1 created in the period, without spam and
//                 repeats; a client brought back from «Возврат лидов» is not one
//   sales         shared/countedSales.js — the same payments as in «Финансы»
//   revenue       every income payment of the period, bookings and доплаты too
//
// Whose a payment is and which branch it counts for is the rule of «Финансы»
// (shared/paymentOwner.js). Money and deals are tied through the student.

import { normalizePhone } from '../../lib/phone.js'
import { badRequest } from '../../lib/errors.js'
import { computeCountedSaleIds } from '../../../shared/countedSales.js'
import { paymentOwners, isSplit } from '../../../shared/paymentOwner.js'
import { sameBranch } from '../../../shared/branchMatch.js'
import { workMinutes } from '../../../shared/workTime.js'
import { PAYMENT_FIELDS } from '../sales.js'
import { mapReason } from '../lossReasons.js'
import { reasonByText } from '../returns.js'
import { JOINS, MISSED } from '../calls.js'
import { DATE_RE } from '../leadQuery.js'
import { workHours } from '../rules.js'

const MAX_DAYS = 400
export const REACHED_SEC = 10 // «Дозвон»: a talk of 10 seconds or more

/** The school's day (Tashkent) of a moment. */
export const dayOf = (at) => (at ? new Date(new Date(at).getTime() + 5 * 3600_000).toISOString().slice(0, 10) : null)
const FROM = (p) => `${p}::date::timestamp AT TIME ZONE 'Asia/Tashkent'`
const TO = (p) => `(${p}::date + 1)::timestamp AT TIME ZONE 'Asia/Tashkent'`
/** SQL: `col` is within the school's days $from…$to. */
export const within = (col, from, to) => `${col} >= ${FROM(from)} AND ${col} < ${TO(to)}`

export function median(list) {
  const a = list.filter(n => n !== null && n !== undefined).sort((x, y) => x - y)
  if (!a.length) return null
  const mid = Math.floor(a.length / 2)
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2
}

// A person reached out, or talked to the client who called (crm/touch.js).
// A note, a button or the AI agent's words are not an answer.
const CONTACT = `((a.type = 'call' AND (a.direction = 'out' OR a.meta->>'answered' = 'true'))
  OR (a.type = 'message' AND a.direction = 'out' AND (a.author_id IS NOT NULL OR a.meta->>'app' = 'true') AND a.meta->>'delivered' IS DISTINCT FROM 'false'))`

const LEAD_FIELDS = `l.id, l.title, l.responsible_id, l.branch_id, l.course_id, l.source, l.origin_source, l.student_id, l.payment_id, l.created_at, l.closed_at,
  l.created_by IS NULL AS came, l.loss_reason, l.loss_reason_id, l.parent_lead_id, l.contact_id, l.stage_changed_at, l.amo_id,
  s.id AS stage_id, s.kind, s.code AS stage_code, pl.code AS funnel, coalesce(pp.code = 'return', false) AS back`
const LEAD_FROM = `crm_leads l JOIN crm_stages s ON s.id = l.stage_id JOIN crm_pipelines pl ON pl.id = l.pipeline_id
  LEFT JOIN crm_leads par ON par.id = l.parent_lead_id LEFT JOIN crm_pipelines pp ON pp.id = par.pipeline_id`

/**
 * @param q  { from, to, branchId, responsibleId ('none' — nobody's), courseId, source }
 */
export function createWorld(db, { tenantId, user, scope, rules, q }) {
  const { from, to } = q
  if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '') || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to)) || from > to) throw badRequest('from/to: YYYY-MM-DD')
  if ((Date.parse(to) - Date.parse(from)) / 86_400_000 > MAX_DAYS) throw badRequest('Период больше 400 дней')
  return new World(db, { tenantId, user, scope, rules, q })
}

class World {
  constructor(db, { tenantId, user, scope, rules, q }, shared = {}) {
    Object.assign(this, { db, tenantId, user, scope, rules, q, from: q.from, to: q.to, hours: workHours(rules) })
    this.shared = shared // what doesn't depend on the period
    this.own = {}
  }

  /** The same reports for other days; payments, staff and deals are not read again. */
  forPeriod(from, to) {
    return new World(this.db, { ...this, q: { ...this.q, from, to } }, this.shared)
  }

  once(store, key, load) { return (store[key] ??= load()) }
  inPeriod(date) { return !!date && date >= this.from && date <= this.to }

  // ─── Who and where ─────────────────────────────────────────────────────

  basics() {
    return this.once(this.shared, 'basics', async () => {
      const read = (sql) => this.db.query(sql, [this.tenantId]).then(r => r.rows)
      const [staff, branches, courses, students, reasons] = await Promise.all([
        // `id` is what payments and the site know an employee by, doc — what deals do
        read(`SELECT id AS doc, coalesce(data->>'id', id) AS id, data->>'managerId' AS "managerId", data->>'name' AS name, data->>'role' AS role,
                     data->>'branch' AS branch, data->>'amoUserId' AS "amoUserId", data->>'email' AS email, coalesce(data->>'status', 'active') AS status
                FROM employees WHERE tenant_id = $1 AND coalesce(data->>'deleted', 'false') <> 'true' ORDER BY id`),
        read(`SELECT id, data->>'name' AS name, data->>'slug' AS slug FROM branches WHERE tenant_id = $1`),
        read(`SELECT id, data->>'name' AS name FROM courses WHERE tenant_id = $1`),
        read(`SELECT id, data->>'name' AS name, data->>'createdBy' AS "createdBy", data->>'createdByName' AS "createdByName", data->>'course' AS course,
                     data->>'branch' AS branch, phone_digits AS digits FROM students WHERE tenant_id = $1`),
        // not listReasons(): that one writes the standard reasons for a school without any
        read('SELECT * FROM crm_loss_reasons WHERE tenant_id = $1 ORDER BY sort, created_at').then(rows => rows.map(mapReason)),
      ])
      const studentById = new Map(students.map(s => [s.id, s]))
      return {
        staff, branches, courses, students: studentById, reasons: reasons.filter(r => !r.archived), reasonById: new Map(reasons.map(r => [r.id, r])),
        byDoc: new Map(staff.map(e => [e.doc, e])), courseName: new Map(courses.map(c => [c.id, c.name])),
        owners: paymentOwners({ employees: staff, branches, studentOf: (id) => studentById.get(String(id)) }),
      }
    })
  }

  // ─── Deals ─────────────────────────────────────────────────────────────

  sourceOf(lead) { return (lead.source === 'return' && lead.origin_source) || lead.source || '' }

  /** A deal without a branch belongs to its manager's branch. */
  branchOf(b, lead) {
    if (lead.branch_id) return lead.branch_id
    const branch = b.byDoc.get(lead.responsible_id)?.branch
    return branch && branch !== 'all' ? branch : ''
  }

  /** The reason of a refusal: chosen from the list, or what amo's text means. */
  reasonOf(b, lead) {
    return b.reasonById.get(lead.loss_reason_id) || (lead.loss_reason ? reasonByText(lead.loss_reason, b.reasons) : null)
  }

  isSpam(b, lead) { return lead.kind === 'lost' && this.reasonOf(b, lead)?.code === 'spam' }

  passes(b, lead) {
    const { branchId, responsibleId, courseId, source } = this.q
    if (responsibleId && (responsibleId === 'none' ? lead.responsible_id : lead.responsible_id !== responsibleId)) return false
    if (branchId && !sameBranch(this.branchOf(b, lead), branchId, b.branches)) return false
    if (courseId && lead.course_id !== courseId) return false
    return !source || this.sourceOf(lead) === source
  }

  /** Deals this person's reports count; `where(p)` — conditions on l, s, pl. */
  async leads(where, { everyone = false } = {}) {
    const params = [this.tenantId]
    const p = (v) => { params.push(v); return `$${params.length}` }
    const cond = ['l.tenant_id = $1', 'l.deleted_at IS NULL', where(p)]
    if (!everyone) cond.push(this.scope.lead(params))
    const { rows } = await this.db.query(`SELECT ${LEAD_FIELDS} FROM ${LEAD_FROM} WHERE ${cond.join(' AND ')}`, params)
    if (everyone) return rows
    const b = await this.basics()
    return rows.filter(l => this.passes(b, l))
  }

  created(funnel) {
    return this.once(this.own, `created:${funnel}`, () =>
      this.leads(p => `pl.code = ${p(funnel)} AND ${within('l.created_at', p(this.from), p(this.to))}`))
  }

  /** «Новые заявки». */
  requests() {
    return this.once(this.own, 'requests', async () => {
      const [b, all] = [await this.basics(), await this.created('sales')]
      return all.filter(l => !l.back && !this.isSpam(b, l))
    })
  }

  /** Working minutes to the first answer of a person, by deal id; only for requests that came by themselves. */
  answers() {
    return this.once(this.own, 'answers', async () => {
      const { rows } = await this.db.query(
        `SELECT l.id, l.created_at, min(a.created_at) AS at FROM crm_leads l JOIN crm_activities a ON a.lead_id = l.id
          WHERE l.tenant_id = $1 AND ${within('l.created_at', '$2', '$3')} AND l.created_by IS NULL AND l.deleted_at IS NULL AND ${CONTACT} GROUP BY l.id`,
        [this.tenantId, this.from, this.to])
      return new Map(rows.map(r => [r.id, r.at > r.created_at ? workMinutes(r.created_at, r.at, this.hours) : 0]))
    })
  }

  /** Every entry into a stage of the deals given by `where`, in order: { lead_id, from_id, id, sort, kind, code, at }. */
  async moves(where) {
    const params = [this.tenantId]
    const p = (v) => { params.push(v); return `$${params.length}` }
    const { rows } = await this.db.query(
      `SELECT a.lead_id, a.meta->>'from' AS from_id, st.id, st.sort, st.kind, st.code, st.pipeline_id, a.created_at AS at
         FROM crm_leads l JOIN crm_pipelines pl ON pl.id = l.pipeline_id JOIN crm_activities a ON a.lead_id = l.id AND a.type = 'stage_change'
         JOIN crm_stages raw ON raw.id = (a.meta->>'to')::uuid JOIN crm_stages st ON st.id = coalesce(raw.merged_into, raw.id) AND st.pipeline_id = l.pipeline_id
        WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND ${where(p)} ORDER BY a.created_at, a.id`, params)
    return rows
  }

  /** When deals were booked for a lesson and came to it, by deal id: { booked, came } as moments. */
  async lessons(where) {
    const params = [this.tenantId]
    const p = (v) => { params.push(v); return `$${params.length}` }
    const cond = where(p)
    const { rows } = await this.db.query(
      `SELECT x.lead_id, min(x.at) FILTER (WHERE x.what = 'booked') AS booked, min(x.at) FILTER (WHERE x.what = 'came') AS came FROM (
         SELECT k.lead_id, 'booked' AS what, k.created_at AS at FROM crm_lesson_bookings k JOIN crm_leads l ON l.id = k.lead_id JOIN crm_pipelines pl ON pl.id = l.pipeline_id
          WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND ${cond} AND k.status NOT IN ('moved', 'cancelled')
         UNION ALL
         SELECT k.lead_id, 'came', o.starts_at FROM crm_lesson_bookings k JOIN crm_open_lessons o ON o.id = k.lesson_id JOIN crm_leads l ON l.id = k.lead_id JOIN crm_pipelines pl ON pl.id = l.pipeline_id
          WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND ${cond} AND k.status = 'came'
         UNION ALL
         SELECT a.lead_id, CASE st.code WHEN 'lesson_booked' THEN 'booked' ELSE 'came' END, a.created_at
           FROM crm_leads l JOIN crm_pipelines pl ON pl.id = l.pipeline_id JOIN crm_activities a ON a.lead_id = l.id AND a.type = 'stage_change'
           JOIN crm_stages raw ON raw.id = (a.meta->>'to')::uuid JOIN crm_stages st ON st.id = coalesce(raw.merged_into, raw.id)
          WHERE l.tenant_id = $1 AND l.deleted_at IS NULL AND ${cond} AND st.code IN ('lesson_booked', 'lesson_visited')
       ) x GROUP BY x.lead_id`, params)
    return new Map(rows.map(r => [r.lead_id, r]))
  }

  // ─── Money ─────────────────────────────────────────────────────────────

  allPayments() {
    return this.once(this.shared, 'payments', async () => {
      const { rows } = await this.db.query(
        `SELECT ${PAYMENT_FIELDS}, p.manager_id AS "managerId", p.data->>'createdBy' AS "createdBy", p.data->>'createdByName' AS "createdByName",
                p.branch, p.data->>'course' AS course, p.data->'splits' AS splits
           FROM payments p WHERE p.tenant_id = $1 AND p.type = 'income'`, [this.tenantId])
      for (const p of rows) p.amount = Number(p.amount) || 0
      return { rows, sales: computeCountedSaleIds(rows) }
    })
  }

  /**
   * Which deal of funnel 1 a student's money belongs to, and which sale a deal
   * ended with: { dealOf: student → deal, saleOf: deal id → payment }. One
   * student is one sale; a deal — one student. `buyers` — deals of students
   * who have a sale, this deal's or an earlier one.
   */
  links() {
    return this.once(this.shared, 'links', async () => {
      const [b, { rows: pays, sales }] = await Promise.all([this.basics(), this.allPayments()])
      const byStudent = new Map() // what is known of each payer: { sale, last }
      for (const p of pays) {
        if (!p.studentId) continue
        const s = byStudent.get(p.studentId) || { sale: null, last: '' }
        if (sales.has(p.id)) s.sale = p
        if (!p.cancelled && (p.date || '') > s.last) s.last = p.date
        byStudent.set(p.studentId, s)
      }
      const contacts = await this.db.query(
        `SELECT l.id, c.student_id FROM crm_contacts c JOIN crm_leads l ON l.contact_id = c.id WHERE c.tenant_id = $1 AND c.student_id IS NOT NULL AND l.student_id IS NULL`, [this.tenantId])
      const viaContact = new Map(contacts.rows.map(r => [r.id, r.student_id]))
      const direct = await this.leads(p => `pl.code = 'sales' AND (l.student_id IS NOT NULL OR l.payment_id IS NOT NULL OR l.id = ANY(${p([...viaContact.keys()])}::uuid[]))`, { everyone: true })
      const choices = new Map()
      const add = (student, lead) => choices.set(student, [...(choices.get(student) || []), lead])
      const paidBy = new Map(pays.map(p => [p.id, p.studentId]))
      for (const l of direct) {
        const student = l.student_id || viaContact.get(l.id) || paidBy.get(l.payment_id)
        if (student) add(student, l)
      }

      // Nobody tied the deal to the student yet: by phone, as the system itself does
      const phones = new Map()
      for (const id of byStudent.keys()) {
        const digits = choices.has(id) ? '' : b.students.get(id)?.digits || ''
        if (digits.length < 9) continue
        const phone = normalizePhone(digits)
        phones.set(phone, [...(phones.get(phone) || []), id])
      }
      if (phones.size) {
        const { rows } = await this.db.query(
          // a join, not `phones && $2`: thousands of numbers against every contact took seconds
          `SELECT DISTINCT l.id, c.phones FROM crm_contacts c CROSS JOIN LATERAL unnest(c.phones) AS has(phone) JOIN unnest($2::text[]) AS want(phone) USING (phone)
             JOIN crm_leads l ON l.contact_id = c.id AND l.student_id IS NULL AND l.deleted_at IS NULL
            WHERE c.tenant_id = $1 AND c.deleted_at IS NULL AND c.student_id IS NULL`, [this.tenantId, [...phones.keys()]])
        const found = new Map((await this.leads(p => `pl.code = 'sales' AND l.id = ANY(${p(rows.map(r => r.id))}::uuid[])`, { everyone: true })).map(l => [l.id, l]))
        for (const r of rows) {
          const students = new Set(r.phones.flatMap(ph => phones.get(ph) || []))
          // parents buy for several children: then it is not known whose deal it is
          if (students.size === 1 && found.has(r.id)) add([...students][0], found.get(r.id))
        }
      }

      const dealOf = new Map()
      const saleOf = new Map()
      const buyers = new Set()
      for (const [student, list] of choices) {
        const { sale = null, last = '' } = byStudent.get(student) || {}
        if (sale) for (const l of list) buyers.add(l.id)
        const until = sale?.date || last
        const time = (l) => l.created_at.getTime()
        const before = list.filter(l => dayOf(l.created_at) <= until)
        const pick = (sale && list.find(l => l.payment_id === sale.id))
          || (sale && before.filter(l => l.kind === 'won').sort((x, y) => time(y) - time(x))[0])
          || before.sort((x, y) => time(y) - time(x))[0]
          // Only later deals: today's request did not bring last year's money. Unless it is the sale itself,
          // typed in and closed within a week of the payment; or nothing is paid yet
          || [...list].sort((x, y) => time(x) - time(y)).find(l => !until || (l.kind === 'won' && Date.parse(dayOf(l.created_at)) - Date.parse(until) <= 7 * 86_400_000))
        if (!pick) continue
        dealOf.set(student, pick)
        if (sale) saleOf.set(pick.id, sale)
      }
      return { dealOf, saleOf, buyers }
    })
  }

  /**
   * Income payments of the period: { pay, amount, sale, lead, people }.
   * `amount` is the part that counts here (a share of a split payment for a
   * manager or a branch), `people` — whose it is: [{ employee, amount }].
   */
  payments() {
    return this.once(this.own, 'payments', async () => {
      const [b, { rows, sales }, { dealOf }] = await Promise.all([this.basics(), this.allPayments(), this.links()])
      const { owners } = b
      const { branchId, responsibleId, courseId, source } = this.q
      const me = this.scope.kind === 'own' ? b.byDoc.get(this.scope.me) || { id: '' } : null
      const person = me || (responsibleId && responsibleId !== 'none' ? b.byDoc.get(responsibleId) || { id: '' } : null)
      const limits = [this.scope.kind === 'branch' && this.user.branch !== 'all' ? this.user.branch || '—' : null, branchId || null].filter(Boolean)
      const course = courseId && b.courseName.get(courseId)
      const out = []
      for (const pay of rows) {
        if (!this.inPeriod(pay.date)) continue
        if (person && !owners.matchesManager(pay, person)) continue
        if (me && responsibleId && responsibleId !== me.doc) continue
        if (responsibleId === 'none' && (isSplit(pay) || owners.ownerOf(pay))) continue
        if (!limits.every(l => owners.matchesBranch(pay, l))) continue
        const lead = (pay.studentId && dealOf.get(pay.studentId)) || null
        const named = pay.course || b.students.get(pay.studentId)?.course || ''
        if (courseId && (named ? named !== course : lead?.course_id !== courseId)) continue
        if (source && (!lead || this.sourceOf(lead) !== source)) continue
        // of a split payment only the shares inside every limit: a head doesn't see another branch's
        const inLimits = (employee) => limits.every(l => sameBranch(employee?.branch, l, b.branches))
        const people = owners.sharesOf(pay).filter(s => (!person || s.employee?.id === person.id) && (!isSplit(pay) || inLimits(s.employee)))
        if (isSplit(pay) && limits.length && !(person ? inLimits(person) : people.length)) continue
        const amount = person ? owners.amountForManager(pay, person) : isSplit(pay) && limits.length ? people.reduce((s, x) => s + x.amount, 0) : pay.amount
        out.push({ pay, amount, sale: sales.has(pay.id), lead, people })
      }
      return out
    })
  }

  /** Parts of payment schedules due in the period: { amount, paid, due, owner_id, student_id, lead_id }. */
  parts() {
    return this.once(this.own, 'parts', async () => {
      const params = [this.tenantId, this.from, this.to]
      const seen = this.scope.payer(params, { owner: 'p.owner_id' })
      const { rows } = await this.db.query(
        `SELECT i.id, i.amount, i.paid_amount AS paid, to_char(i.due_date, 'YYYY-MM-DD') AS due, p.owner_id, p.student_id, p.lead_id, s.data->>'branch' AS branch, s.data->>'course' AS course
           FROM payment_installments i JOIN payment_plans p ON p.id = i.plan_id JOIN students s ON s.id = p.student_id
          WHERE p.tenant_id = $1 AND p.status = 'active' AND coalesce(s.status, '') <> 'archived' AND i.due_date BETWEEN $2 AND $3 AND ${seen} ORDER BY i.due_date`, params)
      return rows.map(r => ({ ...r, amount: Number(r.amount), paid: Number(r.paid) })).filter(await this.planFilter())
    })
  }

  /** The filters for rows of payment plans: { owner_id, student_id, branch, course } — the last two are the student's. */
  async planFilter() {
    const b = await this.basics()
    const { branchId, responsibleId, courseId, source } = this.q
    const { dealOf } = source ? await this.links() : {}
    return (r) => (!responsibleId || (responsibleId === 'none' ? !r.owner_id : r.owner_id === responsibleId))
      && (!branchId || sameBranch(r.branch, branchId, b.branches))
      && (!courseId || r.course === b.courseName.get(courseId))
      && (!source || (dealOf.has(r.student_id) && this.sourceOf(dealOf.get(r.student_id)) === source))
  }

  // ─── Calls and returns ─────────────────────────────────────────────────

  /** Finished calls of the period with their deals. */
  calls({ back = '' } = {}) {
    return this.once(this.own, `calls:${!!back}`, async () => {
      const params = [this.tenantId, this.from, this.to]
      const { rows } = await this.db.query(
        `SELECT k.id, k.direction, k.status, k.started_at, k.talk_sec, k.employee_id, k.phone, c.name AS contact_name, ${MISSED('k')} AS missed,
                l.id AS lead_id, l.responsible_id, l.branch_id, l.course_id, l.source, l.origin_source${back ? ', back.started_at AS back_at' : ''}
           FROM crm_calls k ${JOINS} ${back ? `LEFT JOIN LATERAL (${back}) back ON ${MISSED('k')} AND k.phone <> ''` : ''}
          WHERE k.tenant_id = $1 AND ${within('k.started_at', '$2', '$3')} AND k.status IN ('answered', 'unanswered') AND ${this.scope.call(params)}`, params)
      const b = await this.basics()
      const { branchId, responsibleId, courseId, source } = this.q
      return rows.map(k => ({ ...k, who: k.employee_id || (k.missed ? k.responsible_id : null) })).filter((k) => {
        if (responsibleId && (responsibleId === 'none' ? k.who : k.who !== responsibleId)) return false
        // a call is made in the employee's branch; a missed one came to the client's
        if (branchId) {
          const staff = b.byDoc.get(k.employee_id)?.branch
          if (!sameBranch(staff && staff !== 'all' ? staff : k.lead_id && this.branchOf(b, k), branchId, b.branches)) return false
        }
        if (courseId && k.course_id !== courseId) return false
        return !source || (!!k.lead_id && this.sourceOf(k) === source)
      })
    })
  }

  /** «Взятые в работу возвраты»: return deals that left «К возврату» for work in the period. */
  returnsTaken() {
    return this.once(this.own, 'returnsTaken', async () => {
      const { rows } = await this.db.query(
        `SELECT a.lead_id FROM crm_activities a JOIN crm_stages st ON st.id = (a.meta->>'to')::uuid JOIN crm_pipelines p ON p.id = st.pipeline_id AND p.code = 'return'
          WHERE a.tenant_id = $1 AND a.type = 'stage_change' AND st.code IN ('in_work', 'contacted', 'postponed', 'won') AND a.lead_id IS NOT NULL AND a.created_at < ${TO('$3')}
          GROUP BY a.lead_id HAVING min(a.created_at) >= ${FROM('$2')}`, [this.tenantId, this.from, this.to])
      return rows.length ? this.leads(p => `pl.code = 'return' AND l.id = ANY(${p(rows.map(r => r.lead_id))}::uuid[])`) : []
    })
  }
}
