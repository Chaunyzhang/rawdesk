import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentModelTable, LocalAgent } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';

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
