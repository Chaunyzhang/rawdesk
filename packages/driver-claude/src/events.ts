import { createHash } from 'node:crypto';
import type { PermissionUpdate, SDKAssistantMessageError, SDKControlRequest, SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import type * as D from '@rawdesk/contracts/driver';
import type { RoleMcpServer } from '@rawdesk/contracts/harness';
import { observeActivity, type ActivityOwners } from './activity.js';
import { claudeOpened, type ClaudeOpeningContext, type ClaudeWindow, type ClaudeWindowUnit } from './capabilities.js';
import { claudePermissionModes } from './permission-modes.js';
import { recordPreToolUse } from './pre-tool.js';

type WithoutHeader<T> = T extends unknown ? Omit<T, 'header'> : never;
export type RoundReport = WithoutHeader<D.RoundOpenedV2 | D.VendorAccepted | D.InputConsumed |
  D.CancelReady | D.RoundActivity | D.ToolProgress | D.ToolResult | D.DriverUsage | D.RoundTerminal | D.ApprovalPending | D.VendorReply | D.ControlResponse |
  import('@rawdesk/contracts/round').SpeechDraftReport>;

// result.modelUsage is cumulative for a Claude query, across all its turns.
export interface ModelUsageSnapshot {
  sessionEpoch: string;
  sourceId: string;
  models: Record<string, D.TokenUsage>;
  resultIndex?: number;
}

export type ResultUsage = ModelUsageSnapshot & { basis: D.UsageBasis; sourceSequence: number };
type ResultReadings = (snapshot: ResultUsage | undefined) => D.UsageReading[];

export function usageEpoch(sessionId: string, generation: number) {
  return JSON.stringify([sessionId, generation]);
}

export interface ClaudeRound {
  hasSpeech?: boolean;
  streamMessageId?: string;
  streamDrafts?: Record<string, string>;
  // When the main loop's current thinking block started streaming; set by content_block_start, cleared when the block is finished.
  thinkingStartedAtMs?: number;
  // How long each finished thinking block took, oldest first; the assistant message that carries the block takes its duration.
  // A block is finished at whichever comes first: the assistant message carrying it (Claude Code 2.1.316 sends that before the
  // stream's content_block_stop) or content_block_stop.
  thinkingMs?: number[];
  live: D.LiveRound;
  openRequestId: string;
  promptId: string;
  messageIds: string[];
  accepted: boolean;
  consumed: boolean;
  model: string;
  accountRef: string;
  // The observed main-loop model. Null once result.usage cannot cover this round.
  terminalUsageModel?: string | null;
  assistantFailure?: { reason: SDKAssistantMessageError; requestId?: string };
  quotaRejected?: boolean;
  usage: Record<string, D.TokenUsage>;
}

export interface AppliedConfig {
  cwd: string;
  tree: D.TreeRef;
  workspaceIdentity: D.ResolvedWorkspace;
  accountRef: string;
  accountConfigVersion: string;
  settingsVersion: string;
  driverVersion: string;
  opening?: ClaudeOpeningContext;
  // The role's chosen MCP servers handed to this CLI, and those left out with the reason. Absent when the host does not know.
  roleMcp?: { servers: readonly RoleMcpServer[]; withheld: readonly D.MCPConnection[] };
  // The role's chosen permission mode. In a mode that asks, can_use_tool is put to the owner.
  permissionMode?: string;
  // Returns true when PreToolUse for this exact tool call was already released by a signed owner approval,
  // so the subsequent can_use_tool skips opening a second card.
  ownerApproved?(toolCallId: string, parameterDigest: string): boolean;
  accountState?(report: Omit<D.AccountReport, 'header'>): void;
  windowUnit?(window: ClaudeWindow): ClaudeWindowUnit | undefined;
}

export function tokens(raw: { input_tokens?: number; output_tokens?: number;
  cache_read_input_tokens?: number | null; cache_creation_input_tokens?: number | null }): D.TokenUsage {
  const result: D.TokenUsage = {};
  if (raw.input_tokens != null) result.input = raw.input_tokens;
  if (raw.output_tokens != null) result.output = raw.output_tokens;
  if (raw.cache_read_input_tokens != null) result.cacheRead = raw.cache_read_input_tokens;
  if (raw.cache_creation_input_tokens != null) result.cacheCreation = raw.cache_creation_input_tokens;
  return result;
}

export function resultUsageSnapshot(msg: SDKResultMessage, target: D.VendorRoundRef,
  basis: D.UsageBasis, sourceSequence: number): ResultUsage | undefined {
  const entries = Object.entries(msg.modelUsage ?? {});
  if (!entries.length) return undefined;
  const models = Object.fromEntries(entries.map(([name, usage]) => [name, {
    input: usage.inputTokens, output: usage.outputTokens,
    cacheRead: usage.cacheReadInputTokens, cacheCreation: usage.cacheCreationInputTokens,
  }]));
  return { sessionEpoch: usageEpoch(target.vendorSessionId, target.vendorConnectionGeneration),
    sourceId: basis.sourceRef, sourceSequence, basis, models,
    ...(msg.result_index === undefined ? {} : { resultIndex: msg.result_index }) };
}

function windowEvidence(info: object, accountRef: string, basis: D.UsageBasis, unitFor?: AppliedConfig['windowUnit']) {
  const readings: D.WindowReading[] = [];
  const unconverted: ClaudeWindow[] = [];
  // unifiedWindows is present on the 2.1.316 wire but omitted from the 0.3.316 declaration.
  if (!('unifiedWindows' in info) || !info.unifiedWindows || typeof info.unifiedWindows !== 'object') return { readings, unconverted };
  for (const [windowId, window] of Object.entries(info.unifiedWindows)) {
    if (!window || typeof window.utilization !== 'number' || !Number.isFinite(window.utilization)) continue;
    const raw = { accountRef, windowId, utilization: window.utilization,
      ...(typeof window.resetsAt === 'number' && { resetsAt: window.resetsAt }) };
    const unit = unitFor?.(raw);
    const usedBps = Math.round(raw.utilization * (unit === 'percent' ? 100 : 10000));
    if (usedBps < 0 || usedBps > 10000) {
      unconverted.push(raw);
      continue;
    }
    readings.push({ accountRef, windowId, usedBps, basis: unit ? basis : {
      ...basis, kind: 'estimated', confidence: 'low',
      reason: `Claude unifiedWindows.utilization 原值为 ${raw.utilization}，暂按比例换算，待同账号同窗口 /usage 核对`,
    } });
  }
  return { readings, unconverted };
}

function terminalFailure(round: ClaudeRound, msg: SDKResultMessage): D.TerminalFailure {
  const api = msg.subtype === 'success';
  const assistant = api || msg.terminal_reason === 'api_error' ? round.assistantFailure : undefined;
  const reason = api ? msg.result : msg.errors.filter(Boolean).join('\n');
  const startup = msg.subtype !== 'success' ? msg.startup_failure_reason : undefined;
  const vendorReason = reason || assistant?.reason || startup || msg.terminal_reason || msg.subtype;
  const login = assistant?.reason === 'authentication_failed' || startup === 'gateway_signin_required' ||
    (api && msg.api_error_status === 401);
  const quota = assistant?.reason === 'billing_error' ||
    (round.quotaRejected && (assistant?.reason === 'rate_limit' || (api && msg.api_error_status === 429)));
  return { code: login ? 'ACCOUNT_LOGIN_REQUIRED' : quota ? 'ACCOUNT_QUOTA_EXHAUSTED' : 'VENDOR_ERROR',
    ...(!login && quota && { quotaConfirmed: round.quotaRejected === true }),
    ...(!login && !quota && (assistant?.reason === 'rate_limit' || api && msg.api_error_status === 429) && { rateLimited: true }),
    vendorReason, evidenceLevel: 'direct', ...(assistant?.requestId && { vendorRequestId: assistant.requestId }) };
}

// Usage belongs to the active consumption, including late output from a child of an earlier turn.
export function assistantUsage(round: ClaudeRound, msg: Extract<SDKMessage, { type: 'assistant' }>, sequence: number, observedAtMs: number): RoundReport[] {
  const { target, consumptionId } = round.live;
  if (msg.parent_tool_use_id != null ||
      (round.terminalUsageModel !== undefined && round.terminalUsageModel !== msg.message.model)) {
    round.terminalUsageModel = null;
  } else {
    round.terminalUsageModel = msg.message.model;
  }
  if (!msg.message.usage) return [];
  if (!msg.parent_tool_use_id) round.model = msg.message.model;
  const sourceId = JSON.stringify([target.vendorSessionId, msg.message.id, msg.request_id ?? null]);
  const counts = tokens(msg.message.usage);
  const previous = round.usage[sourceId];
  const merged = { ...previous };
  let changed = false;
  for (const key of Object.keys(counts) as (keyof D.TokenUsage)[]) {
    const value = counts[key]!;
    if (value > (merged[key] ?? -1)) { merged[key] = value; changed = true; }
  }
  if (changed) {
    round.usage[sourceId] = merged;
    return [{ kind: 'driver.usage', target, reading: { consumptionId, model: msg.message.model,
      sourceId, sourceSequence: sequence, basis: { kind: 'reported', observedAtMs, sourceRef: target.vendorSessionId + '/' + msg.uuid }, tokens: merged } }];
  }
  return [];
}

export function claudeReceivedPrompt(msg: SDKMessage, promptId: string): boolean {
  if (msg.type !== 'user' || msg.uuid !== promptId || msg.parent_tool_use_id != null) return false;
  // On the CLI pipe the replay can be the original user envelope. Its input UUID
  // was allocated by this host before submit. Tool results have their own UUID.
  return ('isReplay' in msg && msg.isReplay) || (msg.message?.role === 'user' &&
    (typeof msg.message.content === 'string' || (Array.isArray(msg.message.content) &&
      msg.message.content[0]?.type === 'text' && msg.message.content.every(block => block.type === 'text' || block.type === 'image'))));
}

export function claudeInputEcho(msg: SDKMessage, promptId: string): boolean {
  if (msg.type !== 'assistant' && msg.type !== 'result') return false;
  if (msg.user_message_uuid !== promptId && !msg.user_message_uuids?.includes(promptId)) return false;
  if (msg.type === 'assistant') return msg.parent_tool_use_id == null && !msg.error;
  if (msg.subtype !== 'success' && msg.startup_failure_reason) return false;
  if (msg.terminal_reason === 'aborted_tools' || msg.terminal_reason === 'aborted_streaming') return msg.num_turns > 0;
  // A delivery error can echo the UUID of an input that never reached a model.
  return (msg.subtype === 'success' && !msg.is_error) || msg.num_turns > 0;
}

// Called in tree sequence order, on complete CLI records. The caller commits the reports,
// updated round state and raw position together. Replaying a committed sequence skips all three.
export function translateMessage(round: ClaudeRound, config: AppliedConfig, msg: SDKMessage,
  sequence: number, observedAtMs: number, resultReadings?: ResultReadings, owners?: ActivityOwners): RoundReport[] {
  const { target, consumptionId } = round.live;
  if (msg.session_id !== target.vendorSessionId || !msg.uuid) return [];
  if (msg.type === 'conversation_reset') {
    resultReadings?.(undefined);
    return [];
  }
  const echoes = 'user_message_uuids' in msg ? msg.user_message_uuids : undefined;
  const echo = 'user_message_uuid' in msg ? msg.user_message_uuid : undefined;
  if ((echo || echoes?.length) && echo !== round.promptId && !echoes?.includes(round.promptId)) return [];

  const sourceRef = target.vendorSessionId + '/' + msg.uuid;
  const basis: D.UsageBasis = { kind: 'reported', observedAtMs, sourceRef };
  const reading = (sourceId: string, counts: D.TokenUsage): D.UsageReading => ({
    consumptionId, model: round.model, sourceId, sourceSequence: sequence, basis, tokens: counts,
  });
  const reports: RoundReport[] = [];
  if (msg.type === 'system' && msg.subtype === 'init') {
    round.model = msg.model;
    if (config.opening) reports.push(...claudeOpened(config.opening, config, target, round.openRequestId, msg));
  }
  const [firstMail, ...otherMail] = round.messageIds;
  const wasRegistered = round.accepted || round.consumed;
  if (claudeReceivedPrompt(msg, round.promptId) && !round.accepted && !round.consumed) {
    round.accepted = true;
    if (firstMail !== undefined) reports.push({ kind: 'driver.accepted', target, evidenceRef: sourceRef,
      vendorRequestId: round.promptId, messageIds: [firstMail, ...otherMail] });
  }
  if (!round.consumed && claudeInputEcho(msg, round.promptId)) {
    round.consumed = true;
    if (firstMail !== undefined) reports.push({ kind: 'driver.consumed', target, evidenceRef: sourceRef,
      vendorRequestId: round.promptId, messageIds: [firstMail, ...otherMail] });
  }
  if (!wasRegistered && (round.accepted || round.consumed) && msg.type !== 'result') {
    reports.push({ kind: 'driver.cancelReady', target, evidenceRef: sourceRef });
  }
  if (msg.type === 'stream_event' && !msg.parent_tool_use_id && msg.event.type === 'message_start') {
    if (round.streamDrafts) {
      const prefix = msg.event.message.id + ':';
      for (const key of Object.keys(round.streamDrafts)) {
        if (!key.startsWith(prefix)) delete round.streamDrafts[key];
      }
      if (!Object.keys(round.streamDrafts).length) delete round.streamDrafts;
    }
    round.streamMessageId = msg.event.message.id;
    // A new API message: durations left from the last one belong to blocks that never arrived.
    delete round.thinkingStartedAtMs;
    delete round.thinkingMs;
  }
  if (msg.type === 'stream_event' && !msg.parent_tool_use_id && msg.event.type === 'content_block_delta' &&
      msg.event.delta.type === 'text_delta' && msg.event.delta.text) {
    const segmentId = round.streamMessageId ? round.streamMessageId + ':' + msg.event.index : String(msg.event.index);
    (round.streamDrafts ??= {})[segmentId] = (round.streamDrafts[segmentId] ?? '') + msg.event.delta.text;
    reports.push({ kind: 'driver.speechDraft', target, segmentId,
      delta: msg.event.delta.text, sequence, observedAtMs });
  }
  if (msg.type === 'stream_event' && !msg.parent_tool_use_id && msg.event.type === 'content_block_start' &&
      (msg.event.content_block.type === 'thinking' || msg.event.content_block.type === 'redacted_thinking')) {
    round.thinkingStartedAtMs = observedAtMs;
  }
  const finishesThinking = round.thinkingStartedAtMs !== undefined && (
    (msg.type === 'stream_event' && !msg.parent_tool_use_id && msg.event.type === 'content_block_stop') ||
    (msg.type === 'assistant' && !msg.parent_tool_use_id &&
      (msg.message.content ?? []).some(block => block.type === 'thinking' || block.type === 'redacted_thinking')));
  if (finishesThinking) {
    (round.thinkingMs ??= []).push(Math.max(0, observedAtMs - round.thinkingStartedAtMs!));
    delete round.thinkingStartedAtMs;
  }
  if (msg.type === 'stream_event' && !msg.parent_tool_use_id && msg.event.type === 'message_stop') {
    delete round.streamMessageId;
  }
  reports.push(...observeActivity(msg, sequence, target, owners, msg.type === 'assistant' && !msg.parent_tool_use_id ? round : undefined));
  if (reports.some(report => report.kind === 'driver.activity' && report.activity?.kind === 'speech' &&
      !report.activity.parentToolCallId && report.body && report.target.round.attemptId === target.round.attemptId)) round.hasSpeech = true;
  if (msg.type === 'assistant') {
    if (msg.parent_tool_use_id == null) {
      if (msg.error) round.assistantFailure = { reason: msg.error, ...(msg.request_id && { requestId: msg.request_id }) };
      else delete round.assistantFailure;
      if (round.streamDrafts && Array.isArray(msg.message?.content) &&
          msg.message.content.some(block => block.type === 'text' && block.text)) {
        const prefix = msg.message.id + ':';
        for (const key of Object.keys(round.streamDrafts)) {
          if (key.startsWith(prefix) || !key.includes(':')) delete round.streamDrafts[key];
        }
        if (!Object.keys(round.streamDrafts).length) delete round.streamDrafts;
      }
    }
    reports.push(...assistantUsage(round, msg, sequence, observedAtMs));
  }
  if (msg.type === 'rate_limit_event') {
    const info = msg.rate_limit_info;
    round.quotaRejected = info.status === 'rejected' && (!!info.rateLimitType || info.errorCode === 'credits_required');
    const { readings, unconverted } = windowEvidence(info, round.accountRef, basis, config.windowUnit);
    if (config.opening && ['allowed', 'allowed_warning', 'rejected'].includes(info.status)) {
      const retryAtMs = typeof info.resetsAt === 'number' && info.resetsAt >= 0 && Number.isSafeInteger(info.resetsAt * 1000) ? info.resetsAt * 1000 : undefined;
      config.accountState?.({ kind: 'driver.accountState', session: config.opening.session, target,
        account: { accountRef: round.accountRef, observedAtMs, sourceRef, state: info.status === 'rejected' ? 'cooldown' : 'available',
          ...(info.status === 'rejected' && retryAtMs !== undefined && { retryAtMs }), ...(readings.length && { windows: readings }) } });
    }
    if (readings.length) reports.push({ kind: 'driver.usage', target,
      reading: { ...reading(sourceRef, {}), accountWindows: readings } });
    if (unconverted.length) reports.push({ kind: 'driver.activity', target, sourceRef: sourceRef + '/windows',
      activity: { kind: 'vendorEvent' }, body: JSON.stringify({
        reason: 'Claude 额度换算超出百分比范围，保留原始读数，待同账号同窗口 /usage 核对。',
        windows: unconverted,
      }) });
  }
  if (msg.type === 'result') {
    const interrupted = msg.terminal_reason === 'aborted_tools' || msg.terminal_reason === 'aborted_streaming';
    const state = interrupted ? 'interrupted' : msg.subtype === 'success' && !msg.is_error ? 'completed' : 'failed';
    const snapshot = resultUsageSnapshot(msg, target, basis, sequence);
    for (const modelReading of resultReadings?.(snapshot) ?? []) {
      reports.push({ kind: 'driver.usage', target, reading: modelReading });
    }
    if (round.streamDrafts) {
      for (const [segmentId, body] of Object.entries(round.streamDrafts)) {
        if (body) round.hasSpeech = true;
        if (body) reports.push({ kind: 'driver.activity', target, sourceRef: sourceRef + '/speech/' + segmentId,
          activity: { kind: 'speech' }, body });
      }
      delete round.streamDrafts;
    }
    delete round.streamMessageId;
    reports.push({ kind: 'driver.terminal', target, sourceRef, state, activityVersion: 1,
      ...(state === 'failed' && { error: terminalFailure(round, msg) }),
      ...(msg.subtype === 'success' && !round.hasSpeech && { finalText: msg.result }),
      ...(!snapshot && msg.usage && round.terminalUsageModel ? {
        reading: { ...reading(sourceRef, tokens(msg.usage)), model: round.terminalUsageModel },
      } : {}) });
    delete round.assistantFailure;
    delete round.quotaRejected;
  }
  return reports;
}

export function parameterDigest(tool: string, input: Record<string, unknown>): string {
  const canonical = JSON.stringify({ tool, input }, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, Reflect.get(value, key)]));
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function withdrawRequest(round: ClaudeRound, id: string, outcome: D.Outcome): RoundReport[] {
  const requests = round.live.pendingRequests;
  const index = requests.findIndex(item => item.vendorRequestId === id);
  if (index < 0) return [];
  requests.splice(index, 1);
  return [{ kind: 'driver.vendorReply', target: round.live.target, vendorRequestId: id, outcome,
    sourceRef: round.live.target.vendorSessionId + '/' + id + '/' + outcome }];
}

