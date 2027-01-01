import { useState, useEffect } from 'react'
import { useNavigate } from 'react-router-dom'
import { useAuth } from '../contexts/AuthContext'
import { useLanguage } from '../contexts/LanguageContext'
import { Eye, EyeOff, LogIn } from 'lucide-react'
import AuthShell from '../components/AuthShell'

export default function Login() {
  const { t } = useLanguage()
  const navigate = useNavigate()
  const { login, error, setError } = useAuth()
  const [form, setForm] = useState({ login: '', password: '' })
  const [showPassword, setShowPassword] = useState(false)
  const [busy, setBusy] = useState(false)

  // Prefill credentials handed off from the course landing registration
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('interno_prefill_login') || 'null')
      if (saved?.login) {
        setForm({ login: saved.login, password: saved.password || '' })
        localStorage.removeItem('interno_prefill_login')
      }
    } catch {}
  }, [])

  // login() is synchronous with Firestore and a request with the server
  // backend — await covers both.
  const handleSubmit = async (e) => {
    e.preventDefault()
    if (busy) return
    setBusy(true)
    try {
      await login(form.login, form.password)
    } finally {
      setBusy(false)
    }
  }

  const field = 'w-full h-12 px-4 bg-white border border-slate-300 rounded-xl text-base placeholder:text-slate-500 hover:border-slate-400'
  return (
    <AuthShell>
      <form onSubmit={handleSubmit} className="space-y-6">
        <div>
          <h1 className="display text-[2.625rem] lg:text-[3.25rem] text-slate-900"><span className="tape tape-deep">{t('login.heading')}</span></h1>
          <p className="text-sm text-slate-700 mt-6">{t('login.subtitle')}</p>
        </div>

        {error && <div role="alert" className="bg-red-50 border border-red-200 text-red-700 px-4 py-3 rounded-xl text-sm">{error}</div>}

        <div className="space-y-4">
          <label className="block">
            <span className="block text-sm font-medium text-slate-700 mb-1.5">{t('login.label_login')}</span>
            <input
              type="text" name="username" autoComplete="username" autoCapitalize="none" autoFocus
              value={form.login}
              onChange={(e) => { setForm({ ...form, login: e.target.value }); setError('') }}
              placeholder={t('login.placeholder_login')}
              className={field}
            />
          </label>
          <div>
            <label htmlFor="login-password" className="block text-sm font-medium text-slate-700 mb-1.5">{t('login.label_password')}</label>
            <div className="relative">
              <input
                id="login-password" name="password" autoComplete="current-password"
                type={showPassword ? 'text' : 'password'}
                value={form.password}
                onChange={(e) => { setForm({ ...form, password: e.target.value }); setError('') }}
                placeholder={t('login.placeholder_password')}
                className={`${field} pr-12`}
              />
              <button
                type="button"
                onClick={() => setShowPassword(!showPassword)}
                aria-label={t(showPassword ? 'login.hide_password' : 'login.show_password')}
                className="absolute right-1 top-1/2 -translate-y-1/2 p-3 text-slate-500 hover:text-slate-900"
              >
                {showPassword ? <EyeOff size={18} /> : <Eye size={18} />}
              </button>
            </div>
          </div>
        </div>

        <button type="submit" disabled={busy}
          className="w-full h-12 bg-lime-400 text-[#0a090d] rounded-xl font-bold hover:bg-lime-300 hover:-translate-y-0.5 transition flex items-center justify-center gap-2 disabled:opacity-60">
          <LogIn size={18} />
          {t('login.btn_submit')}
        </button>

        <div className="pt-5 border-t border-slate-200 space-y-2 text-sm text-slate-600">
          <p>
            {t('login.no_account')}{' '}
            <button type="button" onClick={() => navigate('/register')} className="text-blue-600 font-medium hover:text-blue-700">{t('login.register')}</button>
          </p>
          <p>
            {t('login.own_school')}{' '}
            <button type="button" onClick={() => navigate('/register-school')} className="text-blue-600 font-medium hover:text-blue-700">{t('login.create_school')}</button>
          </p>
        </div>
      </form>
    </AuthShell>
  )
}
