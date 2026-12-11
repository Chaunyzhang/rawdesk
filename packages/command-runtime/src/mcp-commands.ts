import type { ErrorCode, FailedReceipt } from '@rawdesk/contracts/base';
import type { RemoveToolServerParams, RemovedToolServer, SetToolServerParams, ToolServerEntry } from '@rawdesk/contracts/organization';
import type { SessionToken } from '@rawdesk/contracts/work';
import { approvalRows, awaitingOwner, invalidServer, mcpApprovalRef, mcpServerRef, setServerRows } from '@rawdesk/extensions/mcp-servers';
import { canAppointRole } from '@rawdesk/organization/workers';
import type { CommandHandler } from './execute.js';
import { reviseRoleSettings } from './organization-commands.js';
import type { AuthenticatedCaller, TransactionReader } from './ports.js';

type McpCaller = AuthenticatedCaller & { session?: SessionToken };

function failed(commandId: string, code: ErrorCode, location: string): FailedReceipt {
  return { commandId, status: 'failed', error: { code, location, correlationId: commandId,
    retry: code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none' } };
}

// The owner always may change the list; a role only while it is a live role of this world (principle 7).
function allowed(tx: TransactionReader, caller: AuthenticatedCaller) {
  return caller.principal !== 'role' || canAppointRole(tx, { ...tx.world, roleId: caller.subjectId });
}

// The envelope's expectedVersion is the server row's version, 0 for a name not in the list.
// rolesUsing lists the roles whose settings name the server, archived ones included, sorted by role ID.
export function mcpHandlers(rolesUsing: (tx: TransactionReader, name: string) => string[]) {
  const setServer: CommandHandler<ToolServerEntry> = {
    versionedRow: command => mcpServerRef((command.params as SetToolServerParams).server.name),
    decide(tx, command, caller) {
      if (!allowed(tx, caller)) return failed(command.commandId, 'ACCESS_DENIED', 'caller');
      const { server } = command.params as SetToolServerParams;
      const invalid = invalidServer(server);
      if (invalid) return failed(command.commandId, 'INVALID_ARGUMENT', 'params.server.' + invalid);
      const rows = setServerRows(tx, server);
      // The owner's save also approves the server for the credentials it names; a role's save leaves the approval as it was.
      const owner = caller.principal === 'owner';
      return { status: 'applied', result: { server, version: rows[0]!.next.version, awaitingOwner: !owner && awaitingOwner(tx, server) },
        changes: { rows: owner ? [...rows, ...approvalRows(tx, server)] : rows } };
    },
  };
  const removeServer: CommandHandler<RemovedToolServer> = {
    versionedRow: command => mcpServerRef((command.params as RemoveToolServerParams).name),
    decide(tx, command, caller: McpCaller) {
      if (!allowed(tx, caller)) return failed(command.commandId, 'ACCESS_DENIED', 'caller');
      const { name } = command.params as RemoveToolServerParams;
      const ref = mcpServerRef(name);
      const row = tx.readRow(ref);
      if (!row) return failed(command.commandId, 'NOT_FOUND', 'params.name');
      const roles = rolesUsing(tx, name);
      const revised = reviseRoleSettings(tx, command, caller, roles,
        settings => ({ ...settings, mcpServers: settings.mcpServers!.filter(server => server !== name) }));
      if (!revised) return failed(command.commandId, 'INVALID_ARGUMENT', 'organization.sourceRole');
      const approval = tx.readRow(mcpApprovalRef(name));
      return { status: 'applied', result: { name, roles }, changes: { ...revised,
        deletes: [{ ref, expectedVersion: row.version }, ...approval ? [{ ref: mcpApprovalRef(name), expectedVersion: approval.version }] : []] } };
    },
  };
  return { 'mcp.setServer': setServer, 'mcp.removeServer': removeServer };
}