export function claudeAsksOwner(mode: string | undefined): boolean {
  return claudePermissionModes.find(row => row.mode === mode)?.asks !== false;
}

function suggestionLabel(suggestion: PermissionUpdate): string {
  if (suggestion.type === 'setMode') return `Approve and set mode: ${suggestion.mode}`;
  if ('rules' in suggestion && suggestion.rules.length) {
    const scope = suggestion.rules.map(r => r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName).join(', ');
    const verb = suggestion.type === 'removeRules' ? 'Remove rule'
      : suggestion.behavior === 'deny' ? 'Always deny' : suggestion.behavior === 'ask' ? 'Always ask' : 'Always allow';
    return `${verb}: ${scope} (${suggestion.destination})`;
  }
  if ('directories' in suggestion && suggestion.directories.length) {
    return `${suggestion.type === 'removeDirectories' ? 'Remove directory' : 'Allow directory'}: ${suggestion.directories.join(', ')} (${suggestion.destination})`;
  }
  return `${suggestion.type} (${suggestion.destination})`;
}

export function claudeApprovalPresentation(req: {
  tool_name: string;
  permission_suggestions?: PermissionUpdate[];
  blocked_path?: string;
  decision_reason?: string;
  title?: string;
  display_name?: string;
  description?: string;
}) {
  const options: [D.ApprovalOption, ...D.ApprovalOption[]] = [
    { optionId: 'allow', label: req.tool_name === 'ExitPlanMode' ? 'Approve plan' : 'Allow', kind: 'allow_once' },
  ];
  const seen = new Set<string>(['allow', 'deny']);
  for (let i = 0; i < (req.permission_suggestions?.length ?? 0); i++) {
    const suggestion = req.permission_suggestions![i]!;
    const baseId = suggestion.type === 'setMode' ? `setMode:${suggestion.mode}`
      : 'behavior' in suggestion && suggestion.behavior === 'deny' ? `deny_suggestion:${i}` : `allow_suggestion:${i}`;
    const optionId = seen.has(baseId) ? `${baseId}:${i}` : baseId;
    seen.add(optionId);
    const kind: D.ApprovalOption['kind'] = 'behavior' in suggestion && suggestion.behavior === 'deny' ? 'reject_always' : 'allow_always';
    options.push({ optionId, label: suggestionLabel(suggestion), kind, payload: { updatedPermissions: [suggestion] } });
  }
  options.push({ optionId: 'deny', label: 'Deny', kind: 'reject_once' });
  const title = req.title ?? req.display_name;
  const description = req.description ?? req.decision_reason;
  return {
    options,
    supportsMessage: true,
    ...(typeof title === 'string' && title && { title }),
    ...(typeof description === 'string' && description && { description }),
    ...(typeof req.blocked_path === 'string' && req.blocked_path && { blockedPath: req.blocked_path }),
  };
}

