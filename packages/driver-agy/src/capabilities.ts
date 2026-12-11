import type { HarnessCapabilities, RoleMcpServer, RuntimeIdentity } from '@rawdesk/contracts/harness';
import { nonEmptyString, object } from './events.js';

export const agyArguments = ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false'] as const;
export const agyFullAccessArgument = '--dangerously-skip-permissions';

// Host agy ACP implements Full Access via launch flag while keeping ACP session mode at default; omitted leaves agy's own default unchanged.
export function agyLaunchArguments(permissionMode?: string): string[] {
  return permissionMode === 'full-access'
    ? [...agyArguments, agyFullAccessArgument]
    : [...agyArguments];
}
// This flag did not remove every global MCP process in the measured tree.
export const capacityScope = 'wholeTreeIncludingGlobalMcp';

export function negotiate(result: Record<string, unknown>) {
  if (result.protocolVersion !== 1) throw new Error('Unsupported ACP protocolVersion');
  const caps = object(result.agentCapabilities);
  const sessions = object(caps?.sessionCapabilities);
  const agent = object(result.agentInfo);
  return {
    executableVersion: nonEmptyString(agent?.version) ? agent.version : undefined,
    resume: !!object(sessions?.resume),
    load: caps?.loadSession === true || !!object(sessions?.load),
    append: object(object(object(caps?._meta)?.antigravity)?.systemPrompt)?.append === true,
    image: object(caps?.promptCapabilities)?.image === true,
  };
}

export function agyCapabilities(runtime: RuntimeIdentity, handshake: ReturnType<typeof negotiate>,
  sourceRef: string): HarnessCapabilities {
  const { actualExecutableVersion: _configuredVersion, ...identity } = runtime;
  const unknown = { state: 'unknown' } as const;
  const observed = { state: 'observedOnly', sourceRef } as const;
  return {
    runtime: { ...identity, ...(handshake.executableVersion ? { actualExecutableVersion: handshake.executableVersion } : {}) },
    runtimeSourceRef: sourceRef,
    // initialize advertises the methods. It does not prove a resume, a round,
    // a permission callback, a particular account or an individual child stop.
    features: { resume: handshake.resume || handshake.load ? observed : unknown, intervene: unknown,
      interrupt: unknown, preExecutionApproval: unknown },
    subagents: { start: unknown, output: unknown, terminal: unknown, preExecutionApproval: unknown, independentStop: unknown },
  };
}

export interface AgySessionConfig {
  cwd: string;
  mcpServers: readonly ({ name: string; command: string; args: string[]; env: { name: string; value: string }[] }
    | { name: string; type: 'http' | 'sse'; url: string; headers: { name: string; value: string }[] })[];
  rolePrompt: string;
  skillPaths: readonly string[];
}

// The role's chosen servers in ACP's form, credentials already in place.
export function agyMcpServers(servers: readonly RoleMcpServer[] = []): AgySessionConfig['mcpServers'] {
  return servers.map(server => server.transport === 'stdio'
    ? { name: server.name, command: server.command, args: server.args, env: Object.entries(server.env).map(([name, value]) => ({ name, value })) }
    : { name: server.name, type: 'http', url: server.url, headers: Object.entries(server.headers).map(([name, value]) => ({ name, value })) });
}

export function sessionParameters(config: AgySessionConfig, handshake: ReturnType<typeof negotiate>) {
  // Put deterministic skill references before rolePrompt so handoff/reset prompts keep the base prefix invariant.
  const append = [...config.skillPaths.map(path => 'Skill 文件路径：' + path), config.rolePrompt].filter(Boolean).join('\n');
  if (append && !handshake.append) throw new Error('ACP did not advertise systemPrompt.append');
  return { cwd: config.cwd, mcpServers: config.mcpServers,
    ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}) };
}
