import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, InstanceAddress } from '@rawdesk/contracts/base';
import type { MCPConnection } from '@rawdesk/contracts/driver';
import type { RoundRef } from '@rawdesk/contracts/round';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { awaitingOwner } from '@rawdesk/extensions/mcp-servers';
import { scopeCarriesCredentials } from '@rawdesk/organization/world';
import { grantRef } from '@rawdesk/privacy/grant';

// The variable that carries a credential to the driver host when the account does not already name one for it.
export const mcpCredentialName = (credentialRef: string) =>
  'MCP_SECRET_' + createHash('sha256').update(credentialRef).digest('hex').slice(0, 16).toUpperCase();

const credentialRefs = (server: ToolServer) =>
  ((server.transport === 'stdio' ? server.env : server.headers) ?? []).flatMap(item => item.credentialRef ?? []);

export type RoleMcp = { servers: ToolServer[]; withheld: MCPConnection[] };

// Which chosen servers go to the driver host for a round of this scope on this computer (principle 3: only granted
// credentials reach a process). A server stays out, with the reason, when it names a credential and the scope carries
// none, when it is a local command or names a credential and the owner has not saved it as it now stands, or when a
// credential it names has no grant there. A URL server without credentials needs nothing.
export function roleMcp(tx: Pick<TransactionReader, 'world' | 'readRow'>, chosen: readonly ToolServer[] = [],
  scope: ExecutionScope, execution: InstanceAddress): RoleMcp {
  const carries = chosen.length > 0 && scopeCarriesCredentials(tx as TransactionReader, scope);
  const servers: ToolServer[] = [], withheld: MCPConnection[] = [];
  const leave = (server: ToolServer, reason: 'noCredentials' | 'notApproved' | 'notGranted', detail: string) =>
    withheld.push({ name: server.name, source: 'role', state: 'notConnected', reason, detail });
  for (const server of chosen) {
    const refs = credentialRefs(server);
    const ungranted = refs.find(credentialRef => tx.readRow(grantRef({ ...scope, execution, credentialRef }))?.value.granted !== true);
    if (refs.length && !carries) leave(server, 'noCredentials', refs[0]!);
    else if (awaitingOwner(tx, server)) leave(server, 'notApproved', server.name);
    else if (ungranted !== undefined) leave(server, 'notGranted', ungranted);
    else servers.push(server);
  }
  return { servers, withheld };
}

// The account's credentials and those the handed servers name, each with the variable that carries its value. The value
// is injected under the same frozen grant check as any other credential; the driver host puts it in the server's settings.
export function withMcpCredentials(names: Readonly<Record<string, string>>, servers: readonly ToolServer[] = []) {
  const chosen: Record<string, string> = {};
  for (const server of servers) for (const ref of credentialRefs(server)) chosen[ref] = mcpCredentialName(ref);
  return { ...chosen, ...names };
}

// What the role's session actually has, as the driver reported it when the role's latest round opened (occupancy.status).
export const mcpServersRef = (roleId: string) => ({ domain: 'occupancy.mcpServers', id: roleId });

export function recordMcpServers(tx: Pick<WriteTransaction, 'readRow' | 'apply'>, round: RoundRef, servers: readonly MCPConnection[]) {
  const ref = mcpServersRef(round.role.roleId);
  const row = tx.readRow(ref);
  if (row && isDeepStrictEqual(row.value.servers, servers)) return;
  tx.apply({ rows: [{ ref, expectedVersion: row?.version ?? 0, next: { version: (row?.version ?? 0) + 1, value: { round, servers } } }] });
}
