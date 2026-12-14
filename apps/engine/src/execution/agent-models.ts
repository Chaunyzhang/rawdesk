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

export function agentModelTables(root: string, modelRevisions?: Record<string, string>) {
  const entries = readEntries(root);
  return (installed: LocalAgent | undefined): AgentModelTable => {
    if (!installed) return { state: 'unavailable', reason: 'notInstalled', models: [] };
    const ref = installed.registration.configRef;
    const entry = entries && Object.hasOwn(entries, ref) ? entries[ref] : undefined;
    const fields = entry && typeof entry === 'object' ? entry as { table?: unknown; loginRevision?: unknown } : undefined;
    const table = validTable(fields?.table) ? fields?.table as AgentModelTable : undefined;
    // A login change can replace the file after status was read. Older supervisors
    // do not supply revisions, but a supplied map must confirm any listed agy table.
    if (table?.state === 'listed' && installed.registration.driverId === 'agy' && modelRevisions) {
      const expected = modelRevisions[ref];
      if (!expected || fields?.loginRevision !== expected) return { state: 'unavailable', reason: 'probeFailed', models: [] };
    }
    return table ?? { state: 'unavailable', reason: 'probeFailed', models: [] };
  };
}

// Read the listed model table for an account on this instance, regardless of authMode.
export function listedModelTable(root: string, instance: InstanceAddress, account: RegisteredAccount): AgentModelTable | undefined {
  const { execution, configRef, driverId } = account.registration;
  if (!sameInstance(execution, instance)) return;
  const entries = readEntries(root);
  const entry = entries && Object.hasOwn(entries, configRef) ? entries[configRef] : undefined;
  const fields = entry && typeof entry === 'object' ? entry as { driverId?: unknown; table?: unknown } : undefined;
  const table = fields?.driverId === driverId && validTable(fields.table) ? fields.table as AgentModelTable : undefined;
  return table?.state === 'listed' ? table : undefined;
}

// The facts a selection for this login is checked against. Only a subscription login the supervisor discovered
// on this instance has a recorded list; manual and API-key logins and remote Agents are checked without one.
export function loginModelFacts(root: string, instance: InstanceAddress, account: RegisteredAccount): ModelFacts {
  const { authMode } = account.registration;
  if (authMode !== 'subscription') return {};
  const table = listedModelTable(root, instance, account);
  if (!table) return {};
  // The model this login's profile launches when a selection names none. 'official-default' and the flag mean
  // the vendor picks, which is the list's default row, as for a null model.
  let profile;
  // An unreadable execution.json leaves the launched model unknown. Like an unreadable list, nothing is checked then.
  try { profile = explicitProfile(root, account, { accountRef: account.accountRef }); } catch { return {}; }
  const omitted = profile && profile.model !== 'official-default' && !profile.officialDefaultModel ? profile.model : undefined;
  return { table, ...(omitted && { omitted }) };
}
