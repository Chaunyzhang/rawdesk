import type { ResumeEvidence } from '@rawdesk/contracts/session-resume';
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
  resume?: { executionDigest: string; authorizationDigest: string; model: string };
}

// The proxy sees the actual SDK argv after the SDK has selected its defaults.
// Keep the semantic switches and callback routing, leaving session IDs and stream framing out.
export function claudeLaunchSemantics(config: { executable: string; configDir: string; model: string },
  workspace: D.ResolvedWorkspace, cwd: string, args: string[], hooks: import('./pre-tool.js').PreToolUseHooks) {
  const execution: string[][] = [], authorization: string[][] = [];
  for (let i = 0; i < args.length; i++) {
    const option = args[i]!, separator = option.indexOf('=');
    const key = separator < 0 ? option : option.slice(0, separator);
    if (key === '--append-system-prompt') {
      // A split prompt consumes exactly one value, even when the text begins with '-'.
      if (separator < 0) i++;
      continue;
    }
    const group = separator < 0 ? [key] : [key, option.slice(separator + 1)];
    while (i + 1 < args.length && !args[i + 1]!.startsWith('-')) group.push(args[++i]!);
    if (['--session-id', '--resume', '--input-format', '--output-format', '--include-partial-messages',
      '--verbose', '--replay-user-messages'].includes(key)) continue;
    if (['--permission-mode', '--permission-prompt-tool', '--allowedTools', '--disallowedTools', '--tools',
      '--strict-mcp-config', '--mcp-config', '--dangerously-skip-permissions'].includes(key)) authorization.push(group);
    else execution.push(group);
  }
  // Distinct switches commute. Keep the SDK's precedence for repeated switches and their values.
  for (const options of [execution, authorization]) options.sort(([a], [b]) => a! < b! ? -1 : a! > b! ? 1 : 0);
  const work = { executable: config.executable, profile: config.configDir, workspace, cwd, options: execution };
  const policy = { options: authorization, hooks: Object.keys(hooks).sort(),
    matchers: hooks.PreToolUse.map(hook => hook.matcher ?? ''), permission: 'canUseTool', mcp: 'rawdesk' };
  return { model: config.model, executionDigest: claudePromptDigest(canonicalJson(work)),
    authorizationDigest: claudePromptDigest(canonicalJson(policy)) };
}

// Native preparation has no system/init model. Both receipts attest the selected launch model.
export function claudeResumeEvidence(context: ClaudeOpeningContext, _model: string | undefined, sourceRef: string): ResumeEvidence | undefined {
  const launch = context.launch.resume;
  if (!launch) return;
  const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
  return { version: 1, sourceRef,
    executionDigest: digest([launch.executionDigest, launch.model]),
    authorizationDigest: launch.authorizationDigest };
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

export function claudeOpened(context: ClaudeOpeningContext, config: {
  workspaceIdentity: D.ResolvedWorkspace; accountRef: string; accountConfigVersion: string; settingsVersion: string;
}, target: D.VendorRoundRef, openRequestId: string, init: {
  cwd?: string; claude_code_version?: string; model?: string; uuid: string;
}): [WithoutHeader<D.RoundOpenedV2>, WithoutHeader<D.RoundActivity>] {
  const { launch, runtime, session, appliedSettings } = context;
  const { resume: _resume, ...recordedLaunch } = launch;
  const { accountRef, accountConfigVersion, settingsVersion, workspaceIdentity } = config;
  const sourceRef = target.vendorSessionId + '/' + init.uuid;
  const resumeEvidence = claudeResumeEvidence(context, undefined, sourceRef);
  const first = appliedSettings?.firstEffectiveRound;
  const effective = first && first.sessionId === target.round.sessionId &&
    first.occupancyGeneration === target.round.occupancyGeneration && isDeepStrictEqual(first.role, target.round.role) &&
    appliedSettings.settingsVersion === settingsVersion && appliedSettings.promptDigest === launch.promptDigest &&
    appliedSettings.sourceRef;
  const settings: D.SettingsEvidence = effective
    ? { state: 'effective', settingsVersion, firstEffectiveRound: first, sourceRef: appliedSettings.sourceRef }
    : { state: 'submitted', settingsVersion, sourceRef };
  return [{
    kind: 'driver.roundOpenedV2', target, session, openRequestId, sourceRef, settings, workspaceIdentity,
    ...(resumeEvidence && { resumeEvidence }),
    ...(init.model && { actualModel: init.model }),
    runtime: { ...runtime, accountRef, accountConfigVersion, actualDriverVersion: launch.sdkVersion,
      ...(init.claude_code_version && { actualExecutableVersion: init.claude_code_version }) },
  }, {
    kind: 'driver.activity', target, sourceRef: sourceRef + '/init', activity: { kind: 'vendorEvent' },
    body: JSON.stringify({ type: 'system', subtype: 'init', cwd: init.cwd, launch: recordedLaunch, workspaceIdentity }),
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
