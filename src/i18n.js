// Translations without React: tr() reads the language LanguageContext has set.
// Components use useLanguage(); this is for the plain helpers they call
// (formatSum, ago, sourceMeta…), which run during the same render.

import ru from './locales/ru'
import uz from './locales/uz'
import { crmRu, crmUz } from './locales/crm'
import { phoneRu, phoneUz } from './locales/phone'
import { reportsRu, reportsUz } from './locales/reports'
import { transferRu, transferUz } from './locales/transfer'

const locales = { ru: { ...ru, ...crmRu, ...phoneRu, ...reportsRu, ...transferRu }, uz: { ...uz, ...crmUz, ...phoneUz, ...reportsUz, ...transferUz } }
let current = 'ru'

export const setCurrentLanguage = (language) => { current = language }
export const currentLanguage = () => current

export function translate(language, key, params) {
  const val = locales[language]?.[key] ?? locales.ru?.[key] ?? key
  if (!params || typeof val !== 'string') return val
  return val.replace(/\{(\w+)\}/g, (_, k) => params[k] ?? `{${k}}`)
}

export const tr = (key, params) => translate(current, key, params)
