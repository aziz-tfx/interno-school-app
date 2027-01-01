import { createContext, useContext, useLayoutEffect, useState, useCallback } from 'react'

const ThemeContext = createContext({ theme: 'light', toggleTheme: () => {}, setTheme: () => {}, setForced: () => {} })

const STORAGE_KEY = 'interno_theme'

function readInitialTheme() {
  if (typeof window === 'undefined') return 'light'
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (saved === 'light' || saved === 'dark') return saved
  } catch (_e) { /* ignore */ }
  // System preference fallback
  if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) return 'dark'
  return 'light'
}

export function ThemeProvider({ children }) {
  const [theme, setThemeState] = useState(readInitialTheme)
  // A page may need one theme whatever the person chose (the login room)
  const [forced, setForced] = useState(null)
  const shown = forced || theme

  // Apply theme to <html> as a class, so Tailwind's `dark:` variant
  // and our index.css overrides activate together.
  useLayoutEffect(() => {
    const root = document.documentElement
    root.classList.toggle('dark', shown === 'dark')
    root.dataset.theme = shown
    // Browser / PWA chrome follows the app theme, not just the OS one
    document.querySelectorAll('meta[name="theme-color"]').forEach(m => {
      m.setAttribute('content', shown === 'dark' ? '#0a090d' : '#eee9e1')
    })
    try { localStorage.setItem(STORAGE_KEY, theme) } catch (_e) { /* ignore */ }
  }, [theme, shown])

  const setTheme = useCallback((t) => {
    if (t === 'light' || t === 'dark') setThemeState(t)
  }, [])

  const toggleTheme = useCallback(() => {
    setThemeState(prev => (prev === 'dark' ? 'light' : 'dark'))
  }, [])

  return (
    <ThemeContext.Provider value={{ theme, toggleTheme, setTheme, setForced }}>
      {children}
    </ThemeContext.Provider>
  )
}

export function useTheme() {
  return useContext(ThemeContext)
}

/** Keeps the app in one theme while the calling page is open; the choice stays. */
export function useForcedTheme(theme) {
  const { setForced } = useTheme()
  useLayoutEffect(() => {
    setForced(theme)
    return () => setForced(null)
  }, [theme, setForced])
}
