// Open lessons (docs/ТЗ_CRM.md, section 5.2). Everything answers «не включены»
// until the rule `lessons` is on.
//
//   GET    /api/crm/lessons?from=&to=        lessons of the days with their bookings
//   GET    /api/crm/lessons/free             ahead, with free places
//   POST   /api/crm/lessons, PATCH /:id      heads and the branch administrator
//   POST   /api/crm/lessons/:id/cancel
//   POST   /api/crm/lessons/:id/bookings     { leadId }
//   PATCH  /api/crm/bookings/:id             { status } — one tap on the phone

import { tx } from '../../db.js'
import { badRequest, forbidden, notFound } from '../../lib/errors.js'
import { DATE_RE, isUuid } from '../../crm/leadQuery.js'
import { getLeadRow } from '../../crm/service.js'
import { redactLead, redactContact } from '../../crm/access.js'
import { TAKEN, book, cancelLesson, freeLessons, mapBooking, mapLesson, mark } from '../../crm/lessons.js'
import { LANGUAGES } from '../../../shared/stageFields.js'
import { crmGuards } from './guard.js'

const PLANNERS = new Set(['owner', 'admin', 'branch_director', 'branch_admin', 'rop'])
const ref = { type: ['string', 'null'], maxLength: 200 }
const LESSON = {
  type: 'object',
  properties: {
    branchId: { type: 'string', minLength: 1, maxLength: 200 }, courseId: ref, teacherId: ref, language: { type: ['string', 'null'], enum: [...LANGUAGES, null] },
    startsAt: { type: 'string', maxLength: 40 }, seats: { type: 'integer', minimum: 1, maximum: 500 }, note: { type: 'string', maxLength: 500 },
  },
}

