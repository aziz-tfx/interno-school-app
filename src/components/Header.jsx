import { Link } from 'react-router-dom'
import Logo from './Logo'
import { useAuth } from '../contexts/AuthContext'
import { useData } from '../contexts/DataContext'
import { useLanguage } from '../contexts/LanguageContext'
import { dataName } from '../backend/crm'
import GlobalSearch from './GlobalSearch'
import NotificationCenter from './NotificationCenter'
import LineToggle from './crm/LineToggle'
import { USE_SERVER } from '../backend/api'

export default function Header() {
  const { user, hasPermission } = useAuth()
  const { getBranchName } = useData()
  const { t, language, setLanguage } = useLanguage()

  const locale = language === 'uz' ? 'uz-UZ' : 'ru-RU'
  const today = new Date().toLocaleDateString(locale, {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  })

  return (
    <header className="app-header sticky top-0 z-30 shrink-0">
      <div className="h-14 flex items-center justify-between gap-2 px-3 md:px-6">
        <div className="flex items-center gap-2 md:gap-4 min-w-0">
        {/* Phones: the logo (the tab bar has the menu); desktop: today's date */}
        <Link to="/" className="md:hidden shrink-0" aria-label={t('shell.home')}>
          <Logo size="sm" variant="auto" className="!justify-start [&_img]:w-[72px]" />
        </Link>
        <p className="hidden md:block text-sm text-slate-500 first-letter:uppercase truncate">{today}</p>
        {user?.branch !== 'all' && (
          <span className="hidden md:inline text-sm text-slate-900 font-medium truncate">
            {dataName(getBranchName(user.branch))}
          </span>
        )}
      </div>
      <div className="flex items-center gap-1.5 md:gap-3 shrink-0">
        {/* appears only while requests are shared out by the system */}
        {USE_SERVER && user && user.role !== 'student' && hasPermission('crm') && <LineToggle />}
        <GlobalSearch />

        {/* RU / UZ Language Toggle */}
        <div className="flex items-center gap-0.5">
          <button
            onClick={() => setLanguage('ru')}
            className={`h-8 px-2 rounded-lg text-xs font-medium ${
              language === 'ru'
                ? 'text-slate-900 underline decoration-2 underline-offset-[6px]'
                : 'text-slate-500 hover:text-slate-900'
            }`}
          >
            RU
          </button>
          <button
            onClick={() => setLanguage('uz')}
            className={`h-8 px-2 rounded-lg text-xs font-medium ${
              language === 'uz'
                ? 'text-slate-900 underline decoration-2 underline-offset-[6px]'
                : 'text-slate-500 hover:text-slate-900'
            }`}
          >
            UZ
          </button>
        </div>

        {/* Students get their notifications inside the cabinet */}
        {user?.role !== 'student' && <NotificationCenter />}
      </div>
      </div>
    </header>
  )
}
