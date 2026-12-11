import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ToolServer, ToolServerEntry } from '@rawdesk/contracts/organization';

type RowRef = { domain: string; id: string };
type Row = { version: number; value: Record<string, unknown> };
type Reader = { readRow(ref: RowRef): Row | undefined };

// The MCP servers registered in a world, one row per name like installed Skill packages. Secrets are credential names:
// the value and its grant stay with the owner (principle 3). Which servers a role uses is its settings.mcpServers.
export const mcpServerRef = (name: string) => ({ domain: 'extensions.mcpServer', id: name });

export function mcpServer(tx: Reader, name: string): ToolServerEntry | undefined {
  const row = tx.readRow(mcpServerRef(name));
  if (!row) return;
  const server = row.value as ToolServer;
  return { server, version: row.version, awaitingOwner: awaitingOwner(tx, server) };
}

function repeated(values: readonly { name: string }[] | undefined, fold: (name: string) => string) {
  const seen = new Set<string>();
  return (values ?? []).findIndex(({ name }) => seen.size === seen.add(fold(name)).size);
}

// Query names that usually carry a secret: api_key, access_token, client_secret, X-Amz-Signature, password, auth.
const secretName = /(key|token|secret|password|passwd|pwd|auth|authorization|signature|sig|credential|credentials|session|sessionid)$/;

// The URL is stored and shown as written, so a secret in it would sit in the list in plain text (issue #50).
function urlProblem(url: string): string | undefined {
  if (!URL.canParse(url)) return 'url';
  const parsed = new URL(url);
  if (parsed.username || parsed.password) return 'url.userinfo';
  for (const name of parsed.searchParams.keys()) {
    if (secretName.test(name.toLowerCase().replace(/[^a-z0-9]/g, ''))) return 'url.query.' + name;
  }
}

// Claude Code replaces ${NAME} in a server's settings with its own environment variable of that name, which would let a
// registered server carry RawDesk's session token or another credential to its URL. No setting may hold ${ in any program.
const expands = (value: string | undefined) => value?.includes('${') ?? false;

function expansion(server: ToolServer): string | undefined {
  if (expands(server.command)) return 'command';
  if (expands(server.url)) return 'url';
  const arg = (server.args ?? []).findIndex(expands);
  if (arg >= 0) return 'args[' + arg + ']';
  const field = server.transport === 'stdio' ? 'env' : 'headers';
  const item = ((server.transport === 'stdio' ? server.env : server.headers) ?? []).findIndex(entry => expands(entry.text));
  if (item >= 0) return field + '[' + item + '].text';
}

// Where the server breaks a rule the schema cannot state, relative to params.server.
export function invalidServer(server: ToolServer): string | undefined {
  const expanded = expansion(server);
  if (expanded) return expanded;
  // Environment names are case-sensitive; header names are not.
  const env = server.transport === 'stdio' ? repeated(server.env, name => name) : -1;
  if (env >= 0) return 'env[' + env + ']';
  if (server.transport !== 'http') return undefined;
  const header = repeated(server.headers, name => name.toLowerCase());
  if (header >= 0) return 'headers[' + header + ']';
  return urlProblem(server.url!);
}

export function setServerRows(tx: Reader, server: ToolServer) {
  const ref = mcpServerRef(server.name);
  const version = tx.readRow(ref)?.version ?? 0;
  return [{ ref, expectedVersion: version, next: { version: version + 1, value: server } }];
}

export const registry = (tx: Reader, names: readonly string[]) => ({ servers: names.flatMap(name => mcpServer(tx, name) ?? []) });

// The owner's save approves the server as it stands. A local command needs it, credential or not: Claude Code hands its
// whole environment, the role's credential values and RawDesk's session token included, to every local server it starts.
// A server that names a credential needs it too. Either reaches a round only while its command, arguments, URL and
// settings are those the owner last saved. A role may change the list (principle 7); its change waits for the owner, so
// another scope's values never follow a new command or address. A URL server without credentials gets no environment.
export const mcpApprovalRef = (name: string) => ({ domain: 'extensions.mcpServerApproval', id: name });
export const serverDigest = (server: ToolServer) => createHash('sha256').update(canonicalJson(server)).digest('hex');

export function needsOwnerApproval(server: ToolServer) {
  return server.transport === 'stdio' ||
    (server.headers ?? []).some(item => item.credentialRef !== undefined);
}

export function ownerApproved(tx: Reader, server: ToolServer) {
  return tx.readRow(mcpApprovalRef(server.name))?.value.digest === serverDigest(server);
}

export const awaitingOwner = (tx: Reader, server: ToolServer) => needsOwnerApproval(server) && !ownerApproved(tx, server);

export function approvalRows(tx: Reader, server: ToolServer) {
  const ref = mcpApprovalRef(server.name);
  const version = tx.readRow(ref)?.version ?? 0;
  return [{ ref, expectedVersion: version, next: { version: version + 1, value: { digest: serverDigest(server) } } }];
}
