import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import { sameInstance } from '@rawdesk/contracts/devices';
import type { AgentModelTable, LocalAgent, RegisteredAccount } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import type { ModelFacts } from '@rawdesk/occupancy/accounts';
import { explicitProfile, type ExecutionConfig, type ModelCapacitySpec } from './account-config.js';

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

function validCapacitySpec(value: unknown): value is ModelCapacitySpec {
  if (!value || typeof value !== 'object') return false;
  const { contextTokens, outputReserveTokens, estimateMarginTokens } = value as ModelCapacitySpec;
  return [contextTokens, outputReserveTokens, estimateMarginTokens].every(n => Number.isSafeInteger(n) && n >= 0);
}

// Resolve the target model and its context capacity from execution.json and agent-models.json.
// When officialDefaultModel is true, resolve the vendor's actual listed default model instead of discarding capacity.
export function resolveProfileCapacity(
  profile: Pick<ExecutionConfig, 'model' | 'contextCapacity' | 'contextCapacities'> & { officialDefaultModel?: boolean },
  table?: AgentModelTable,
): { targetModel?: string; capacity?: ExecutionConfig['contextCapacity'] } {
  const listedTable = table?.state === 'listed' ? table : undefined;
  const targetModel = profile.officialDefaultModel ? listedTable?.models.find(m => m.isDefault)?.model : profile.model;
  if (!targetModel) return {};
  const canonical = listedTable?.models.find(m => m.model === targetModel || m.aliases?.includes(targetModel))?.model;
  const direct = profile.contextCapacity;
  if (direct && (direct.model === targetModel || (canonical && direct.model === canonical)) && validCapacitySpec(direct)) {
    return { targetModel, capacity: { ...direct, model: targetModel } };
  }
  const map = profile.contextCapacities;
  if (!map) return { targetModel };
  for (const candidate of [canonical, targetModel]) {
    if (!candidate) continue;
    const lower = candidate.toLowerCase();
    const key = Object.keys(map).find(k => k.toLowerCase() === lower);
    const spec = key ? map[key] : undefined;
    if (spec && validCapacitySpec(spec)) return { targetModel, capacity: { model: targetModel, ...spec } };
  }
  return { targetModel };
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
