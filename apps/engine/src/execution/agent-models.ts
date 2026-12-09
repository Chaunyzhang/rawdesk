import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AgentModelTable, LocalAgent } from '@rawdesk/contracts/harness';

type Entry = { table?: AgentModelTable };

// The supervisor writes agent-models.json while scanning and when an Agent reports its list.
// It is read on each agents.list, so a list recorded a moment ago is visible at once.
function readEntries(root: string): Record<string, Entry> | undefined {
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
    const table = entries && Object.hasOwn(entries, ref) ? entries[ref]!.table : undefined;
    // A missing or unreadable record means no list has been obtained for this installation.
    return table ?? { state: 'unavailable', reason: 'probeFailed', models: [] };
  };
}
