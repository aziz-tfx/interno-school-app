import { createContext, useContext, useState, useEffect, useCallback } from 'react'
import { translate, setCurrentLanguage } from '../i18n'

const LanguageContext = createContext(null)

export function LanguageProvider({ children }) {
  const [language, setLanguageState] = useState(() => {
    return localStorage.getItem('interno_lang') || 'ru'
  })

  useEffect(() => {
    localStorage.setItem('interno_lang', language)
  }, [language])

  const setLanguage = useCallback((lang) => {
    if (lang === 'ru' || lang === 'uz') setLanguageState(lang)
  }, [])

  setCurrentLanguage(language) // for helpers outside React — see i18n.js
  const t = useCallback((key, params) => translate(language, key, params), [language])

  return (
    <LanguageContext.Provider value={{ t, language, setLanguage }}>
      {children}
    </LanguageContext.Provider>
  )
}

export const useLanguage = () => useContext(LanguageContext)
