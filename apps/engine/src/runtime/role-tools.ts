import type { DatabaseSync } from 'node:sqlite';
import { organizationReadPort } from '@rawdesk/command-runtime/organization-commands';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';

function dbReader(db: DatabaseSync, world: WorldAddress): TransactionReader {
  return {
    world,
    commitSequence: 0,
    findReceipt: () => undefined,
    readRow(ref) {
      const row = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?')
        .get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
      return row ? { version: row.version, value: JSON.parse(row.value_json) } : undefined;
    },
  };
}

export function roleUpfrontToolsLookup(db: DatabaseSync, world: WorldAddress) {
  return (role: RoleAddress, session?: SessionToken, tx?: TransactionReader): readonly string[] | undefined => {
    const reader = tx ?? dbReader(db, world);
    const scope = { scope: 'world' as const, worldId: role.worldId };
    if (session && !tx) {
      const row = db.prepare(`SELECT value_json FROM current_rows WHERE domain='occupancy.attempt'
        AND value_json ->> '$.tree.launchId'=? ORDER BY commit_sequence DESC LIMIT 1`)
        .get(session.tree.launchId) as { value_json: string } | undefined;
      const attempt = row ? JSON.parse(row.value_json) as { binding?: { settingsVersion?: string } } : undefined;
      const versionStr = attempt?.binding?.settingsVersion;
      if (typeof versionStr === 'string') {
        try {
          const parsed = JSON.parse(versionStr);
          if (Array.isArray(parsed) && typeof parsed[0] === 'number') {
            if (parsed[0] <= 0) return undefined;
            return organizationReadPort.settings(reader, role, scope, undefined, parsed[0])?.value.upfrontTools;
          }
        } catch {
          // Fall back to current role settings below.
        }
      }
    }
    return organizationReadPort.settings(reader, role, scope)?.value.upfrontTools;
  };
}

export function activeSessionLookup(db: DatabaseSync) {
  const active = db.prepare(`SELECT 1 FROM current_rows WHERE domain='session.token' AND id=? AND (value_json ->> '$.revoked')=0`);
  return (tokenDigest: string): boolean => Boolean(active.get(tokenDigest));
}
