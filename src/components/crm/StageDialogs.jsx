// Questions asked when a deal is closed: why it was lost, and whether to
// take the payment right away when it's won.

import { useState, useEffect } from 'react'
import { XCircle, Trophy, CreditCard, ArrowRight, Loader } from 'lucide-react'
import Modal from '../Modal'
import { toast } from '../Toaster'
import { crm } from '../../backend/crm'
import { useLanguage } from '../../contexts/LanguageContext'

/** onConfirm gets { lossReasonId, lossComment } — fields of the deal update. */
export function LossReasonDialog({ lead, busy = false, onCancel, onConfirm }) {
  const { language } = useLanguage()
  const [reasons, setReasons] = useState(null)
  const [reason, setReason] = useState(null)
  const [comment, setComment] = useState('')
  const ready = reason && (!reason.needsComment || comment.trim())

  useEffect(() => {
    crm.lossReasons().then(setReasons).catch(err => { toast(err.message, 'error'); setReasons([]) })
  }, [])

  return (
    <Modal isOpen onClose={onCancel} title="Закрыть как отказ" size="sm">
      <div className="space-y-4">
        <p className="text-sm text-slate-600">
          <XCircle size={16} className="inline text-red-500 mr-1 -mt-0.5" />
          «{lead.title || lead.contact?.name}» — почему клиент отказался?
        </p>
        {reasons === null ? (
          <div className="flex justify-center py-8"><Loader size={20} className="animate-spin text-slate-400" /></div>
        ) : (
          <div className="grid gap-2">
            {reasons.map(r => (
              <button key={r.id} onClick={() => setReason(r)}
                className={`text-left px-3 py-2 rounded-xl text-sm border transition-colors ${
                  reason?.id === r.id ? 'border-red-300 bg-red-50 text-red-700' : 'border-slate-200 bg-white/60 hover:bg-white'
                }`}>
                {(language === 'uz' && r.nameUz) || r.nameRu}
              </button>
            ))}
            {reason && (
              <input key={reason.id} autoFocus={reason.needsComment} value={comment} onChange={e => setComment(e.target.value)} maxLength={300}
                placeholder={reason.needsComment ? 'Напишите причину' : 'Комментарий (не обязательно)'}
                className="px-3 py-2 rounded-xl text-sm border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-red-400" />
            )}
          </div>
        )}
        <div className="flex gap-2 justify-end">
          <button onClick={onCancel} className="px-4 py-2 rounded-xl text-sm text-slate-600 hover:bg-slate-100">Отмена</button>
          <button disabled={busy || !ready} onClick={() => onConfirm({ lossReasonId: reason.id, lossComment: comment.trim() || null })}
            className="px-4 py-2 rounded-xl text-sm font-medium bg-red-600 text-white hover:bg-red-700 disabled:opacity-40">
            Закрыть сделку
          </button>
        </div>
      </div>
    </Modal>
  )
}

/** `auto`: «Бронь» and «Успешно» follow the payments, so there is no moving by hand. */
export function WonDialog({ lead, auto = false, onCancel, onJustMove, onPayment }) {
  return (
    <Modal isOpen onClose={onCancel} title={auto ? 'Нужна оплата' : 'Успешная сделка'} size="sm">
      <div className="space-y-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-100 flex items-center justify-center flex-shrink-0">
            <Trophy size={20} className="text-emerald-600" />
          </div>
          <p className="text-sm text-slate-600">
            {auto
              ? <>«{lead.title || lead.contact?.name}»: «Бронь» и «Успешно» система ставит сама. Предоплата — «Бронь»; оплачен месяц и подписан договор — «Успешно».</>
              : <>«{lead.title || lead.contact?.name}» — клиент оплатил? Оформите оплату: создастся ученик, договор и чек, а сделка закроется как успешная.</>}
          </p>
        </div>
        <div className="grid gap-2">
          <button onClick={onPayment}
            className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium bg-emerald-600 text-white hover:bg-emerald-700">
            <CreditCard size={16} /> Оформить оплату
          </button>
          {!auto && (
            <button onClick={onJustMove}
              className="flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm text-slate-700 bg-white/70 border border-slate-200 hover:bg-white">
              <ArrowRight size={16} /> Просто перенести в «Успешно»
            </button>
          )}
        </div>
      </div>
    </Modal>
  )
}
