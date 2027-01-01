// The bridge between Asterisk and the CRM (docs/ТЗ_CRM.md, section 11.2).

import { loadConfig } from './config.js'
import { startBridge } from './bridge.js'

const log = Object.fromEntries(['info', 'error'].map(k => [k, (text) => console.log(`${new Date().toISOString()} ${k === 'error' ? '⚠ ' : ''}${text}`)]))
process.on('unhandledRejection', err => log.error(`необработанная ошибка: ${err?.stack || err}`))

const bridge = await startBridge({ cfg: loadConfig(), log })
log.info('мост работает')
for (const s of ['SIGINT', 'SIGTERM']) process.on(s, async () => { await bridge.stop(); process.exit(0) })
