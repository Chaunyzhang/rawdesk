import { canonicalJson } from '@rawdesk/contracts/base';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type * as D from '@rawdesk/contracts/driver';
import type { SkillRef } from '@rawdesk/contracts/organization';

export const scriptEntryWithNode = true;
export const sessionEnvironment = Object.freeze({ DISABLE_AUTOUPDATER: '1' });

type WithoutHeader<T> = Omit<T, 'header'>;

export interface ClaudeLaunchEvidence {
  sdkVersion: string;
  cwd: string;
  args: string[];
  promptDigest: string;
}

type AppliedSettings = {
  settingsVersion: string;
  promptDigest: string;
  firstEffectiveRound: D.RoundRef;
  sourceRef: string;
};

export interface ClaudeOpeningContext {
  session: D.HostSession;
  runtime: Omit<D.RuntimeIdentity, 'actualDriverVersion' | 'actualExecutableVersion' | 'accountRef' | 'accountConfigVersion'>;
  launch: ClaudeLaunchEvidence;
  appliedSettings?: AppliedSettings;
}

// Claude's own state of each chosen server from the init message of the turn. A server it does not list reads unknown.
function claudeMcpServers(roleMcp: { servers: readonly { name: string }[]; withheld: readonly D.MCPConnection[] },
  listed: readonly { name: string; status: string }[] = []): D.MCPConnection[] {
  const handed = roleMcp.servers.map(({ name }): D.MCPConnection => {
    const status = listed.find(item => item.name === name)?.status;
    const state = status === 'connected' || status === 'pending' ? status : status === undefined ? 'unknown' : 'failed';
    return { name, source: 'role', state, ...(state === 'failed' && status !== undefined && { detail: status }) };
  });
  return [...roleMcp.withheld, ...handed].sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
}

export function claudeOpened(context: ClaudeOpeningContext, config: {
  workspaceIdentity: D.ResolvedWorkspace; accountRef: string; accountConfigVersion: string; settingsVersion: string;
  roleMcp?: { servers: readonly { name: string }[]; withheld: readonly D.MCPConnection[] };
}, target: D.VendorRoundRef, openRequestId: string, init: {
  cwd?: string; claude_code_version?: string; model?: string; uuid: string; mcp_servers?: readonly { name: string; status: string }[];
}): [WithoutHeader<D.RoundOpenedV2>, WithoutHeader<D.RoundActivity>] {
  const { launch, runtime, session, appliedSettings } = context;
  const { accountRef, accountConfigVersion, settingsVersion, workspaceIdentity } = config;
  const sourceRef = target.vendorSessionId + '/' + init.uuid;
  const first = appliedSettings?.firstEffectiveRound;
  const effective = first && first.sessionId === target.round.sessionId &&
    first.occupancyGeneration === target.round.occupancyGeneration && isDeepStrictEqual(first.role, target.round.role) &&
    appliedSettings.settingsVersion === settingsVersion && appliedSettings.promptDigest === launch.promptDigest &&
    appliedSettings.sourceRef;
  const mcpServers = config.roleMcp && { mcpServers: claudeMcpServers(config.roleMcp, init.mcp_servers) };
  const settings: D.SettingsEvidence = effective
    ? { state: 'effective', settingsVersion, firstEffectiveRound: first, sourceRef: appliedSettings.sourceRef, ...mcpServers }
    : { state: 'submitted', settingsVersion, sourceRef, ...mcpServers };
  return [{
    kind: 'driver.roundOpenedV2', target, session, openRequestId, sourceRef, settings, workspaceIdentity,
    ...(init.model && { actualModel: init.model }),
    runtime: { ...runtime, accountRef, accountConfigVersion, actualDriverVersion: launch.sdkVersion,
      ...(init.claude_code_version && { actualExecutableVersion: init.claude_code_version }) },
  }, {
    kind: 'driver.activity', target, sourceRef: sourceRef + '/init', activity: { kind: 'vendorEvent' },
    body: JSON.stringify({ type: 'system', subtype: 'init', cwd: init.cwd, launch, workspaceIdentity }),
  }];
}

export function claudeCapabilities(runtime: D.RuntimeIdentity, runtimeSourceRef: string,
  measurement?: { runtime: D.RuntimeIdentity; features: D.Features; subagents: D.SubagentCapabilities }): D.HarnessCapabilities {
  const matched = runtime.actualHostBuild && runtime.actualDriverVersion && runtime.actualExecutableVersion &&
    measurement && isDeepStrictEqual(runtime, measurement.runtime) ? measurement : undefined;
  const unknown = { state: 'unknown' } as const;
  return { runtime, runtimeSourceRef, features: matched?.features ?? {}, subagents: matched?.subagents ??
    { start: unknown, output: unknown, terminal: unknown, preExecutionApproval: unknown, independentStop: unknown } };
}

export function claudeSkillRead(result: WithoutHeader<D.ToolResult>,
  selected: SkillRef & { installedPath: string; filePath: string }) {
  if (result.activity?.toolName !== 'Read' || result.activity.isError || !result.activity.vendorResult) return;
  const read = JSON.parse(result.activity.vendorResult);
  if (read?.type !== 'text' || read.file?.filePath !== selected.filePath || typeof read.file.content !== 'string') return;
  const { packageId, version, installedPath } = selected;
  return { kind: 'skillRead' as const, skill: { packageId, version }, installedPath, sourceRef: result.sourceRef };
}

export function claudePromptDigest(prompt: string) {
  return createHash('sha256').update(prompt).digest('hex');
}

// Claude sets maxBudgetUsd once for the entire streaming query, which may run
// several rounds. Before wiring apiBudget, Task-7 must either reopen the query
// at the round boundary with the original session ID and the updated limit
// when the remaining budget changes, or omit apiBudget and report platform
// admission only. The baseline applies only to combinations measured as session-cumulative.
export type ClaudeApiBudget = { remainingUsd: number; scope: 'query' }
  | { remainingUsd: number; scope: 'session'; baselineUsd: number };

export function claudeMaxBudgetUsd(budget: ClaudeApiBudget | undefined) {
  if (!budget) return;
  const baseline = budget.scope === 'session' ? budget.baselineUsd : 0;
  const total = baseline + budget.remainingUsd;
  if (Number.isFinite(total) && baseline >= 0 && budget.remainingUsd > 0) return total;
}

export type ClaudeWindow = { accountRef: string; windowId: string; utilization: number; resetsAt?: number };
export type ClaudeWindowUnit = 'fraction' | 'percent';

export function compareClaudeWindow(raw: ClaudeWindow,
  usage: { accountRef: string; windowId: string; usedPercent: number; resetsAt: number }): ClaudeWindowUnit | undefined {
  if (raw.accountRef !== usage.accountRef || raw.windowId !== usage.windowId || raw.resetsAt !== usage.resetsAt) return;
  const matches = (percent: number) => percent >= 0 && percent <= 100 && Math.round(percent) === usage.usedPercent;
  const fraction = matches(raw.utilization * 100);
  const percent = matches(raw.utilization);
  if (fraction !== percent) return fraction ? 'fraction' : 'percent';
}
