import { useState, useEffect, useCallback } from 'react'
import { Loader, Plus, Pencil, Trash2, Wifi, Download, Copy, ChevronDown, Fingerprint } from 'lucide-react'
import { api } from '../../backend/api'
import { useData } from '../../contexts/DataContext'
import { todayISO, isoDaysFromNow } from '../../utils/dates'
import { ago } from '../../utils/timeclock'
import Modal from '../Modal'
import { toast } from '../Toaster'

// The school's face terminals: how to point each one at the server, whether
// it is sending, and (optionally) the address the server reaches it at.

const inputCls = 'w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm'
const copy = (text) => navigator.clipboard?.writeText(text).then(() => toast('Скопировано', 'success'))

function CopyField({ label, value }) {
  return (
    <div className="flex items-center gap-2 text-xs">
      <span className="text-slate-500 w-24 shrink-0">{label}</span>
      <code className="flex-1 min-w-0 truncate bg-slate-100 rounded-lg px-2 py-1 text-slate-800">{value}</code>
      <button onClick={() => copy(value)} aria-label={`Скопировать: ${label}`} className="p-1.5 text-slate-400 hover:text-blue-600 hover:bg-blue-50 rounded-lg"><Copy size={14} /></button>
    </div>
  )
}

function DeviceForm({ device, onClose, onSaved }) {
  const { branches, getBranchNames } = useData()
  const names = getBranchNames?.() || {}
  const [form, setForm] = useState({
    name: device?.name || 'Терминал на входе', branch: device?.branch || '',
    address: device?.address?.replace(/^http:\/\//, '') || '', username: device?.username || 'admin', password: '',
  })
  const [saving, setSaving] = useState(false)
  const set = (k, v) => setForm(f => ({ ...f, [k]: v }))

  const save = async () => {
    setSaving(true)
    try {
      const body = { ...form }
      if (!body.password) delete body.password
      const saved = device
        ? await api(`/api/timeclock/devices/${device.id}`, { method: 'PATCH', body })
        : await api('/api/timeclock/devices', { method: 'POST', body })
      onSaved(saved)
    } catch (e) { toast(e.message, 'error') }
    setSaving(false)
  }

  return (
    <Modal isOpen onClose={onClose} title={device ? 'Терминал' : 'Новый терминал'}>
      <div className="space-y-3">
        <label className="block text-sm"><span className="text-slate-600">Название</span>
          <input value={form.name} onChange={e => set('name', e.target.value)} className={`${inputCls} mt-1`} /></label>
        {branches?.length > 0 && (
          <label className="block text-sm"><span className="text-slate-600">Филиал</span>
            <select value={form.branch} onChange={e => set('branch', e.target.value)} className={`${inputCls} mt-1`}>
              <option value="">—</option>
              {branches.map(b => <option key={b.id} value={b.id}>{names[b.id] || b.name}</option>)}
            </select></label>
        )}
        <div className="rounded-xl bg-slate-50 p-3 space-y-3">
          <p className="text-xs text-slate-500">
            Необязательно. Чтобы добавлять сотрудников и их лица на терминал прямо из приложения, серверу нужен доступ к терминалу:
            в роутере офиса пробросьте внешний порт (например 8343) на IP терминала, порт 80. Ниже — внешний IP офиса и этот порт.
          </p>
          <label className="block text-sm"><span className="text-slate-600">Адрес терминала из интернета</span>
            <input value={form.address} onChange={e => set('address', e.target.value)} placeholder="85.10.20.30:8343" className={`${inputCls} mt-1`} /></label>
          <div className="grid grid-cols-2 gap-2">
            <label className="block text-sm"><span className="text-slate-600">Логин</span>
              <input value={form.username} onChange={e => set('username', e.target.value)} autoComplete="off" className={`${inputCls} mt-1`} /></label>
            <label className="block text-sm"><span className="text-slate-600">Пароль</span>
              <input type="password" value={form.password} onChange={e => set('password', e.target.value)} autoComplete="new-password"
                placeholder={device?.hasPassword ? 'не менять' : ''} className={`${inputCls} mt-1`} /></label>
          </div>
        </div>
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onClose} className="px-4 py-2 text-sm text-slate-600 hover:bg-slate-100 rounded-xl">Отмена</button>
          <button onClick={save} disabled={saving || !form.name.trim()}
            className="px-4 py-2 bg-blue-600 text-white rounded-xl text-sm font-medium disabled:opacity-50 flex items-center gap-1.5">
            {saving && <Loader size={16} className="animate-spin" />} Сохранить
          </button>
        </div>
      </div>
    </Modal>
  )
}

