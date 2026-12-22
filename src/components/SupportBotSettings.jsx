// «Интеграции → Бот поддержки»: connect the bot, the staff group and the
// student groups. Settings live on the server (/api/support/settings); the
// token is only ever sent there, never shown again.
import { useCallback, useEffect, useState } from 'react'
import { LifeBuoy, RefreshCw, CheckCircle, Plug, Users, Unplug } from 'lucide-react'
import { api } from '../backend/api'
import { toast } from './Toaster'

const linkBtn = 'inline-flex items-center gap-1.5 px-4 py-2 bg-blue-50 text-blue-600 border border-blue-200 rounded-xl text-sm font-medium hover:bg-blue-100'

export default function SupportBotSettings() {
  const [state, setState] = useState(null)
  const [error, setError] = useState('')
  const [token, setToken] = useState('')
  const [busy, setBusy] = useState(false)

  const load = useCallback(() => api('/api/support/settings')
    .then(s => { setState(s); setError('') })
    .catch(e => setError(e.message)), [])

  // Groups are connected over in Telegram: refresh when the person comes back
  useEffect(() => {
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [load])

  const send = async (options, done) => {
    setBusy(true)
    try {
      setState(await api('/api/support/settings', options))
      setToken('')
      toast.success(done)
    } catch (e) {
      toast.error(e.message)
    }
    setBusy(false)
  }
  const connect = () => send({ method: 'PUT', body: { botToken: token } }, 'Бот поддержки подключён')
  const disconnect = () => {
    if (confirm('Отключить бота поддержки? Студенты не смогут писать через него. Переписка сохранится.')) {
      send({ method: 'DELETE' }, 'Бот поддержки отключён')
    }
  }

  const bot = state?.connected ? `https://t.me/${state.botUsername}` : ''

  return (
    <div className="glass rounded-2xl overflow-hidden">
      <div className="bg-gradient-to-r from-teal-500 to-emerald-500 p-5 flex items-center gap-3">
        <div className="w-12 h-12 bg-white/20 rounded-xl flex items-center justify-center backdrop-blur-sm">
          <LifeBuoy size={24} className="text-white" />
        </div>
        <div>
          <h3 className="text-lg font-bold text-white">Бот поддержки</h3>
          <p className="text-white/80 text-sm">Студенты пишут боту в личку, сотрудники отвечают из группы в Telegram</p>
        </div>
      </div>

      <div className="p-5 space-y-5">
        {!state && (error
          ? <p className="text-sm text-red-500">{error}</p>
          : <RefreshCw size={20} className="animate-spin text-slate-400" />)}

        {state && !state.connected && (
          <div>
            <label htmlFor="support-bot-token" className="block text-sm font-medium text-slate-700 mb-1.5">Токен бота поддержки (от @BotFather)</label>
            <div className="flex flex-col sm:flex-row gap-2">
              <input id="support-bot-token" type="password" autoComplete="off" value={token} onChange={e => setToken(e.target.value)}
                placeholder="123456789:AABBccDDeeFFggHH"
                className="flex-1 px-4 py-2.5 bg-white border border-slate-200 rounded-xl text-sm font-mono focus:outline-none focus:ring-2 focus:ring-blue-500" />
              <button onClick={connect} disabled={busy || !token.trim()}
                className="px-5 py-2.5 bg-blue-600 text-white rounded-xl text-sm font-medium hover:bg-blue-700 disabled:opacity-50 flex items-center justify-center gap-1.5">
                <Plug size={14} /> {busy ? 'Подключение...' : 'Подключить'}
              </button>
            </div>
            <p className="text-xs text-slate-400 mt-1.5">Создайте для поддержки отдельного бота. Токен основного бота школы не подойдёт.</p>
          </div>
        )}

        {state?.connected && (
          <>
            <div className="flex items-center justify-between gap-3 flex-wrap">
              <p className="flex items-center gap-2 text-sm text-emerald-600">
                <CheckCircle size={14} /> Бот: <a href={bot} target="_blank" rel="noopener noreferrer" className="font-semibold hover:underline">@{state.botUsername}</a>
              </p>
              <button onClick={disconnect} disabled={busy} className="flex items-center gap-1.5 text-sm text-slate-500 hover:text-red-600 disabled:opacity-50">
                <Unplug size={14} /> Отключить
              </button>
            </div>

            <div>
              <h4 className="text-sm font-medium text-slate-700 mb-1.5">Группа сотрудников</h4>
              {state.staffChat
                ? <p className="mb-2 flex items-center gap-2 text-sm text-emerald-600"><CheckCircle size={14} /> {state.staffChat.title}</p>
                : <p className="mb-2 text-sm text-amber-600">Не подключена: пока отвечать студентам некому</p>}
              <a href={`${bot}?startgroup=staff_${state.connectCode}&admin=manage_topics`} target="_blank" rel="noopener noreferrer" className={linkBtn}>
                <Plug size={14} /> {state.staffChat ? 'Сменить группу' : 'Подключить группу сотрудников'}
              </a>
              <p className="text-xs text-slate-400 mt-1.5">
                Сначала включите в группе «Темы». Боту нужны права администратора с «Управлением темами».
                Если бот уже в группе, отправьте туда <code className="font-mono break-all">/connect {state.connectCode}</code>
              </p>
            </div>

            <div>
              <h4 className="text-sm font-medium text-slate-700 mb-1.5">Группы студентов: {state.groups.length}</h4>
              {state.groups.length > 0 && <p className="mb-2 text-sm text-slate-500">{state.groups.join(', ')}</p>}
              <a href={`${bot}?startgroup=help`} target="_blank" rel="noopener noreferrer" className={linkBtn}>
                <Users size={14} /> Добавить в группу студентов
              </a>
              <p className="text-xs text-slate-400 mt-1.5">
                Права администратора там не нужны. На команду /help бот ответит кнопкой перехода в личный чат.
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  )
}
