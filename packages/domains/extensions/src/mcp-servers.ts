import type { ToolServer, ToolServerEntry } from '@rawdesk/contracts/organization';

type RowRef = { domain: string; id: string };
type Row = { version: number; value: Record<string, unknown> };
type Reader = { readRow(ref: RowRef): Row | undefined };

// The MCP servers registered in a world, one row per name like installed Skill packages. Secrets are credential names:
// the value and its grant stay with the owner (principle 3). Which servers a role uses is its settings.mcpServers.
export const mcpServerRef = (name: string) => ({ domain: 'extensions.mcpServer', id: name });

export function mcpServer(tx: Reader, name: string): ToolServerEntry | undefined {
  const row = tx.readRow(mcpServerRef(name));
  return row && { server: row.value as ToolServer, version: row.version };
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

// Where the server breaks a rule the schema cannot state, relative to params.server.
export function invalidServer(server: ToolServer): string | undefined {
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
