// Deal card: details, stage, contact, timeline (notes, calls, stage moves)
// and tasks. Opened from the board or a task, closed by the back button too
// (the deal id is in the URL — see pages/Crm.jsx).

import { useState, useEffect, useCallback, useRef } from 'react'
import {
  StickyNote, CheckSquare, Square,
  Trash2, CreditCard, Loader, Plus, User, GraduationCap, Copy, X, Paperclip, Download, FileText,
} from 'lucide-react'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { crm, watchCrm, sourceMeta, formatPhone, formatDateTime, bookingGaps } from '../../backend/crm'
import ActivityItem from './ActivityItem'
import { StudentSnapshot } from '../ClientCard'

const inputCls = 'w-full px-3 py-2 bg-white/70 border border-slate-200 rounded-xl text-sm focus:outline-none focus:ring-2 focus:ring-blue-500'

function tomorrowAt10() {
  const d = new Date()
  d.setDate(d.getDate() + 1)
  d.setHours(10, 0, 0, 0)
  // value for <input type="datetime-local"> in local time
  return new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

export default function LeadModal({ leadId, me, can, pipelines, allStages, staff, people, courses, fields = [], tags = [], reloadKey = 0, onClose, onOpenContact, onMove, onSale, onChanged }) {
  const [lead, setLead] = useState(null)
  const [activities, setActivities] = useState([])
  const [files, setFiles] = useState([])
  const [uploading, setUploading] = useState(false)
  const [tagInput, setTagInput] = useState('')
  const fileInput = useRef(null)
  const [missing, setMissing] = useState(false)
  const [draft, setDraft] = useState({ title: '', amount: '' })
  const [note, setNote] = useState('')
  const [posting, setPosting] = useState(false)
  const [taskForm, setTaskForm] = useState(null) // { text, dueAt, assigneeId }
  const [savingTask, setSavingTask] = useState(false)

  const load = useCallback(async () => {
    try {
      const [l, acts, fls] = await Promise.all([crm.lead(leadId), crm.activities(leadId), crm.files(leadId)])
      setLead(l)
      setActivities(acts)
      setFiles(fls)
      // A live reload must not overwrite the field being typed in
      const editing = document.activeElement?.dataset?.leadDraft
      setDraft(d => ({
        title: editing === 'title' ? d.title : (l.title || ''),
        amount: editing === 'amount' ? d.amount : (l.amount ? String(l.amount) : ''),
      }))
    } catch (err) {
      if (err.status === 404) setMissing(true)
      else toast(err.message, 'error')
    }
  }, [leadId])

  useEffect(() => { setLead(null); setMissing(false); load() }, [load])
  // A stage move confirmed in a dialog on the page (lost reason, won) → show it here
  useEffect(() => { if (reloadKey) load() }, [reloadKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // Other managers' notes, moves and tasks on this deal appear live
  const timer = useRef(null)
  useEffect(() => watchCrm(['crm_leads', 'crm_activities', 'crm_tasks', 'crm_files'], () => {
    clearTimeout(timer.current)
    timer.current = setTimeout(load, 300)
  }), [load])
  useEffect(() => () => clearTimeout(timer.current), [])

  const save = async (patch) => {
    try {
      const updated = await crm.updateLead(lead.id, patch)
      setLead(l => ({ ...l, ...updated, contact: l.contact, tasks: l.tasks }))
      onChanged()
    } catch (err) {
      toast(err.message, 'error')
      load()
    }
  }

  const saveDraftField = (field) => {
    const value = field === 'amount' ? Number(String(draft.amount).replace(/\s/g, '')) || 0 : draft.title.trim()
    if (value === (lead[field] ?? (field === 'amount' ? 0 : ''))) return
    save({ [field]: value })
  }

  const addNote = async () => {
    const body = note.trim()
    if (!body) return
    setPosting(true)
    try {
      await crm.addNote(lead.id, body)
      setNote('')
      await load()
      onChanged()
    } catch (err) {
      toast(err.message, 'error')
    }
    setPosting(false)
  }

  const addTask = async () => {
    if (!taskForm.text.trim() || savingTask) return
    setSavingTask(true)
    try {
      await crm.createTask({
        leadId: lead.id, text: taskForm.text.trim(),
        dueAt: new Date(taskForm.dueAt).toISOString(), assigneeId: taskForm.assigneeId || me,
      })
      setTaskForm(null)
      load()
    } catch (err) {
      toast(err.message, 'error')
    }
    setSavingTask(false)
  }

  const toggleTask = async (task) => {
    try {
      await crm.updateTask(task.id, { done: !task.doneAt })
      load()
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const remove = async () => {
    if (!window.confirm('Удалить сделку? Её можно будет восстановить только через базу.')) return
    try {
      await crm.deleteLead(lead.id)
      onChanged()
      onClose()
    } catch (err) {
      toast(err.message, 'error')
    }
  }

  const addTag = (raw) => {
    const t = raw.trim()
    setTagInput('')
    if (!t || lead.tags?.includes(t)) return
    save({ tags: [...(lead.tags || []), t] })
  }
  const removeTag = (t) => save({ tags: (lead.tags || []).filter(x => x !== t) })

  const saveField = (key, value) => {
    const current = lead.custom?.fields?.[key] ?? null
    if (JSON.stringify(current) === JSON.stringify(value === '' ? null : value)) return
    save({ fields: { [key]: value === '' ? null : value } })
  }

  const upload = async (list) => {
    setUploading(true)
    for (const file of list) {
      try { await crm.uploadFile(lead.id, file) } catch (err) { toast(`${file.name}: ${err.message}`, 'error') }
    }
    setUploading(false)
    if (fileInput.current) fileInput.current.value = ''
    load()
  }

  const removeFile = async (f) => {
    if (!window.confirm(`Удалить файл «${f.name}»?`)) return
    try { await crm.deleteFile(f.id); load() } catch (err) { toast(err.message, 'error') }
  }

  const copy = (text) => {
    navigator.clipboard?.writeText(text).then(() => toast('Скопировано', 'success', 1500)).catch(() => {})
  }

  const title = lead ? (lead.title || lead.contact?.name || 'Сделка') : 'Сделка'

  return (
    <Modal isOpen onClose={onClose} title={title} size="xl">
      {missing ? (
        <p className="text-sm text-slate-500 text-center py-10">Сделка не найдена, удалена или закрыта для вас.</p>
      ) : !lead ? (
        <div className="flex items-center justify-center py-16"><Loader size={22} className="animate-spin text-slate-400" /></div>
      ) : (
        renderBody()
      )}
    </Modal>
  )

  // Plain render functions, not nested components: a component defined
  // inside this one would remount on every keystroke and drop input focus.
  function renderBody() {
    const pipeline = pipelines.find(p => p.id === lead.pipelineId)
    const stage = allStages[lead.stageId]
    const src = sourceMeta(lead.source)
    const contact = lead.contact
    const gaps = bookingGaps(lead, stage)
    // Without the right to hand deals out a free deal can only be taken
    const owners = can.assign ? staff : staff.filter(e => e._docId === me || e._docId === lead.responsibleId)

    return (
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        {/* ── Left: deal ─────────────────────────────────────────── */}
        <div className="space-y-5 min-w-0">
          <div className="flex flex-wrap gap-1.5">
            {pipeline?.stages.map(s => {
              const active = s.id === lead.stageId
              return (
                <button key={s.id} disabled={!can.write} onClick={() => onMove(lead, s).then(moved => moved && load())}
                  className={`text-xs px-2.5 py-1.5 rounded-lg border transition-colors ${
                    active ? 'text-white border-transparent' : 'bg-white/60 border-slate-200 text-slate-600 hover:bg-white'
                  }`}
                  style={active ? { background: s.color || '#6366f1' } : undefined}>
                  {s.name}
                </button>
              )
            })}
          </div>
          {gaps.length > 0 && (
            <p className="text-sm text-orange-700 bg-orange-50 rounded-xl px-3 py-2">До «Успешно»: {gaps.join(', ')}</p>
          )}
          {stage?.kind === 'lost' && lead.lossReason && (
            <p className="text-sm text-red-600 bg-red-50 rounded-xl px-3 py-2">Причина отказа: {lead.lossReason}</p>
          )}

          <fieldset disabled={!can.write} className="space-y-5 min-w-0">
          <div className="grid grid-cols-2 gap-3">
            <label className="col-span-2 text-xs text-slate-500">Название
              <input data-lead-draft="title" className={inputCls + ' mt-1'} value={draft.title}
                onChange={e => setDraft(d => ({ ...d, title: e.target.value }))} onBlur={() => saveDraftField('title')} />
            </label>
            {can.seeMoney && <label className="text-xs text-slate-500">Сумма, сум
              <input data-lead-draft="amount" className={inputCls + ' mt-1'} inputMode="numeric" value={draft.amount}
                onChange={e => setDraft(d => ({ ...d, amount: e.target.value.replace(/[^\d\s]/g, '') }))}
                onBlur={() => saveDraftField('amount')} />
            </label>}
            <label className="text-xs text-slate-500">Ответственный
              <select className={inputCls + ' mt-1'} value={lead.responsibleId || ''}
                onChange={e => save({ responsibleId: e.target.value || null })}>
                {(can.assign || !lead.responsibleId) && <option value="">Не назначен</option>}
                {owners.map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
              </select>
            </label>
            <label className="col-span-2 text-xs text-slate-500">Курс
              <select className={inputCls + ' mt-1'} value={lead.courseId || ''}
                onChange={e => save({ courseId: e.target.value || null })}>
                <option value="">Не выбран</option>
                {courses.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </label>
          </div>

          {/* Tags */}
          <div className="flex flex-wrap items-center gap-1.5">
            {(lead.tags || []).map(t => (
              <span key={t} className="flex items-center gap-1 text-xs bg-slate-100 text-slate-700 rounded-full pl-2.5 pr-1.5 py-1">
                {t} <button onClick={() => removeTag(t)} aria-label="Убрать тег" className="p-1 -m-1 text-slate-400 hover:text-slate-700"><X size={12} /></button>
              </span>
            ))}
            <input value={tagInput} onChange={e => setTagInput(e.target.value)} list="crm-tag-suggestions"
              onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addTag(tagInput) } }}
              onBlur={() => tagInput.trim() && addTag(tagInput)}
              placeholder="+ тег" className="text-xs bg-transparent border-b border-dashed border-slate-300 focus:border-blue-500 focus:outline-none py-1 w-24" />
            <datalist id="crm-tag-suggestions">{tags.map(t => <option key={t.name} value={t.name} />)}</datalist>
          </div>

          {/* The school's own fields */}
          {fields.length > 0 && (
            <div className="grid grid-cols-2 gap-3">
              {fields.map(renderField)}
            </div>
          )}
          </fieldset>

          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
            <span className={`font-medium rounded-full px-2 py-0.5 ${src.color}`}>{src.label}</span>
            <span>создана {formatDateTime(lead.createdAt)}</span>
            {lead.firstResponseAt && !lead.createdBy && (
              <span>· первый ответ через {Math.max(0, Math.round((Date.parse(lead.firstResponseAt) - Date.parse(lead.createdAt)) / 60000))} мин</span>
            )}
          </div>

          {/* Contact */}
          <div className="rounded-2xl bg-white/60 border border-slate-100 p-4 space-y-2">
            <div className="flex items-center gap-2">
              <User size={16} className="text-slate-400" />
              {contact && onOpenContact ? (
                <button onClick={() => onOpenContact(contact.id)} className="text-sm font-semibold text-slate-800 hover:text-blue-700 hover:underline">
                  {contact.name || 'Без имени'}
                </button>
              ) : (
                <p className="text-sm font-semibold text-slate-800">{contact?.name || 'Контакт не указан'}</p>
              )}
              {(lead.studentId || contact?.studentId) && (
                <span className="ml-auto flex items-center gap-1 text-[11px] font-medium text-emerald-700 bg-emerald-50 rounded-full px-2 py-0.5">
                  <GraduationCap size={12} /> Ученик
                </span>
              )}
            </div>
            {contact?.phones?.map(p => (
              <div key={p} className="flex items-center gap-2 text-sm">
                <a href={`tel:+${p}`} className="text-blue-600 hover:underline">{formatPhone(p)}</a>
                <button onClick={() => copy(`+${p}`)} title="Скопировать" aria-label="Скопировать" className="p-1.5 -m-1.5 text-slate-400 hover:text-slate-600"><Copy size={13} /></button>
              </div>
            ))}
            {contact?.instagram && <p className="text-sm text-slate-600">Instagram: {contact.instagram}</p>}
            {contact?.telegramUsername && <p className="text-sm text-slate-600">Telegram: @{contact.telegramUsername}</p>}
          </div>

          {/* The same person as a student: payments, debt, attendance, full profile */}
          <StudentSnapshot studentId={lead.studentId || contact?.studentId} phones={contact?.phones} />

          {/* Tasks */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-semibold text-slate-800">Задачи</p>
              {!taskForm && can.write && (
                <button onClick={() => setTaskForm({ text: '', dueAt: tomorrowAt10(), assigneeId: lead.responsibleId || me })}
                  className="text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1"><Plus size={14} /> Задача</button>
              )}
            </div>
            {taskForm && (
              <div className="rounded-xl border border-blue-200 bg-blue-50/50 p-3 space-y-2">
                <input autoFocus className={inputCls} placeholder="Например: перезвонить и пригласить на пробный урок"
                  value={taskForm.text} onChange={e => setTaskForm(f => ({ ...f, text: e.target.value }))}
                  onKeyDown={e => e.key === 'Enter' && addTask()} disabled={savingTask} />
                <div className="flex flex-wrap gap-2">
                  <input type="datetime-local" className={inputCls + ' flex-1 min-w-[180px]'} value={taskForm.dueAt}
                    onChange={e => setTaskForm(f => ({ ...f, dueAt: e.target.value }))} />
                  <select className={inputCls + ' flex-1 min-w-[150px]'} value={taskForm.assigneeId || ''}
                    onChange={e => setTaskForm(f => ({ ...f, assigneeId: e.target.value }))}>
                    {staff.map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
                  </select>
                </div>
                <div className="flex justify-end gap-2">
                  <button onClick={() => setTaskForm(null)} className="px-3 py-1.5 text-xs rounded-lg text-slate-600 hover:bg-white">Отмена</button>
                  <button onClick={addTask} disabled={savingTask || !taskForm.text.trim()}
                    className="px-3 py-1.5 text-xs rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40">Добавить</button>
                </div>
              </div>
            )}
            {lead.tasks?.length === 0 && !taskForm && <p className="text-xs text-slate-400">Задач нет</p>}
            {lead.tasks?.map(t => {
              const overdue = !t.doneAt && Date.parse(t.dueAt) < Date.now()
              return (
                <div key={t.id} className="flex items-start gap-2 text-sm">
                  <button onClick={() => toggleTask(t)} aria-label={t.doneAt ? 'Вернуть в работу' : 'Отметить выполненной'} className="p-1.5 -mx-1.5 -mb-1.5 -mt-1 text-slate-400 hover:text-blue-600">
                    {t.doneAt ? <CheckSquare size={16} className="text-emerald-500" /> : <Square size={16} />}
                  </button>
                  <div className="flex-1 min-w-0">
                    <p className={t.doneAt ? 'line-through text-slate-400' : 'text-slate-700'}>{t.text}</p>
                    <p className={`text-xs ${overdue ? 'text-red-600 font-medium' : 'text-slate-400'}`}>
                      {formatDateTime(t.dueAt)} · {people[t.assigneeId]?.name || '—'}{overdue ? ' · просрочена' : ''}
                    </p>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Files */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <p className="text-sm font-semibold text-slate-800">Файлы</p>
              {can.write && (
                <button onClick={() => fileInput.current?.click()} disabled={uploading}
                  className="text-xs text-blue-600 hover:text-blue-700 flex items-center gap-1 disabled:opacity-50">
                  {uploading ? <Loader size={14} className="animate-spin" /> : <Paperclip size={14} />} Прикрепить
                </button>
              )}
              <input ref={fileInput} type="file" multiple hidden onChange={e => upload([...e.target.files])} />
            </div>
            {files.length === 0 && <p className="text-xs text-slate-400">Файлов нет (до 25 МБ каждый)</p>}
            {files.map(f => (
              <div key={f.id} className="flex items-center gap-2 text-sm">
                <FileText size={15} className="text-slate-400 flex-shrink-0" />
                <button onClick={() => crm.downloadFile(f).catch(err => toast(err.message, 'error'))}
                  className="flex-1 min-w-0 text-left truncate text-blue-600 hover:underline">{f.name}</button>
                <span className="text-xs text-slate-400 flex-shrink-0">{f.size > 1048576 ? `${(f.size / 1048576).toFixed(1)} МБ` : `${Math.max(1, Math.round(f.size / 1024))} КБ`}</span>
                <button onClick={() => crm.downloadFile(f).catch(err => toast(err.message, 'error'))} aria-label="Скачать" className="p-1.5 -m-1 text-slate-400 hover:text-slate-700 flex-shrink-0"><Download size={14} /></button>
                {(can.delete || (can.write && f.uploadedBy === me)) && (
                  <button onClick={() => removeFile(f)} aria-label="Удалить файл" className="p-1.5 -m-1 text-slate-400 hover:text-red-600 flex-shrink-0"><Trash2 size={14} /></button>
                )}
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-100">
            {can.write && (
              <button onClick={() => onSale({ ...lead })}
                className="flex items-center gap-2 px-4 py-2 rounded-xl text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700">
                <CreditCard size={16} /> Оформить оплату
              </button>
            )}
            {can.delete && (
              <button onClick={remove} className="flex items-center gap-2 px-3 py-2 rounded-xl text-sm text-red-600 hover:bg-red-50 ml-auto">
                <Trash2 size={15} /> Удалить
              </button>
            )}
          </div>
        </div>

        {/* ── Right: timeline ────────────────────────────────────── */}
        <div className="space-y-3 min-w-0">
          {can.write && <div className="rounded-2xl bg-white/60 border border-slate-100 p-3 space-y-2">
            <textarea value={note} onChange={e => setNote(e.target.value)} rows={3} maxLength={5000}
              placeholder="Примечание: о чём договорились, что важно клиенту…"
              className="w-full px-3 py-2 bg-white border border-slate-200 rounded-xl text-sm resize-y focus:outline-none focus:ring-2 focus:ring-blue-500" />
            <div className="flex gap-2 justify-end">
              <button onClick={addNote} disabled={posting || !note.trim()}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-40">
                <StickyNote size={14} /> Примечание
              </button>
            </div>
          </div>}
          {/* own scroll only beside the deal on wide screens — on phones the sheet scrolls */}
          <div className="space-y-3 lg:max-h-[55vh] lg:overflow-y-auto lg:pr-1">
            {activities.length === 0 && <p className="text-xs text-slate-400">Пока пусто. Звонки появятся здесь сами</p>}
            {activities.map(renderActivity)}
          </div>
        </div>
      </div>
    )
  }

  // One input per custom field; text-like ones save on blur. The key includes
  // the saved value, so a change made by someone else re-renders the input.
  function renderField(f) {
    const value = lead.custom?.fields?.[f.key]
    const k = `${f.key}:${JSON.stringify(value ?? null)}`
    const wide = f.type === 'textarea' || f.type === 'multiselect'
    let input
    if (f.type === 'select') {
      input = (
        <select key={k} className={inputCls + ' mt-1'} defaultValue={value ?? ''} onChange={e => saveField(f.key, e.target.value)}>
          <option value="">—</option>
          {f.options.map(o => <option key={o} value={o}>{o}</option>)}
        </select>
      )
    } else if (f.type === 'multiselect') {
      const chosen = Array.isArray(value) ? value : []
      input = (
        <div className="flex flex-wrap gap-1.5 mt-1">
          {f.options.map(o => {
            const on = chosen.includes(o)
            return (
              <button key={o} onClick={() => saveField(f.key, on ? chosen.filter(x => x !== o) : [...chosen, o])}
                className={`text-xs px-2.5 py-1 rounded-lg border ${on ? 'bg-blue-600 text-white border-transparent' : 'bg-white/60 border-slate-200 text-slate-600'}`}>{o}</button>
            )
          })}
        </div>
      )
    } else if (f.type === 'checkbox') {
      input = (
        <input key={k} type="checkbox" className="mt-2 block" defaultChecked={!!value} onChange={e => saveField(f.key, e.target.checked || null)} />
      )
    } else if (f.type === 'textarea') {
      input = <textarea key={k} rows={2} className={inputCls + ' mt-1'} defaultValue={value ?? ''} data-lead-draft={f.key} onBlur={e => saveField(f.key, e.target.value.trim())} />
    } else {
      const type = { number: 'text', date: 'date', url: 'url' }[f.type] || 'text'
      input = (
        <input key={k} type={type} inputMode={f.type === 'number' ? 'decimal' : undefined} className={inputCls + ' mt-1'}
          defaultValue={value ?? ''} data-lead-draft={f.key} onBlur={e => saveField(f.key, e.target.value.trim())} />
      )
    }
    return (
      <label key={f.id} className={`text-xs text-slate-500 ${wide ? 'col-span-2' : ''}`}>
        {f.label}
        {f.type === 'url' && value && <a href={value} target="_blank" rel="noreferrer" className="ml-1 text-blue-600">открыть</a>}
        {input}
      </label>
    )
  }

  function renderActivity(a) {
    return <ActivityItem key={a.id} a={a} allStages={allStages} people={people} />
  }
}