function Setup({ device }) {
  const [open, setOpen] = useState(!device.lastSeenAt)
  return (
    <div className="border-t border-slate-100 pt-3">
      <button onClick={() => setOpen(v => !v)} className="text-sm font-medium text-blue-600 flex items-center gap-1">
        Как настроить терминал <ChevronDown size={16} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="mt-3 space-y-3 text-sm text-slate-600">
          <ol className="list-decimal pl-5 space-y-2">
            <li>Откройте веб-интерфейс терминала: в браузере компьютера в той же сети введите IP терминала
              (виден на самом терминале: Меню → Связь / Comm.). Войдите как <b>admin</b>.</li>
            <li><b>Время:</b> Настройка → Система → Время — часовой пояс <b>UTC+05:00</b> (Ташкент), включите NTP. От этого зависят опоздания.</li>
            <li><b>Сеть:</b> у терминала должен быть интернет (кабель LAN или Wi-Fi) — шлюз и DNS, например 8.8.8.8.</li>
            <li><b>Отправка событий:</b> Настройка → Сеть → Расширенные → <b>HTTP Listening</b> (на некоторых прошивках
              «Событие → Сервер тревог / HTTP Host»). Включите и заполните:
              <div className="mt-2 space-y-1.5">
                <CopyField label="IP / домен" value={device.push.host} />
                <CopyField label="URL" value={device.push.path} />
                <CopyField label="Порт" value="443" />
                <CopyField label="Протокол" value="HTTPS" />
              </div>
              <p className="text-xs text-slate-400 mt-1">Если в списке протоколов нет HTTPS — выберите HTTP и порт 80.</p>
            </li>
            <li>Сохраните и пройдите перед терминалом: в течение минуты здесь появится «последнее событие».</li>
          </ol>
          <p className="text-xs text-slate-500">
            Сотрудников на терминал добавляет приложение (вкладка «Сотрудники»), если указан адрес терминала.
            Иначе добавьте их на самом терминале: Пользователи → Добавить, в поле <b>ID сотрудника</b> — номер из вкладки «Сотрудники».
          </p>
        </div>
      )}
    </div>
  )
}

