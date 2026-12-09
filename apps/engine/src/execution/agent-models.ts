import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import { sameInstance } from '@rawdesk/contracts/devices';
import type { AgentModelTable, LocalAgent, RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { ModelFacts } from '@rawdesk/occupancy/accounts';
import { explicitProfile } from './account-config.js';

const validTable = getValidator('#/definitions/AgentModelTable');

// The supervisor writes agent-models.json while scanning and when an Agent reports its list.
// It is read on each agents.list, so a list recorded a moment ago is visible at once.
function readEntries(root: string): Record<string, unknown> | undefined {
  try {
    const entries = JSON.parse(readFileSync(join(root, 'agent-models.json'), 'utf8'))?.entries;
    return entries && typeof entries === 'object' && !Array.isArray(entries) ? entries : undefined;
  } catch { return; }
}

export function agentModelTables(root: string) {
  const entries = readEntries(root);
  return (installed: LocalAgent | undefined): AgentModelTable => {
    if (!installed) return { state: 'unavailable', reason: 'notInstalled', models: [] };
    const ref = installed.registration.configRef;
    const entry = entries && Object.hasOwn(entries, ref) ? entries[ref] : undefined;
    const table = entry && typeof entry === 'object' ? (entry as { table?: unknown }).table : undefined;
    // A missing, unreadable or malformed record means no list has been obtained for this installation.
    return validTable(table) ? table as AgentModelTable : { state: 'unavailable', reason: 'probeFailed', models: [] };
  };
}

// The facts a selection for this login is checked against. Only a subscription login the supervisor discovered
// on this instance has a recorded list; manual and API-key logins and remote Agents are checked without one.
export function loginModelFacts(root: string, instance: InstanceAddress, account: RegisteredAccount): ModelFacts {
  const { execution, configRef, driverId, authMode } = account.registration;
  if (authMode !== 'subscription' || !sameInstance(execution, instance)) return {};
  const entries = readEntries(root);
  const entry = entries && Object.hasOwn(entries, configRef) ? entries[configRef] : undefined;
  const fields = entry && typeof entry === 'object' ? entry as { driverId?: unknown; table?: unknown } : undefined;
  const table = fields?.driverId === driverId && validTable(fields.table) ? fields.table as AgentModelTable : undefined;
  if (table?.state !== 'listed') return {};
  // The model this login's profile launches for an omitted or a null selection. 'official-default' and the
  // flag mean the vendor picks, which is the list's default row. Claude still launches the profile model for null.
  const launched = (model?: null) => {
    // An unreadable execution.json leaves the launched model unknown, like a missing list: nothing is refused for it.
    let profile;
    try { profile = explicitProfile(root, account, { accountRef: account.accountRef, ...(model === null && { model: null }) }); }
    catch { return; }
    if (!profile || profile.model === 'official-default' || profile.officialDefaultModel && driverId !== 'claude') return;
    return profile.model;
  };
  const omitted = launched();
  const officialDefault = driverId === 'claude' ? launched(null) : undefined;
  return { table, ...(omitted && { omitted }), ...(officialDefault && { officialDefault }) };
}