export type ClaudeOutputRecord = SDKMessage | SDKControlRequest | { type: 'control_cancel_request'; request_id: string };

export function translateLine(round: ClaudeRound, config: AppliedConfig, line: string | ClaudeOutputRecord,
  sequence: number, observedAtMs: number, resultReadings?: ResultReadings, owners?: ActivityOwners): RoundReport[] {
  const msg: ClaudeOutputRecord = typeof line === 'string' ? JSON.parse(line) : line;
  if (msg.type === 'control_cancel_request') return withdrawRequest(round, msg.request_id, 'cancelled');
  if (msg.type !== 'control_request') return translateMessage(round, config, msg, sequence, observedAtMs, resultReadings, owners);
  const req = msg.request;
  if (req.subtype === 'hook_callback') return recordPreToolUse(round, msg, observedAtMs);
  if (req.subtype !== 'can_use_tool') return [];
  const vendorRequestId = msg.request_id;
  const toolCallId = req.tool_use_id;
  const digest = parameterDigest(req.tool_name, req.input);
  if (round.live.pendingRequests.some(item => item.vendorRequestId === vendorRequestId)) return [];
  round.live.pendingRequests.push({ vendorRequestId, toolCallId, parameterDigest: digest });
  // PreToolUse already checked the owner's list for this call. Claude asks here only when its mode wants the user
  // and PreToolUse was not already released by a signed owner approval for this exact call.
  const ask = claudeAsksOwner(config.permissionMode) && !config.ownerApproved?.(toolCallId, digest);
  return [{ kind: 'driver.approvalPending', target: round.live.target, vendorRequestId, toolCallId,
    parameterDigest: digest, toolName: req.tool_name, input: req.input, sourceRef: round.live.target.vendorSessionId + '/' + vendorRequestId,
    ...claudeApprovalPresentation(req),
    ...(ask && { ownerAsk: true, brakeChecked: true }) }];
}
