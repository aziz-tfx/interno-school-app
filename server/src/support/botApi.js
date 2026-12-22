// Bot API calls of the support bot, with Telegram's flood limits respected.
// A bot may post about 20 messages a minute to one group, and every student
// message lands in the same staff group — so 429 is an ordinary answer here.

const MAX_TRIES = 4
const MAX_WAIT_S = 60

const wait = (ms) => new Promise(resolve => { setTimeout(resolve, ms) })

/**
 * @param {(botToken, method, params) => Promise<{ ok, result?, description?, parameters? }>} call never throws
 * @returns {(method: string, params?: object) => Promise<{ ok, result?, description? }>}
 */
export function createBotApi(call, botToken) {
  return async (method, params = {}) => {
    for (let i = 1; ; i++) {
      const res = await call(botToken, method, params)
      const retryAfter = res?.parameters?.retry_after
      if (res?.ok || !retryAfter || retryAfter > MAX_WAIT_S || i >= MAX_TRIES) return res || { ok: false }
      await wait(retryAfter * 1000)
    }
  }
}

export const escapeHtml = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
