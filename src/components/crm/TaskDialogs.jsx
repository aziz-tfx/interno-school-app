// Setting a task: quick texts and times, so the usual case is two taps.
// NextTaskDialog closes a task and asks what comes next, in one step.

import { useState } from 'react'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { crm, toInputTime, taskText } from '../../backend/crm'
import { tr as t } from '../../i18n'
import { inputCls, primaryBtn } from './common'

const at = (days, hour) => { const d = new Date(); d.setDate(d.getDate() + days); d.setHours(hour, 0, 0, 0); return d }
export const quickTimes = () => [
  ['1h', new Date(Date.now() + 3600_000)],
  ...(new Date().getHours() < 17 ? [['evening', at(0, 18)]] : []),
  ['tomorrow', at(1, 10)],
  ['3d', at(3, 10)],
  ['week', at(7, 10)],
]
const QUICK_TEXTS = ['call', 'program', 'lesson', 'payment']
export const chip = (on) => `px-2.5 py-1.5 rounded-lg text-xs border transition-colors ${on ? 'bg-blue-600 text-white border-transparent' : 'bg-white/70 border-slate-200 text-slate-600 hover:bg-white'}`

export const emptyTask = (assigneeId) => ({ text: '', dueAt: toInputTime(at(1, 10)), assigneeId: assigneeId || '' })
export const taskReady = (f) => !!f.text.trim() && !Number.isNaN(Date.parse(f.dueAt))
export const taskBody = (f) => ({ text: f.text.trim(), dueAt: new Date(f.dueAt).toISOString(), assigneeId: f.assigneeId || undefined })

/** Controlled: `value` is { text, dueAt, assigneeId }. */
export function TaskFields({ value, onChange, staff, autoFocus = true, onEnter }) {
  const set = (patch) => onChange({ ...value, ...patch })
  return (
    <div className="space-y-2.5">
      <input autoFocus={autoFocus} className={inputCls} maxLength={2000} aria-label={t('crm.task.text')} placeholder={t('crm.task.placeholder')}
        value={value.text} onChange={e => set({ text: e.target.value })} onKeyDown={e => e.key === 'Enter' && onEnter?.()} />
      <div className="flex flex-wrap gap-1.5">
        {QUICK_TEXTS.map(k => {
          const text = t(`crm.task.quick.${k}`)
          return <button key={k} type="button" onClick={() => set({ text })} className={chip(value.text === text)}>{text}</button>
        })}
      </div>
      <div className="flex flex-wrap gap-1.5">
        {quickTimes().map(([k, d]) => (
          <button key={k} type="button" onClick={() => set({ dueAt: toInputTime(d) })} className={chip(value.dueAt === toInputTime(d))}>{t(`crm.task.when.${k}`)}</button>
        ))}
      </div>
      <div className="flex flex-wrap gap-2">
        <input type="datetime-local" className={inputCls + ' flex-1 min-w-[180px]'} aria-label={t('crm.task.due')} value={value.dueAt} onChange={e => set({ dueAt: e.target.value })} />
        <select className={inputCls + ' flex-1 min-w-[150px]'} aria-label={t('crm.task.assignee')} value={value.assigneeId} onChange={e => set({ assigneeId: e.target.value })}>
          {!staff.some(e => e._docId === value.assigneeId) && <option value={value.assigneeId}>{t('crm.task.me')}</option>}
          {staff.map(e => <option key={e._docId} value={e._docId}>{e.name}</option>)}
        </select>
      </div>
    </div>
  )
}

/**
 * @param leadId      the deal the next task is for
 * @param task        the task being closed; without it, just sets a task
 * @param required    the deal may not be left without a task
 * @param onCloseDeal offered instead of a next task (optional)
 */
export function NextTaskDialog({ leadId, name, task, required = false, me, assigneeId, staff, onClose, onDone, onCloseDeal }) {
  const [form, setForm] = useState(() => emptyTask(assigneeId || me))
  const [result, setResult] = useState('')
  const [busy, setBusy] = useState(false)

  const submit = async (withNext) => {
    if (busy || (withNext && !taskReady(form))) return
    setBusy(true)
    try {
      if (task) await crm.updateTask(task.id, { done: true, ...(result.trim() && { result: result.trim() }), ...(withNext && { next: taskBody(form) }) })
      else await crm.createTask({ leadId, ...taskBody(form) })
      toast(t(task ? 'crm.task.closed' : 'crm.task.created'), 'success', 2000)
      onDone()
    } catch (err) {
      toast(err.message, 'error')
      setBusy(false)
    }
  }

  return (
    <Modal isOpen closeOnEscape onClose={onClose} title={t(task ? 'crm.task.next_title' : 'crm.task.new_title')} size="sm">
      <div className="space-y-4">
        {task && (
          <div className="space-y-2">
            <p className="text-sm text-slate-600">{name ? `${name}: ` : ''}<span className="line-through text-slate-400">{taskText(task.text)}</span></p>
            <input className={inputCls} value={result} maxLength={2000} onChange={e => setResult(e.target.value)} aria-label={t('crm.task.result')} placeholder={t('crm.task.result')} />
          </div>
        )}
        {!task && name && <p className="text-sm text-slate-600">{name}</p>}
        <div className="space-y-2">
          {task && <p className="text-sm font-semibold text-slate-800">{t('crm.task.whats_next')}</p>}
          <TaskFields value={form} onChange={setForm} staff={staff} autoFocus={!task} onEnter={() => submit(true)} />
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          {task && !required && (
            <button type="button" disabled={busy} onClick={() => submit(false)} className="px-3 py-2 rounded-xl text-sm text-slate-600 hover:bg-slate-100 mr-auto">{t('crm.task.without_next')}</button>
          )}
          {task && required && onCloseDeal && (
            <button type="button" disabled={busy} onClick={onCloseDeal} className="px-3 py-2 rounded-xl text-sm text-red-600 hover:bg-red-50 mr-auto">{t('crm.task.close_deal')}</button>
          )}
          <button type="button" disabled={busy || !taskReady(form)} onClick={() => submit(true)} className={primaryBtn}>{t(task ? 'crm.task.done_and_set' : 'crm.task.set')}</button>
        </div>
      </div>
    </Modal>
  )
}
