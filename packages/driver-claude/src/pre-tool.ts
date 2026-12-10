import { isDeepStrictEqual } from 'node:util';
import type { HookCallbackMatcher, HookInput, HookJSONOutput, PreToolUseHookInput, SDKControlRequest } from '@anthropic-ai/claude-agent-sdk';
import type { ApprovalPending } from '@rawdesk/contracts/driver';
import { parameterDigest, type ClaudeRound } from './events.js';

const matcherSeconds = 10_800;

// The SDK callback receives the tool ID but omits the envelope's request_id.
// Keep the deadline alongside Task-9's checkpoint, outside the wire LiveRound.
export type PreToolRound = ClaudeRound & {
  preToolUse?: { vendorRequestId: string; cwd: string; deadlineMs: number }[];
};

function validInput(input: HookInput, toolUseId: string | undefined): input is PreToolUseHookInput & { tool_input: Record<string, unknown> } {
  return input?.hook_event_name === 'PreToolUse' &&
    [input.session_id, input.tool_use_id, input.cwd, input.tool_name].every(id => typeof id === 'string' && id.length > 0) &&
    (toolUseId === undefined || toolUseId === input.tool_use_id) &&
    input.tool_input !== null && typeof input.tool_input === 'object' && !Array.isArray(input.tool_input);
}

export const claudeVendorQuestionTool = 'AskUserQuestion';
export const claudeVendorQuestionDenial = '不要使用厂商自带提问框 AskUserQuestion，请改用 inbox_ask 给老板发提问卡。';

// Call inside the raw-frame checkpoint transaction, before yielding the bytes to the SDK.
export function recordPreToolUse(round: PreToolRound, frame: SDKControlRequest, observedAtMs: number): Omit<ApprovalPending, 'header'>[] {
  const req = frame.request;
  if (req.subtype !== 'hook_callback' || !validInput(req.input, req.tool_use_id)) return [];
  const input = req.input;
  if (input.tool_name === claudeVendorQuestionTool) return [];
  const { target, pendingRequests } = round.live;
  const vendorRequestId = frame.request_id;
  const toolCallId = input.tool_use_id;
  if (typeof vendorRequestId !== 'string' || !vendorRequestId || input.session_id !== target.vendorSessionId) return [];
  const pendingIds = new Set(pendingRequests.map(p => p.vendorRequestId));
  if (pendingIds.has(vendorRequestId)) return [];
  const digest = parameterDigest(input.tool_name, input.tool_input);
  round.preToolUse = (round.preToolUse ?? []).filter(hook => pendingIds.has(hook.vendorRequestId));
  round.preToolUse.push({ vendorRequestId, cwd: input.cwd, deadlineMs: observedAtMs + matcherSeconds * 1000 });
  pendingRequests.push({ vendorRequestId, toolCallId, parameterDigest: digest });
  return [{ kind: 'driver.approvalPending', target, vendorRequestId, toolCallId, parameterDigest: digest, toolName: input.tool_name, input: input.tool_input,
    sourceRef: target.vendorSessionId + '/' + vendorRequestId }];
}

export interface PreToolCall {
  sessionId: string;
  toolUseId: string;
  cwd: string;
  tool: string;
  input: Record<string, unknown>;
  signal: AbortSignal;
}

export function allowPreToolUse(updatedInput?: Record<string, unknown>) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow',
    ...(updatedInput && { updatedInput }) } } as const satisfies HookJSONOutput;
}

export function denyPreToolUse(reason: string) {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } } as const satisfies HookJSONOutput;
}

export type PreToolDecision = 'unlisted' | ReturnType<typeof allowPreToolUse | typeof denyPreToolUse>;
export type PreToolUseHooks = { PreToolUse: [HookCallbackMatcher] };

export function wrapperInput(original: Record<string, unknown>, token: string) {
  if (typeof original.command !== 'string' || !/^[a-f0-9]{32}$/.test(token)) throw new Error('Invalid wrapper binding');
  return { ...original, command: 'RAWDESK_TOOL_CALL=' + token + ' ' + original.command.trimStart() };
}

function checkedOutput(decision: PreToolDecision, input: PreToolUseHookInput & { tool_input: Record<string, unknown> }): HookJSONOutput {
  if (decision === 'unlisted') return {};
  const fields = decision.hookSpecificOutput;
  if (fields.permissionDecision === 'allow' && isDeepStrictEqual(decision, allowPreToolUse())) return allowPreToolUse();
  if (fields.permissionDecision === 'allow' && fields.updatedInput && input.tool_name === 'Bash') {
    const command = fields.updatedInput.command;
    const token = typeof command === 'string' && /^RAWDESK_TOOL_CALL=([a-f0-9]{32}) /.exec(command)?.[1];
    if (token) {
      const output = allowPreToolUse(wrapperInput(input.tool_input, token));
      if (isDeepStrictEqual(decision, output)) return output;
    }
  }
  if (fields.permissionDecision === 'deny' && typeof fields.permissionDecisionReason === 'string' && fields.permissionDecisionReason.trim()) {
    const output = denyPreToolUse(fields.permissionDecisionReason);
    if (isDeepStrictEqual(decision, output)) return output;
  }
  throw new Error('Invalid Claude PreToolUse decision');
}

// Install as query.options.hooks when the trusted host creates this SDK session.
export function preToolUseHooks(decide: (call: PreToolCall) => Promise<PreToolDecision>): PreToolUseHooks {
  return { PreToolUse: [{ timeout: matcherSeconds, hooks: [async (input, toolUseId, context) => {
    try {
      if (!validInput(input, toolUseId)) throw new Error('Invalid Claude PreToolUse request');
      const { signal } = context;
      signal.throwIfAborted();
      if (input.tool_name === claudeVendorQuestionTool) return denyPreToolUse(claudeVendorQuestionDenial);
      const decision = await decide({ sessionId: input.session_id, toolUseId: input.tool_use_id, cwd: input.cwd,
        tool: input.tool_name, input: input.tool_input, signal });
      signal.throwIfAborted();
      return checkedOutput(decision, input);
    } catch {
      return denyPreToolUse('无法核实本次审批，未执行。');
    }
  }] }] };
}
