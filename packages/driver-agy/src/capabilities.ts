import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ResumeEvidence } from '@rawdesk/contracts/session-resume';
import type { HarnessCapabilities, RuntimeIdentity } from '@rawdesk/contracts/harness';
import { nonEmptyString, object } from './events.js';

export const agyArguments = ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false'] as const;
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

export function sessionParameters(config: AgySessionConfig, handshake: ReturnType<typeof negotiate>) {
  const append = [config.rolePrompt, ...config.skillPaths.map(path => 'Skill 文件路径：' + path)].filter(Boolean).join('\n');
  if (append && !handshake.append) throw new Error('ACP did not advertise systemPrompt.append');
  return { cwd: config.cwd, mcpServers: config.mcpServers,
    ...(append ? { _meta: { antigravity: { systemPrompt: { append } } } } : {}) };
}

export function agyResumeEvidence(work: object, args: readonly string[], observed: {
  sourceRef: string; model: unknown; handshake: ReturnType<typeof negotiate>;
  modes: unknown; configOptions: unknown;
}): ResumeEvidence {
  const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
  const options = Array.isArray(observed.configOptions) ? observed.configOptions.map(option => {
    const entry = object(option);
    return [entry?.id, entry?.currentValue];
  }).sort(([a], [b]) => {
    const x = String(a), y = String(b);
    return x < y ? -1 : x > y ? 1 : 0;
  }) : undefined;
  return { version: 1, sourceRef: observed.sourceRef,
    executionDigest: digest({ work, model: observed.model, append: observed.handshake.append,
      options: args.filter(arg => !['--stdio', '--disable-telemetry'].includes(arg) && !arg.startsWith('--include-default-customizations')) }),
    authorizationDigest: digest({ mcp: 'rawdesk', permission: 'session/request_permission',
      customizations: args.filter(arg => arg.startsWith('--include-default-customizations')),
      currentMode: object(observed.modes)?.currentModeId, options }) };
}
