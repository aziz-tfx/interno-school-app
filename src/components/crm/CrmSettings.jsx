// CRM settings, one tab each: stages, fields, loss reasons, quick answers and —
// for the owner — chat accounts, funnel mapping, the switches, the sales check, moving from amoCRM and erasing a
// person's data.

import { Link, Navigate, useLocation } from 'react-router-dom'
import { tr as t } from '../../i18n'
import { ruleOf } from '../../backend/crm'
import { useCrm, Spinner, PageHead } from './common'
import { useAuth } from '../../contexts/AuthContext'
import AutomationRules from './AutomationRules'
import StageEditor from './StageEditor'
import FieldSettings from './FieldSettings'
import EraseData from './EraseData'
import AmoTransfer from './AmoTransfer'
import PbxSettings from './PbxSettings'
import ChannelSettings from './ChannelSettings'
import TemplateSettings from './TemplateSettings'
import { FunnelMapping, CrmRules, LossReasons, SalesCheck } from './CrmSetup'

export default function CrmSettings({ tab, pipeline, openCounts, dealsLink, onSettings, onChanged, onFields, onMapped, onOpenLead, leadOpen, onSelect }) {
  const { can, isOwner, settings, pipelines, fields } = useCrm()
  const { search } = useLocation()
  const { user } = useAuth()
  const tabs = [
    can.configure && 'stages', can.configure && 'fields', can.editReasons && 'reasons',
    isOwner && ruleOf(settings, 'chats') && 'channels', can.templates && ruleOf(settings, 'chats') && 'templates',
    isOwner && settings?.automation?.own_pbx && (ruleOf(settings, 'calls') || ruleOf(settings, 'own_pbx')) && 'pbx',
    isOwner && 'mapping', (isOwner || (user?.role === 'rop' && settings?.automation)) && 'rules', isOwner && 'check', isOwner && 'transfer', isOwner && 'erase',
  ].filter(Boolean)
  // what a person may set is known only with the settings
  if (!settings && !tabs.includes(tab)) return <Spinner />
  if (!tabs.length) return settings ? <Navigate replace to="/crm" /> : null
  if (!tabs.includes(tab)) return <Navigate replace to={`/crm/settings/${tabs[0]}${search}`} />
  return (
    <div className="space-y-5">
    <PageHead title={t('crm.nav.settings')} />
    <div className="lg:grid lg:grid-cols-[190px_minmax(0,56rem)] gap-8 items-start">
      <div className="set-nav flex lg:flex-col gap-5 lg:gap-0 overflow-x-auto no-scrollbar max-lg:mb-4 lg:sticky lg:top-0">
        {tabs.map(id => (
          <Link key={id} to={`/crm/settings/${id}${search}`} replace aria-current={id === tab ? 'page' : undefined}
            className="tab">
            {t(`crm.set.${id}`)}
          </Link>
        ))}
      </div>
      <div className="glass-card p-4 md:p-6 min-w-0 space-y-5">
      {tab === 'stages' && <StageEditor pipeline={pipeline} pipelines={pipelines} openCounts={openCounts} dealsLink={dealsLink} onChanged={onChanged} onSelect={onSelect} />}
      {tab === 'fields' && <FieldSettings fields={fields} onChanged={onFields} />}
      {tab === 'reasons' && <LossReasons />}
      {tab === 'mapping' && <FunnelMapping onApplied={onMapped} />}
      {tab === 'rules' && (isOwner ? <CrmRules settings={settings} onSettings={onSettings} /> : <AutomationRules settings={settings} onSettings={onSettings} />)}
      {tab === 'channels' && <ChannelSettings />}
      {tab === 'pbx' && <PbxSettings settings={settings} onSettings={onSettings} />}
      {tab === 'templates' && <TemplateSettings />}
      {tab === 'transfer' && <AmoTransfer onOpenLead={onOpenLead} onTransferred={onMapped} leadOpen={leadOpen} />}
      {tab === 'erase' && <EraseData />}
      {tab === 'check' && <SalesCheck onOpenLead={onOpenLead} />}
      </div>
    </div>
    </div>
  )
}
