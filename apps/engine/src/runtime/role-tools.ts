import type { DatabaseSync } from 'node:sqlite';
import { organizationReadPort } from '@rawdesk/command-runtime/organization-commands';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import type { RoleAddress, WorldAddress } from '@rawdesk/contracts/base';
import type { SessionToken } from '@rawdesk/contracts/work';

// The live seat points directly at its attempt. Only an old tree can
// need the historical lookup (e.g. archive draining after replacement).
export function launchAttempt(db: DatabaseSync) {
  const current = db.prepare(`SELECT a.value_json FROM current_rows c JOIN current_rows a
    ON a.domain='occupancy.attempt' AND a.id=(c.value_json ->> '$.attemptId')
    WHERE c.domain='occupancy.current' AND c.id=? AND a.value_json ->> '$.tree.launchId'=?`);
  const historical = db.prepare(`SELECT value_json FROM current_rows WHERE domain='occupancy.attempt'
    AND value_json ->> '$.tree.launchId'=? ORDER BY commit_sequence DESC LIMIT 1`);
  return (roleId: string, launchId: string) =>
    (current.get(roleId, launchId) ?? historical.get(launchId))?.value_json as string | undefined;
}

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
  const lookup = launchAttempt(db);
  return (role: RoleAddress, session?: SessionToken, tx?: TransactionReader): readonly string[] | undefined => {
    const reader = tx ?? dbReader(db, world);
    const scope = { scope: 'world' as const, worldId: role.worldId };
    if (session && !tx) {
      const row = lookup(role.roleId, session.tree.launchId);
      const attempt = row ? JSON.parse(row) as { binding?: { settingsVersion?: string } } : undefined;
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
