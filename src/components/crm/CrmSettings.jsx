// CRM settings, one tab each: stages, fields, loss reasons, quick answers and —
// for the owner — chat accounts, funnel mapping, the switches, the sales check and erasing a
// person's data.

import { Link, Navigate, useLocation } from 'react-router-dom'
import { tr as t } from '../../i18n'
import { ruleOf } from '../../backend/crm'
import { useCrm, Spinner } from './common'
import { useAuth } from '../../contexts/AuthContext'
import AutomationRules from './AutomationRules'
import StageEditor from './StageEditor'
import FieldSettings from './FieldSettings'
import EraseData from './EraseData'
import PbxSettings from './PbxSettings'
import ChannelSettings from './ChannelSettings'
import TemplateSettings from './TemplateSettings'
import { FunnelMapping, CrmRules, LossReasons, SalesCheck } from './CrmSetup'

export default function CrmSettings({ tab, pipeline, openCounts, dealsLink, onSettings, onChanged, onFields, onMapped, onOpenLead, onSelect }) {
  const { can, isOwner, settings, pipelines, fields } = useCrm()
  const { search } = useLocation()
  const { user } = useAuth()
  const tabs = [
    can.configure && 'stages', can.configure && 'fields', can.editReasons && 'reasons',
    isOwner && ruleOf(settings, 'chats') && 'channels', can.templates && ruleOf(settings, 'chats') && 'templates',
    isOwner && settings?.automation?.own_pbx && (ruleOf(settings, 'calls') || ruleOf(settings, 'own_pbx')) && 'pbx',
    isOwner && 'mapping', (isOwner || (user?.role === 'rop' && settings?.automation)) && 'rules', isOwner && 'check', isOwner && 'erase',
  ].filter(Boolean)
  // what a person may set is known only with the settings
  if (!settings && !tabs.includes(tab)) return <Spinner />
  if (!tabs.length) return settings ? <Navigate replace to="/crm" /> : null
  if (!tabs.includes(tab)) return <Navigate replace to={`/crm/settings/${tabs[0]}${search}`} />
  return (
    <div className="glass-card rounded-2xl p-4 md:p-5 max-w-4xl w-full space-y-5">
      <div className="flex gap-1 overflow-x-auto no-scrollbar -mx-1 px-1">
        {tabs.map(id => (
          <Link key={id} to={`/crm/settings/${id}${search}`} replace aria-current={id === tab ? 'page' : undefined}
            className={`shrink-0 px-3 py-2 text-sm rounded-xl whitespace-nowrap ${tab === id ? 'bg-blue-50 text-blue-700 font-medium' : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'}`}>
            {t(`crm.set.${id}`)}
          </Link>
        ))}
      </div>
      {tab === 'stages' && <StageEditor pipeline={pipeline} pipelines={pipelines} openCounts={openCounts} dealsLink={dealsLink} onChanged={onChanged} onSelect={onSelect} />}
      {tab === 'fields' && <FieldSettings fields={fields} onChanged={onFields} />}
      {tab === 'reasons' && <LossReasons />}
      {tab === 'mapping' && <FunnelMapping onApplied={onMapped} />}
      {tab === 'rules' && (isOwner ? <CrmRules settings={settings} onSettings={onSettings} /> : <AutomationRules settings={settings} onSettings={onSettings} />)}
      {tab === 'channels' && <ChannelSettings />}
      {tab === 'pbx' && <PbxSettings settings={settings} onSettings={onSettings} />}
      {tab === 'templates' && <TemplateSettings />}
      {tab === 'erase' && <EraseData />}
      {tab === 'check' && <SalesCheck onOpenLead={onOpenLead} />}
    </div>
  )
}
