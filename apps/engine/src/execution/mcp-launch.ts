import type { ExecutionScope, InstanceAddress, RoleAddress } from '@rawdesk/contracts/base';
import type { RoleToolServerStatus, SkippedToolServer } from '@rawdesk/contracts/organization';
import { toolServerVariable, type LaunchToolServer, type LaunchValue } from '@rawdesk/contracts/tool-servers';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { mcpServer } from '@rawdesk/extensions/mcp-servers';
import { grantRef } from '@rawdesk/privacy/grant';

type Rows = Pick<TransactionReader, 'world' | 'readRow'>;
type Launched = { connected: string[]; skipped: SkippedToolServer[] };

// What the role's latest launch connected and left out, for mcp.roleStatus.
export const mcpLaunchRef = (roleId: string) => ({ domain: 'extensions.mcpLaunch', id: roleId });

// The servers a launch connects, from the role's settings.mcpServers when the round is prepared. A credential goes in
// only where the owner granted it to the role's scope on the computer that runs the role (principle 3); otherwise the
// server is left out and reported. credentials maps each credential to the variable that carries it, as the execution
// profile names it; the servers' credentials are added under their own variables.
export function launchToolServers(tx: Rows, chosen: readonly string[], scope: ExecutionScope, execution: InstanceAddress,
  carriesCredentials: boolean, credentials: Readonly<Record<string, string>>) {
  const servers: LaunchToolServer[] = [], skipped: SkippedToolServer[] = [];
  const variables: Record<string, string> = { ...credentials };
  for (const name of chosen) {
    const server = mcpServer(tx, name)?.server;
    if (!server) continue;
    const list = (server.transport === 'stdio' ? server.env : server.headers) ?? [];
    const refs = [...new Set(list.flatMap(value => value.credentialRef ?? []))];
    const refused = refs.find(credentialRef => !carriesCredentials ||
      tx.readRow(grantRef({ ...scope, execution, credentialRef }))?.value.granted !== true);
    if (refused !== undefined) {
      skipped.push({ name, reason: carriesCredentials ? 'credentialNotGranted' : 'noCredentials', credentialRef: refused });
      continue;
    }
    const launch = list.map((value): LaunchValue => {
      if (value.credentialRef === undefined) return { name: value.name, text: value.text ?? '' };
      const variable = variables[value.credentialRef] ??= toolServerVariable(value.credentialRef);
      const prefix = (value as { prefix?: string }).prefix;
      return prefix ? { name: value.name, variable, prefix } : { name: value.name, variable };
    });
    servers.push(server.transport === 'stdio'
      ? { name, transport: 'stdio', command: server.command!, args: server.args ?? [], env: launch }
      : { name, transport: 'http', url: server.url!, headers: launch });
  }
  return { servers, skipped, credentials: variables };
}

// Written with the round's preparation; an unchanged record stays as it is.
export function recordLaunchedToolServers(tx: Rows, role: RoleAddress, servers: readonly { name: string }[], skipped: readonly SkippedToolServer[]) {
  const ref = mcpLaunchRef(role.roleId);
  const row = tx.readRow(ref);
  // A role that never chose a server gets no record.
  if (!row && !servers.length && !skipped.length) return [];
  const value: Launched = { connected: servers.map(server => server.name).sort(), skipped: [...skipped] };
  if (row && JSON.stringify(row.value) === JSON.stringify(value)) return [];
  return [{ ref, expectedVersion: row?.version ?? 0, next: { version: (row?.version ?? 0) + 1, value } }];
}

export function roleToolServerStatus(tx: Rows, roleId: string, chosen: readonly string[]): RoleToolServerStatus {
  const launched = tx.readRow(mcpLaunchRef(roleId))?.value as Launched | undefined;
  return { roleId, chosen: [...chosen], ...(launched && { connected: launched.connected, skipped: launched.skipped }) };
}
