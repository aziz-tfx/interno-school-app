// «amoCRM | CRM» on the screens that can show either (hooks/useReportSource.js).
import { tr as t } from '../i18n'

export default function ReportSource({ source, other = t('rep.source.amo') }) {
  if (!source.available) return null
  return (
    <div className="flex bg-slate-100 rounded-lg p-0.5 w-fit" role="group" aria-label={t('rep.source.label')}>
      {[[false, other], [true, t('rep.source.crm')]].map(([on, name]) => (
        <button key={name} type="button" aria-pressed={source.crm === on} onClick={() => source.choose(on)}
          className={`px-3 py-1.5 rounded-md text-xs font-medium ${source.crm === on ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500 hover:text-slate-700'}`}>{name}</button>
      ))}
    </div>
  )
}
