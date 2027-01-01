// What check.sh shows: run inside the bridge's container. Fails (exit code 1)
// when something is wrong. With --calls only what calls need is checked.

import { loadConfig } from './config.js'
import { signed } from './sign.js'

const cfg = loadConfig()
let bad = false
const say = (ok, text) => { if (!ok) bad = true; console.log(`${ok ? '✓' : '✖'} ${text}`) }
const get = (base, path) => fetch(base + path, { headers: signed(cfg.secret, 'GET', path), signal: AbortSignal.timeout(8000) })
const reason = (err) => err.cause?.code || err.cause?.message || err.message

let h = null
try { h = await (await get(`http://127.0.0.1:${cfg.httpPort}`, '/api/health')).json() } catch (err) { say(false, `Мост не отвечает (${reason(err)})`) }
if (h) {
  say(h.asterisk, h.asterisk ? 'Телефония запущена' : 'Телефония (Asterisk) не отвечает мосту')
  if (h.trunk === 'off') console.log('– Оператор ещё не подключён: bash operator.sh')
  else say(h.trunk === 'ok', h.trunk === 'ok' ? 'Связь с оператором есть' : 'Нет связи с оператором')
  console.log(`– Телефонов в сети: ${h.phones}, звонков сейчас: ${h.calls}, минут исходящих сегодня: ${h.usage.minutes}`)
  say(h.disk.usedPct < 90, `Занято места: ${h.disk.usedPct}%`)
  if (h.waitingEvents) console.log(`– Ждут отправки в CRM: ${h.waitingEvents}`)
}
if (process.argv.includes('--calls')) process.exit(bad ? 1 : 0)
try {
  const r = await get(cfg.crmUrl, `/api/pbx/own/${encodeURIComponent(cfg.tenant)}/config`)
  say(r.ok, r.ok ? 'CRM отвечает, код подключения верный' : [401, 403].includes(r.status) ? 'CRM не принимает код подключения: получите новый и запустите install.sh ещё раз' : `CRM ответила ошибкой ${r.status}`)
} catch (err) { say(false, `CRM недоступна (${reason(err)})`) }
try {
  const r = await fetch(`https://${cfg.domain}/`, { signal: AbortSignal.timeout(8000) })
  say(r.ok, `Адрес https://${cfg.domain} ${r.ok ? 'открывается, сертификат действует' : `отвечает ошибкой ${r.status}`}`)
} catch (err) { say(false, `Адрес https://${cfg.domain} не открывается (${reason(err)}): проверьте A-запись домена; сертификат появляется через несколько минут после неё`) }
process.exit(bad ? 1 : 0)
