// Route guards of the CRM. Each one signs the person in, then puts
// req.crm = { rules, scope } on the request — see crm/access.js. Handlers
// must build their queries with req.crm.scope.

import { forbidden } from '../../lib/errors.js'
import { crmContext } from '../../crm/access.js'

export function crmGuards(app, pool) {
  const load = async (req) => { req.crm = await crmContext(pool, req.user) }
  const need = (ok, message) => ({
    preHandler: [app.authenticate, load, async (req) => { if (!ok(req.crm.scope, req)) throw forbidden(message) }],
  })
  return {
    crm: { preHandler: [app.authenticate, load] },
    write: need(s => !s.readOnly, 'Доступен только просмотр'),
    chat: need(s => s.canChat, 'Нет доступа к чатам'),
    calls: need((s, req) => s.canCalls && req.crm.rules.calls.enabled, 'Раздел «Звонки» выключен или недоступен'),
    templates: need(s => s.canEditTemplates, 'Шаблоны меняет руководитель'),
    configure: need(s => s.canConfigure, 'Настраивать CRM может руководитель'),
    reasons: need(s => s.canEditReasons, 'Причины отказа меняет руководитель'),
    exporter: need(s => s.canExport, 'Выгружать сделки может руководитель'),
    remover: need(s => s.canDelete, 'Это может руководитель'),
    sync: need(s => s.canSync, 'Это может руководитель'),
    // switches, mapping, sales check: the owner's decisions
    owner: need((s, req) => req.user.role === 'owner' || req.user.role === 'admin', 'Это может только владелец или администратор'),
  }
}
