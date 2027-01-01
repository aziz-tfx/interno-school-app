// The telephony of a school behind one interface, so that moving between
// OnlinePBX and an own PBX (docs/ТЗ_CRM.md, 11.1) is a setting, not a rewrite.
// A provider gives:
//
//   settings(tenantId)        → cfg, or null when it isn't set up
//   history(cfg, from, to)    → calls that are over, in the shape of crm/calls.js
//   recording(cfg, key)       → https address of a recording, valid for a while
//   dial(cfg, { ext, phone }) → rings the employee's phone, then the client's
//   event(body)               → { domain, done, call } of an instant event, or null;
//                               done — the call is over, its result is in the history
//
// Errors a person should read are PbxError.

import * as onlinepbx from './onlinepbx.js'

export const PROVIDERS = { onlinepbx }

/** The telephony this school works with now: { name, cfg, …provider }, or null. */
export async function schoolPbx(tenantId) {
  const cfg = await onlinepbx.settings(tenantId)
  return cfg && { ...onlinepbx, name: 'onlinepbx', cfg }
}
