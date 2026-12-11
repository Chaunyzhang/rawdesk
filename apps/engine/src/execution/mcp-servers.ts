import type { DatabaseSync } from 'node:sqlite';
import type { ErrorCode, FailedReceipt, RoleAddress } from '@rawdesk/contracts/base';
import type { CommandHandler } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { ToolServerRegistry, RoleToolServers, ToolServer, ToolServerEntry, RemoveToolServerParams, RemovedToolServer, SelectToolServersParams,
  SetToolServerParams } from '@rawdesk/contracts/organization';
import { canAppointRole } from '@rawdesk/organization/workers';

// The MCP servers the owner and roles registered in a world, and the ones each role chose. Secrets are credential names:
// the value and its grant stay with the owner (principle 3). A removed server keeps its row, so its version keeps counting.
export const mcpServerRef = (name: string) => ({ domain: 'extensions.mcpServer', id: name });
export const mcpSelectionRef = (roleId: string) => ({ domain: 'extensions.mcpSelection', id: roleId });

type Rows = Pick<TransactionReader, 'world' | 'readRow'>;
type SavedServer = { server: ToolServer } | { removed: true };

function failed(commandId: string, code: ErrorCode, location: string): FailedReceipt {
  return { commandId, status: 'failed', error: { code, location, correlationId: commandId,
    retry: code === 'WRITE_CONFLICT' ? 'reconcileFirst' : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none' } };
}

const sorted = (names: Iterable<string>) => [...names].sort((a, b) => a < b ? -1 : a > b ? 1 : 0);

// The server as registered now, with the version a change has to name. A removed or never registered name shows version 0.
export function mcpServer(tx: Rows, name: string): ToolServerEntry | undefined {
  const row = tx.readRow(mcpServerRef(name));
  const saved = row?.value as SavedServer | undefined;
  return row && saved && 'server' in saved ? { server: saved.server, version: row.version } : undefined;
}

export function mcpSelection(tx: Rows, roleId: string): RoleToolServers {
  const row = tx.readRow(mcpSelectionRef(roleId));
  return { roleId, servers: (row?.value.servers as string[] | undefined) ?? [], version: row?.version ?? 0 };
}

function repeated(values: readonly { name: string }[] | undefined, fold: (name: string) => string) {
  const seen = new Set<string>();
  return (values ?? []).findIndex(({ name }) => seen.size === seen.add(fold(name)).size);
}

// A role may change the registry only while it is a live role of this world; the owner always may.
function callerAllowed(tx: Rows, caller: AuthenticatedCaller) {
  return caller.principal !== 'role' || canAppointRole(tx, { ...tx.world, roleId: caller.subjectId });
}

function setServer(tx: Rows, commandId: string, { server, expectedVersion }: SetToolServerParams) {
  // Environment names are case-sensitive; header names are not.
  const env = server.transport === 'stdio' ? repeated(server.env, name => name) : -1;
  if (env >= 0) return failed(commandId, 'INVALID_ARGUMENT', 'params.server.env[' + env + ']');
  const header = server.transport === 'http' ? repeated(server.headers, name => name.toLowerCase()) : -1;
  if (header >= 0) return failed(commandId, 'INVALID_ARGUMENT', 'params.server.headers[' + header + ']');
  const ref = mcpServerRef(server.name);
  const row = tx.readRow(ref);
  if ((mcpServer(tx, server.name)?.version ?? 0) !== expectedVersion) return failed(commandId, 'WRITE_CONFLICT', 'params.expectedVersion');
  const version = (row?.version ?? 0) + 1;
  return { status: 'applied' as const, result: { server, version },
    changes: { rows: [{ ref, expectedVersion: row?.version ?? 0, next: { version, value: { server } } }] } };
}

function selectionRows(db: DatabaseSync) {
  return db.prepare("SELECT id, version, value_json FROM current_rows WHERE domain='extensions.mcpSelection' ORDER BY id").all()
    .map(row => ({ roleId: String(row.id), version: Number(row.version), servers: JSON.parse(String(row.value_json)).servers as string[] }));
}

export function mcpHandlers(db: DatabaseSync) {
  function handler<Params, Result extends Record<string, unknown>>(
    decide: (tx: TransactionReader, commandId: string, params: Params, target: RoleAddress) => ReturnType<CommandHandler<Result>['decide']>,
  ): CommandHandler<Result> {
    return { decide(tx, command, caller) {
      if (!callerAllowed(tx, caller)) return failed(command.commandId, 'ACCESS_DENIED', 'caller');
      return decide(tx, command.commandId, command.params as Params, command.target as RoleAddress);
    } };
  }
  return {
    'mcp.setServer': handler<SetToolServerParams, ToolServerEntry>((tx, commandId, params) => setServer(tx, commandId, params)),
    'mcp.removeServer': handler<RemoveToolServerParams, RemovedToolServer>((tx, commandId, { name, expectedVersion }) => {
      const current = mcpServer(tx, name);
      if (!current) return failed(commandId, 'NOT_FOUND', 'params.name');
      if (current.version !== expectedVersion) return failed(commandId, 'WRITE_CONFLICT', 'params.expectedVersion');
      const using = selectionRows(db).filter(row => row.servers.includes(name));
      return { status: 'applied', result: { name, roles: using.map(row => row.roleId) }, changes: { rows: [
        { ref: mcpServerRef(name), expectedVersion: current.version, next: { version: current.version + 1, value: { removed: true } } },
        ...using.map(row => ({ ref: mcpSelectionRef(row.roleId), expectedVersion: row.version,
          next: { version: row.version + 1, value: { servers: row.servers.filter(server => server !== name) } } })),
      ] } };
    }),
    'mcp.select': handler<SelectToolServersParams, RoleToolServers>((tx, commandId, { servers, expectedVersion }, target) => {
      if (!canAppointRole(tx, target)) return failed(commandId, 'NOT_FOUND', 'target.roleId');
      const missing = servers.findIndex(name => !mcpServer(tx, name));
      if (missing >= 0) return failed(commandId, 'NOT_FOUND', 'params.servers[' + missing + ']');
      const current = mcpSelection(tx, target.roleId);
      if (current.version !== expectedVersion) return failed(commandId, 'WRITE_CONFLICT', 'params.expectedVersion');
      const next = sorted(servers);
      if (current.version > 0 && next.join('\n') === current.servers.join('\n')) return { status: 'applied', result: current, changes: { rows: [] } };
      const version = current.version + 1;
      return { status: 'applied', result: { roleId: target.roleId, servers: next, version },
        changes: { rows: [{ ref: mcpSelectionRef(target.roleId), expectedVersion: current.version, next: { version, value: { servers: next } } }] } };
    }),
  };
}

// The registry from committed rows: servers by name, and the choices of roles that are still live.
export function mcpRegistry(db: DatabaseSync, tx: Rows): ToolServerRegistry {
  const servers = db.prepare("SELECT id FROM current_rows WHERE domain='extensions.mcpServer' ORDER BY id").all()
    .flatMap(row => mcpServer(tx, String(row.id)) ?? []);
  const roles = selectionRows(db).filter(row => canAppointRole(tx, { ...tx.world, roleId: row.roleId }))
    .map(({ roleId, servers: names, version }) => ({ roleId, servers: names, version }));
  return { servers, roles };
}
