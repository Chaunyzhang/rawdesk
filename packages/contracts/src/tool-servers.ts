import { createHash } from 'node:crypto';

// An MCP server as one launch receives it. A credential is named by the environment variable that carries its
// value in the Agent's process, where RawDesk's credential injection put it after the owner's grant; the value
// itself never appears here, in the launch packet or in the round's records.
export type LaunchValue = { name: string; text: string } | { name: string; variable: string; prefix?: string };
export type LaunchToolServer =
  | { name: string; transport: 'stdio'; command: string; args: string[]; env: LaunchValue[] }
  | { name: string; transport: 'http'; url: string; headers: LaunchValue[] };

// The variable for a credential the execution profile does not already name.
export function toolServerVariable(credentialRef: string) {
  return 'RAWDESK_MCP_' + createHash('sha256').update(credentialRef).digest('hex').slice(0, 16).toUpperCase();
}

const values = (server: LaunchToolServer) => server.transport === 'stdio' ? server.env : server.headers;

// The servers whose every credential reached the process. A server without its credential would start
// and fail to sign in, so it is left out; the caller reports it.
export function launchableToolServers(servers: readonly LaunchToolServer[], environment: Readonly<Record<string, string | undefined>>) {
  const ready: LaunchToolServer[] = [], missing: string[] = [];
  for (const server of servers) {
    if (values(server).every(value => !('variable' in value) || typeof environment[value.variable] === 'string')) ready.push(server);
    else missing.push(server.name);
  }
  return { ready, missing };
}

// Each value as the Agent's config takes it: text as is, a credential through `credential`.
export function toolServerValues(list: readonly LaunchValue[], credential: (variable: string, prefix: string) => string) {
  return list.map(value => ({ name: value.name, value: 'variable' in value ? credential(value.variable, value.prefix ?? '') : value.text }));
}

export const toolServerRecord = (list: readonly { name: string; value: string }[]) =>
  Object.fromEntries(list.map(({ name, value }) => [name, value]));
