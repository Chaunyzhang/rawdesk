import { fileURLToPath } from 'node:url';
import type { MCPConnection, RoleMcpServer } from '@rawdesk/contracts/harness';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { resolveCommand } from './mcp-launch.js';

// The role's chosen MCP servers the world host handed over for this round, and those it kept out with the reason.
export type RoleMcpConfig = { mcpServers?: readonly ToolServer[]; mcpWithheld?: readonly MCPConnection[] };
export type RoleMcpPlan = { servers: RoleMcpServer[]; withheld: MCPConnection[] };
type Credentials = { environment: Readonly<Record<string, string>>; names: Readonly<Record<string, string>>;
  missing?: readonly { credentialRef: string; reason: string }[] };
// Every local server starts through this launcher with only the basic variables of its platform and its own (mcp-launcher.ts).
export const mcpLauncher = fileURLToPath(new URL('./mcp-launcher.js', import.meta.url));

type Search = Parameters<typeof resolveCommand>[1];

// Whether a command is on this computer, found as the vendor's own spawn would (resolveCommand).
export const findCommand = (command: string, search: Search) => resolveCommand(command, search) !== undefined;

function unsafeField(server: ToolServer, values: Readonly<Record<string, string>>) {
  const holds = (value: string | undefined) => value?.includes('${') ?? false;
  if (holds(server.command)) return 'command';
  if (holds(server.url)) return 'url';
  const arg = (server.args ?? []).findIndex(holds);
  if (arg >= 0) return 'args[' + arg + ']';
  const name = Object.keys(values).find(key => holds(values[key]));
  if (name !== undefined) return (server.transport === 'stdio' ? 'env.' : 'headers.') + name;
}

// What the driver hands to the vendor next to rawdesk: each server with its credentials replaced by the values the engine
// injected, a local one wrapped in the launcher. A server whose credential has no value, or whose command is not on this
// computer, stays out with the reason.
export function roleMcpPlan(config: RoleMcpConfig, credentials: Credentials, search: Search): RoleMcpPlan {
  const servers: RoleMcpServer[] = [];
  const withheld: MCPConnection[] = [...config.mcpWithheld ?? []];
  for (const server of config.mcpServers ?? []) {
    const values: Record<string, string> = {};
    let left: MCPConnection | undefined;
    for (const item of (server.transport === 'stdio' ? server.env : server.headers) ?? []) {
      if (item.credentialRef === undefined) { values[item.name] = item.text!; continue; }
      const variable = credentials.names[item.credentialRef];
      const value = variable === undefined ? undefined : credentials.environment[variable];
      if (value === undefined) {
        const reason = credentials.missing?.find(entry => entry.credentialRef === item.credentialRef)?.reason;
        left = { name: server.name, source: 'role', state: 'notConnected', detail: item.credentialRef,
          reason: reason === 'notGranted' || reason === 'grantChanged' ? reason : 'credentialUnavailable' };
        break;
      }
      values[item.name] = value;
    }
    // Claude Code would replace ${NAME} in any of them with its own variable, RawDesk's session token included. The list
    // refuses ${ in settings; this also covers a credential value that holds it, the same for every program.
    const field = left ? undefined : unsafeField(server, values);
    if (field) left = { name: server.name, source: 'role', state: 'notConnected', reason: 'unsafeValue', detail: field };
    if (!left && server.transport === 'stdio' && !findCommand(server.command!, search))
      left = { name: server.name, source: 'role', state: 'notConnected', reason: 'commandNotFound', detail: server.command! };
    if (left) withheld.push(left);
    else servers.push(server.transport === 'stdio'
      ? { name: server.name, transport: 'stdio', command: process.execPath,
        args: [mcpLauncher, Object.keys(values).join(','), server.command!, ...server.args ?? []], env: values }
      : { name: server.name, transport: 'http', url: server.url!, headers: values });
  }
  return { servers, withheld };
}

// The session's servers for the opened report, sorted by name.
export function mcpReport(plan: RoleMcpPlan, handed: readonly MCPConnection[]) {
  return [...plan.withheld, ...handed].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : a.source < b.source ? -1 : 1);
}

// Only the provider child needs the loopback exception. Keep existing bypass rules.
export function withLoopback(env: NodeJS.ProcessEnv) {
  const rules = [env.NO_PROXY, env.no_proxy, 'localhost,127.0.0.1,::1'].flatMap(value => value?.split(',') ?? []);
  const bypass = [...new Set(rules.map(rule => rule.trim()).filter(Boolean))].join(',');
  return { ...env, NO_PROXY: bypass, no_proxy: bypass };
}