export default async function crmLessonRoutes(app, { pool }) {
  const { crm, write } = crmGuards(app, pool)
  const T = (req) => req.user.tenantId
  const me = (req) => req.user.employeeId
  const on = (req) => { if (!req.crm.rules.lessons.enabled) throw badRequest('Открытые уроки не включены') }
  const idOf = (req, message) => { if (!isUuid(req.params.id)) throw notFound(message); return req.params.id }
  const planner = (req) => {
    on(req)
    if (!PLANNERS.has(req.user.role)) throw forbidden('Уроки создаёт руководитель или администратор филиала')
  }
  // With the rights on, people work with the lessons of their branches
  const branchOk = (req, branchId) => { if (!req.crm.scope.seesBranch(branchId)) throw notFound('Урок не найден') }
  const at = (v) => {
    const d = new Date(v)
    if (Number.isNaN(d.getTime())) throw badRequest('Укажите дату и время урока')
    return d
  }
  async function refs(db, tenantId, { branchId, courseId, teacherId }) {
    for (const [table, v, name] of [['branches', branchId, 'Филиал'], ['courses', courseId, 'Курс']]) {
      if (!v) continue
      const { rows } = await db.query(`SELECT 1 FROM ${table} WHERE tenant_id = $1 AND (id = $2 OR data->>'slug' = $2)`, [tenantId, v])
      if (!rows[0]) throw badRequest(`${name}: запись не найдена`)
    }
    if (teacherId && !(await db.query('SELECT 1 FROM teachers WHERE tenant_id = $1 AND id = $2', [tenantId, teacherId])).rows[0]) throw badRequest('Преподаватель: запись не найдена')
  }

  app.get('/api/crm/lessons', crm, async (req) => {
    on(req)
    const { from, to } = req.query
    if (!DATE_RE.test(from || '') || !DATE_RE.test(to || '')) throw badRequest('from/to: YYYY-MM-DD')
    const { scope } = req.crm
    const { rows } = await pool.query(
      `SELECT l.*, ${TAKEN('l')} FROM crm_open_lessons l WHERE l.tenant_id = $1
         AND l.starts_at >= ($2::date)::timestamp AT TIME ZONE 'Asia/Tashkent' AND l.starts_at < ($3::date + 1)::timestamp AT TIME ZONE 'Asia/Tashkent'
         AND (l.cancelled_at IS NULL OR l.starts_at > now()) ORDER BY l.starts_at, l.id LIMIT 500`, [T(req), from, to])
    const lessons = rows.filter(l => scope.seesBranch(l.branch_id))
    const params = [lessons.map(l => l.id)]
    // The administrator marks everybody who is on the lesson, so the names are
    // here even when the deal itself is a colleague's; without its card then.
    const { rows: people } = await pool.query(
      `SELECT b.*, d.title, d.source, d.responsible_id, c.name, c.phones, c.instagram, c.telegram_username, ${scope.lead(params, 'd')} AS seen,
              (SELECT count(*) FROM crm_lesson_bookings m WHERE m.lead_id = b.lead_id AND m.status = 'missed')::int AS misses
         FROM crm_lesson_bookings b JOIN crm_leads d ON d.id = b.lead_id AND d.deleted_at IS NULL LEFT JOIN crm_contacts c ON c.id = d.contact_id
        WHERE b.lesson_id = ANY($1::uuid[]) AND b.status NOT IN ('moved', 'cancelled') ORDER BY lower(coalesce(nullif(c.name, ''), d.title)), b.id`, params)
    const local = PLANNERS.has(req.user.role)
    return {
      canPlan: local && !scope.readOnly, canMark: !scope.readOnly,
      items: lessons.map(l => ({
        ...mapLesson(l),
        bookings: people.filter(p => p.lesson_id === l.id && (p.seen || local)).map(p => ({
          ...mapBooking(p), leadId: p.seen ? p.lead_id : null, misses: p.misses, responsibleId: p.responsible_id,
          title: redactLead(scope, { title: p.name || p.title }).title, source: p.source,
          contact: redactContact(scope, { name: p.name || '', phones: p.phones || [], instagram: p.instagram, telegramUsername: p.telegram_username }),
        })),
      })),
    }
  })

  app.get('/api/crm/lessons/free', crm, async (req) => {
    on(req)
    return (await freeLessons(pool, T(req))).map(mapLesson) // a client may choose any branch
  })

  app.post('/api/crm/lessons', { ...write, schema: { body: { ...LESSON, required: ['branchId', 'startsAt', 'seats'] } } }, async (req, reply) => {
    planner(req)
    const b = req.body
    branchOk(req, b.branchId)
    const startsAt = at(b.startsAt)
    if (startsAt < new Date()) throw badRequest('Дата урока уже прошла')
    await refs(pool, T(req), b)
    const { rows: [l] } = await pool.query(
      `INSERT INTO crm_open_lessons (tenant_id, branch_id, course_id, language, teacher_id, starts_at, seats, note, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *, 0 AS taken`,
      [T(req), b.branchId, b.courseId || null, b.language || null, b.teacherId || null, startsAt, b.seats, (b.note || '').trim(), me(req)])
    return reply.code(201).send(mapLesson(l))
  })

  app.patch('/api/crm/lessons/:id', { ...write, schema: { body: LESSON } }, async (req) => {
    planner(req)
    const b = req.body || {}
    return tx(pool, async (db) => {
      const { rows: [old] } = await db.query('SELECT * FROM crm_open_lessons WHERE id = $1 AND tenant_id = $2 FOR UPDATE', [idOf(req, 'Урок не найден'), T(req)])
      if (!old) throw notFound('Урок не найден')
      branchOk(req, old.branch_id)
      if (b.branchId) branchOk(req, b.branchId)
      if (old.cancelled_at) throw badRequest('Урок отменён')
      await refs(db, T(req), b)
      const { rows: [{ taken }] } = await db.query(`SELECT ${TAKEN('l')} FROM crm_open_lessons l WHERE l.id = $1`, [old.id])
      if (b.seats !== undefined && b.seats < taken) throw badRequest(`Уже записано ${taken}: мест не может быть меньше`)
      const startsAt = b.startsAt === undefined ? new Date(old.starts_at) : at(b.startsAt)
      const pick = (k, v) => (b[k] === undefined ? v : b[k] || null)
      const { rows: [l] } = await db.query(
        `UPDATE crm_open_lessons SET branch_id = $2, course_id = $3, language = $4, teacher_id = $5, starts_at = $6, seats = $7, note = $8 WHERE id = $1 RETURNING *`,
        [old.id, b.branchId || old.branch_id, pick('courseId', old.course_id), pick('language', old.language), pick('teacherId', old.teacher_id), startsAt, b.seats ?? old.seats, b.note ?? old.note])
      // another time: everybody is reminded anew
      if (+startsAt !== +new Date(old.starts_at)) await db.query('UPDATE crm_lesson_bookings SET reminded_day = false, reminded_hours = false WHERE lesson_id = $1', [old.id])
      return mapLesson({ ...l, taken })
    })
  })

  app.post('/api/crm/lessons/:id/cancel', write, async (req) => {
    planner(req)
    return tx(pool, async (db) => {
      const { rows: [l] } = await db.query('SELECT branch_id FROM crm_open_lessons WHERE id = $1 AND tenant_id = $2', [idOf(req, 'Урок не найден'), T(req)])
      if (!l) throw notFound('Урок не найден')
      branchOk(req, l.branch_id)
      return mapLesson(await cancelLesson(db, T(req), req.params.id, me(req), req.crm.rules))
    })
  })

  app.post('/api/crm/lessons/:id/bookings', {
    ...write, schema: { body: { type: 'object', required: ['leadId'], properties: { leadId: { type: 'string', maxLength: 40 } } } },
  }, async (req, reply) => {
    on(req)
    const lessonId = idOf(req, 'Урок не найден')
    if (!isUuid(req.body.leadId)) throw notFound('Сделка не найдена')
    const b = await tx(pool, async (db) => {
      await getLeadRow(db, T(req), req.body.leadId, { scope: req.crm.scope })
      return book(db, T(req), { lessonId, leadId: req.body.leadId }, me(req))
    })
    return reply.code(201).send(mapBooking(b))
  })

  app.patch('/api/crm/bookings/:id', {
    ...write, schema: { body: { type: 'object', required: ['status'], properties: { status: { type: 'string', maxLength: 20 } } } },
  }, async (req) => {
    on(req)
    const id = idOf(req, 'Запись не найдена')
    const { scope, rules } = req.crm
    return tx(pool, async (db) => {
      // mine by the deal, or the administrator's by the branch of the lesson
      const params = [id, T(req)]
      const { rows: [b] } = await db.query(
        `SELECT l.branch_id, ${scope.lead(params, 'd')} AS seen FROM crm_lesson_bookings b JOIN crm_open_lessons l ON l.id = b.lesson_id JOIN crm_leads d ON d.id = b.lead_id
          WHERE b.id = $1 AND b.tenant_id = $2`, params)
      if (!b || !(b.seen || (PLANNERS.has(req.user.role) && scope.seesBranch(b.branch_id)))) throw notFound('Запись не найдена')
      const { booking, misses } = await mark(db, T(req), id, req.body.status, me(req), rules)
      return { ...mapBooking(booking), misses }
    })
  })
}
