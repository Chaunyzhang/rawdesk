import { launchableToolServers, toolServerValues, type LaunchToolServer } from '@rawdesk/contracts/tool-servers';
import type { HarnessCapabilities, RuntimeIdentity } from '@rawdesk/contracts/harness';
import { nonEmptyString, object } from './events.js';

export const agyArguments = ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false'] as const;
export const agyFullAccessArgument = '--dangerously-skip-permissions';

// Host agy ACP implements Full Access via launch flag while keeping ACP session mode at default; omitted leaves agy's own default unchanged.
export function agyLaunchArguments(permissionMode?: string): string[] {
  return permissionMode === 'full-access'
    ? [...agyArguments, agyFullAccessArgument]
    : [...agyArguments];
}
// This flag does not stop agy from starting the servers in $HOME/.gemini/config/mcp_config.json (1.5.27, 12-11).
// Work sessions run with the instance's private HOME, which has no such file, so the owner's own servers stay out.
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

// The role's servers for session/new. agy 1.5.27 does not expand ${VARIABLE} in env or headers (measured 12-11),
// so values are written out; session/new goes on standard input and agy kept no copy under ~/.gemini.
export function agyToolServers(servers: readonly LaunchToolServer[], environment: Readonly<Record<string, string>>): AgySessionConfig['mcpServers'] {
  const { ready } = launchableToolServers(servers, environment);
  const value = (variable: string, prefix: string) => prefix + environment[variable]!;
  return ready.map(server => server.transport === 'stdio'
    ? { name: server.name, command: server.command, args: server.args, env: toolServerValues(server.env, value) }
    : { name: server.name, type: 'http' as const, url: server.url, headers: toolServerValues(server.headers, value) });
}

export function sessionParameters(config: AgySessionConfig, handshake: ReturnType<typeof negotiate>) {
  // Put deterministic skill references before rolePrompt so handoff/reset prompts keep the base prefix invariant.
  const append = [...config.skillPaths.map(path => 'Skill 文件路径：' + path), config.rolePrompt].filter(Boolean).join('\n');
  if (append && !handshake.append) throw new Error('ACP did not advertise systemPrompt.append');
  return { cwd: config.cwd, mcpServers: config.mcpServers,
    ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}) };
}
