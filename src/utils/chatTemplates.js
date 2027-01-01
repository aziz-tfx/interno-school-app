// Quick answers of the chats: {имя}, {курс} and {адрес} are replaced with what
// the deal knows. What it doesn't know stays as a gap — the person fills it in
// before sending.

export const TOKENS = ['{имя}', '{курс}', '{адрес}']
const KEYS = { имя: 'name', курс: 'course', адрес: 'address', ism: 'name', kurs: 'course', manzil: 'address' }
const TOKEN = /\{\s*([a-zа-яё]+)\s*\}/gi

export const fillTemplate = (text, values) =>
  String(text || '').replace(TOKEN, (all, word) => values[KEYS[word.toLowerCase()]] || all)

/** What is still to be filled in: ['{курс}']. */
export const gapsOf = (text) => [...String(text || '').matchAll(TOKEN)].filter(m => KEYS[m[1].toLowerCase()]).map(m => m[0])