function DeviceCard({ device, onEdit, onDeleted, onUpdated }) {
  const [busy, setBusy] = useState('')
  const [pull, setPull] = useState(null) // { from, to }
  const alive = device.lastSeenAt && Date.now() - new Date(device.lastSeenAt).getTime() < 24 * 3600_000

  const check = async () => {
    setBusy('check')
    try {
      const r = await api(`/api/timeclock/devices/${device.id}/check`, { method: 'POST' })
      toast(`Связь есть: ${r.info.model || 'терминал'}${r.info.serial ? `, S/N ${r.info.serial}` : ''}`, 'success')
      onUpdated(r.device)
    } catch (e) { toast(e.message, 'error', 8000) }
    setBusy('')
  }
  const runPull = async () => {
    setBusy('pull')
    try {
      const r = await api(`/api/timeclock/devices/${device.id}/pull`, { method: 'POST', body: pull })
      toast(`Найдено проходов: ${r.found}, новых: ${r.added}`, 'success')
      setPull(null)
    } catch (e) { toast(e.message, 'error', 8000) }
    setBusy('')
  }
  const remove = async () => {
    if (!confirm(`Удалить «${device.name}»? Терминал перестанет присылать отметки сюда. Уже полученные отметки останутся.`)) return
    try { await api(`/api/timeclock/devices/${device.id}`, { method: 'DELETE' }); onDeleted() } catch (e) { toast(e.message, 'error') }
  }

  return (
    <div className="glass-card rounded-2xl p-4 space-y-3">
      <div className="flex items-start gap-3">
        <div className={`p-2.5 rounded-xl ${alive ? 'bg-emerald-50 text-emerald-600' : 'bg-slate-100 text-slate-400'}`}><Fingerprint size={20} /></div>
        <div className="min-w-0 flex-1">
          <p className="font-semibold text-slate-800">{device.name}</p>
          <p className="text-xs text-slate-400">
            {[device.model, device.serial && `S/N ${device.serial}`].filter(Boolean).join(' · ') || 'Hikvision Face ID'}
          </p>
          <p className="text-xs mt-1 text-slate-500">
            Сигнал: <span className={alive ? 'text-emerald-600' : 'text-slate-500'}>{ago(device.lastSeenAt)}</span>
            {' · '}последний проход: {ago(device.lastEventAt)}
          </p>
          {device.address && (
            <p className="text-xs text-slate-500">Сервер подключается: {device.address.replace(/^http:\/\//, '')}
              {device.lastError ? <span className="text-red-600"> — {device.lastError}</span> : device.pulledUntil && <span className="text-emerald-600"> — работает</span>}
            </p>
          )}
        </div>
        <button onClick={onEdit} aria-label="Изменить" className="p-2 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg"><Pencil size={16} /></button>
        <button onClick={remove} aria-label="Удалить" className="p-2 text-slate-400 hover:text-red-600 hover:bg-red-50 rounded-lg"><Trash2 size={16} /></button>
      </div>

      {device.address && (
        <div className="flex flex-wrap gap-2">
          <button onClick={check} disabled={!!busy} className="px-3 py-1.5 text-sm border border-slate-200 bg-white rounded-xl hover:bg-slate-50 flex items-center gap-1.5 disabled:opacity-50">
            {busy === 'check' ? <Loader size={14} className="animate-spin" /> : <Wifi size={14} />} Проверить связь
          </button>
          <button onClick={() => setPull(p => (p ? null : { from: isoDaysFromNow(-7), to: todayISO() }))} disabled={!!busy}
            className="px-3 py-1.5 text-sm border border-slate-200 bg-white rounded-xl hover:bg-slate-50 flex items-center gap-1.5 disabled:opacity-50">
            <Download size={14} /> Загрузить журнал с терминала
          </button>
        </div>
      )}
      {pull && (
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <input type="date" value={pull.from} max={pull.to} onChange={e => setPull(p => ({ ...p, from: e.target.value }))} className="px-2 py-1.5 border border-slate-200 rounded-lg" />
          <span className="text-slate-400">—</span>
          <input type="date" value={pull.to} max={todayISO()} onChange={e => setPull(p => ({ ...p, to: e.target.value }))} className="px-2 py-1.5 border border-slate-200 rounded-lg" />
          <button onClick={runPull} disabled={!!busy} className="px-3 py-1.5 bg-blue-600 text-white rounded-lg flex items-center gap-1.5 disabled:opacity-50">
            {busy === 'pull' && <Loader size={14} className="animate-spin" />} Загрузить
          </button>
        </div>
      )}

      <Setup device={device} />
    </div>
  )
}

export default function DevicesView() {
  const [devices, setDevices] = useState(null)
  const [editing, setEditing] = useState(null) // device | 'new'

  const load = useCallback(async () => {
    try { setDevices((await api('/api/timeclock/devices')).devices) } catch (e) { toast(e.message, 'error'); setDevices([]) }
  }, [])
  useEffect(() => { load() }, [load])

  if (!devices) return <div className="flex justify-center py-16"><Loader size={24} className="animate-spin text-slate-400" /></div>

  return (
    <div className="space-y-4">
      {devices.map(d => (
        <DeviceCard key={d.id} device={d} onEdit={() => setEditing(d)} onDeleted={load}
          onUpdated={(nd) => setDevices(list => list.map(x => (x.id === nd.id ? nd : x)))} />
      ))}
      {!devices.length && (
        <div className="glass-card rounded-2xl p-6 text-sm text-slate-600">
          <p className="font-semibold text-slate-800 mb-1">Подключите терминал Face ID</p>
          Добавьте терминал — приложение выдаст адрес, на который он будет присылать каждый проход сотрудника.
          Подходят терминалы Hikvision серий DS-K1T (например DS-K1T343EWX).
        </div>
      )}
      <button onClick={() => setEditing('new')}
        className="bg-blue-600 text-white px-4 py-2 rounded-xl text-sm font-medium hover:bg-blue-700 flex items-center gap-2">
        <Plus size={16} /> Добавить терминал
      </button>

      {editing && (
        <DeviceForm device={editing === 'new' ? null : editing} onClose={() => setEditing(null)}
          onSaved={() => { setEditing(null); load() }} />
      )}
    </div>
  )
}
