import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { tr } from '../i18n'

/** `closeOnEscape` is opt-in: Escape must not throw away a half-filled long form. */
export default function Modal({ isOpen, onClose, title, children, size = 'md', closeOnEscape = false }) {
  const sheet = useRef(null)
  const close = useRef(onClose)
  close.current = onClose

  useEffect(() => {
    if (!isOpen || !closeOnEscape) return
    const onKey = (e) => {
      if (e.key !== 'Escape' || document.querySelector('[data-popover]')) return
      const open = document.querySelectorAll('.modal-body')
      if (!sheet.current?.contains(open[open.length - 1])) return // another dialog is on top
      e.stopPropagation() // what lies under the dialog stays open
      close.current()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [isOpen, closeOnEscape])

  useEffect(() => {
    if (isOpen) {
      document.body.style.overflow = 'hidden'
    } else {
      document.body.style.overflow = ''
    }
    return () => { document.body.style.overflow = '' }
  }, [isOpen])

  if (!isOpen) return null

  const sizeClasses = {
    sm: 'max-w-full md:max-w-md',
    md: 'max-w-full md:max-w-lg',
    lg: 'max-w-full md:max-w-2xl',
    xl: 'max-w-full md:max-w-4xl',
  }

  // Portal to <body>: an ancestor with backdrop-filter / transform (glass
  // sheets, the header) becomes the containing block of position:fixed, which
  // trapped dialogs opened from inside another dialog in that dialog's box.
  return createPortal(
    <div className="fixed inset-0 z-50 flex items-end md:items-center justify-center md:p-4">
      <div className="absolute inset-0 bg-black/30 backdrop-blur-md" onClick={onClose} />
      {/* Mobile: bottom sheet. Desktop: centered dialog. */}
      <div ref={sheet} className={`relative glass-strong rounded-t-3xl md:rounded-2xl shadow-2xl shadow-black/10 w-full ${sizeClasses[size]} max-h-[92vh] max-h-[92dvh] md:max-h-[90vh] overflow-y-auto animate-[scaleIn_200ms_ease-out]`}>
        {/* Drag handle hint on mobile */}
        <div className="md:hidden flex justify-center pt-2">
          <div className="w-10 h-1 rounded-full bg-slate-300/60" />
        </div>
        <div className="flex items-center justify-between p-4 md:p-6 border-b border-white/20 sticky top-0 glass-strong md:rounded-t-2xl z-10">
          <h3 className="text-base md:text-lg font-bold text-slate-900 min-w-0 truncate">{title}</h3>
          <button onClick={onClose} aria-label={tr('crm.close')} className="p-2 -mr-1 shrink-0 hover:bg-white/60 rounded-xl transition-colors">
            <X size={20} className="text-slate-500" />
          </button>
        </div>
        <div className="modal-body p-4 md:p-6 pb-[max(1rem,env(safe-area-inset-bottom))] md:pb-6">
          {children}
        </div>
      </div>
    </div>,
    document.body
  )
}
