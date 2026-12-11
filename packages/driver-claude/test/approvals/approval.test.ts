import type { SDKControlResponse, PreToolUseHookInput } from '@anthropic-ai/claude-agent-sdk';
import { expect, it } from 'vitest';
import { translateClaudeControlLine } from '../../src/control.js';
import { type AppliedConfig, type ClaudeRound } from '../../src/events.js';
import { allowPreToolUse, preToolUseHooks } from '../../src/pre-tool.js';
import { listedPermissions } from '../../src/reattach.js';

const role = { deviceId: 'desk', instanceId: 'instance', worldId: 'world', roleId: 'editor' };
const target = { round: { role, sessionId: 'seat-session', occupancyGeneration: 1, roundId: 'round', attemptId: 'original' },
  vendorSessionId: 'claude-session', vendorConnectionGeneration: 1 };
const config: AppliedConfig = { cwd: '/work', tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 },
  workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, fileId: 'f', volumeId: 'v' },
  accountRef: 'account', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316' };
const input: PreToolUseHookInput = { session_id: target.vendorSessionId, cwd: config.cwd, transcript_path: '/fixture/transcript',
  hook_event_name: 'PreToolUse', tool_use_id: 'tool-call', tool_name: 'Bash', tool_input: { command: 'echo marker' },
  permission_mode: 'default' };

function active(): ClaudeRound {
  return { live: { target, consumptionId: 'charge', pendingRequests: [] }, openRequestId: 'open', promptId: 'prompt',
    messageIds: ['mail'], model: 'main-model', accountRef: 'account', accepted: true, consumed: true, usage: {} };
}

function output(round: ClaudeRound, frame: object) {
  return translateClaudeControlLine(round, config, JSON.stringify(frame), 1, 1000);
}

it('uses the formal PreToolUse matcher and answers explicitly deny if expiry precedes the original reply', async () => {
  const expired = new AbortController();
  const hooks = preToolUseHooks(async () => {
    expired.abort(new DOMException('expired', 'TimeoutError'));
    return allowPreToolUse();
  });
  expect(hooks.PreToolUse[0].timeout).toBe(2_147_483);
  const answer = await hooks.PreToolUse[0].hooks[0]!(input, 'tool-call', { signal: expired.signal });
  expect(answer).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny' } });
});

it('replays the original request withdrawing after an orphaned hook, then gives a repeat call a new binding', () => {
  const round = active();
  const callback = { type: 'control_request', request_id: 'original-hook', request: {
    subtype: 'hook_callback', callback_id: 'old-callback', tool_use_id: 'tool-call', input,
  } };
  const [pending] = output(round, callback);
  expect(pending).toMatchObject({ kind: 'driver.approvalPending', target, vendorRequestId: 'original-hook', toolCallId: 'tool-call' });
  expect(output(round, callback)).toEqual([]);
  const initialize = { type: 'control_response', response: { subtype: 'success', request_id: 'new-init', response: {},
    pending_permission_requests: [] } } satisfies SDKControlResponse;
  expect(listedPermissions(initialize, 'new-init')).toEqual([]);
  // Task-25's receiving host marks the missing old hook unconfirmed. When the
  // cancel arrives during initialize, it withdraws the old request once.
  expect(output(round, { type: 'control_cancel_request', request_id: 'original-hook' })).toEqual([
    expect.objectContaining({ kind: 'driver.vendorReply', target, vendorRequestId: 'original-hook', outcome: 'cancelled' }),
  ]);
  expect(round.live.pendingRequests).toEqual([]);
  const [retry] = output(round, { ...callback, request_id: 'next-hook' });
  expect(retry).toMatchObject({ kind: 'driver.approvalPending', target, vendorRequestId: 'next-hook' });
});

it.each([
  { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'tool-call', input: input.tool_input },
  { subtype: 'hook_callback', callback_id: 'callback', input },
])('records late $subtype on the original attempt even after its active record is removed', request => {
  const round = active();
  round.live.target = { ...target, round: { ...target.round, attemptId: 'new-attempt' } };
  const session = { vendorSessionId: target.vendorSessionId, vendorConnectionGeneration: target.vendorConnectionGeneration,
    activityOwners: { calls: { '/tool-call': { name: 'Bash', target } }, tasks: {} } };
  const line = JSON.stringify({ type: 'control_request', request_id: 'late-request', request });
  for (const current of [round, undefined]) {
    const result = translateClaudeControlLine(current, config, line, 2, 1000, undefined, session);
    expect(result).toEqual([expect.objectContaining({
      kind: 'driver.activity', target, sourceRef: 'claude-session/late-request/approval',
      activity: { kind: 'approval', toolCallId: 'tool-call', toolName: 'Bash' },
    })]);
    const [report] = result;
    if (report?.kind !== 'driver.activity') throw new Error('Missing original approval activity');
    expect(JSON.parse(report.body)).toEqual({
      vendorRequestId: 'late-request', reason: '原尝试已结束，请求未交老板，宿主按不匹配拒绝。',
    });
  }
  expect(round.live.pendingRequests).toEqual([]);
});

it('preserves multi-option suggestions (including ExitPlanMode setMode), metadata, and supportsMessage on can_use_tool', () => {
  const round = active();
  const [pending] = output(round, {
    type: 'control_request',
    request_id: 'plan-req',
    request: {
      subtype: 'can_use_tool',
      tool_name: 'ExitPlanMode',
      tool_use_id: 'plan-call',
      input: { plan: 'Step 1' },
      title: 'Exit plan mode',
      description: 'Ready to implement',
      blocked_path: '/work/plan.md',
      permission_suggestions: [
        { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
        { type: 'setMode', mode: 'bypassPermissions', destination: 'session' },
        { type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Edit' }], destination: 'session' },
      ],
    },
  });
  expect(pending).toMatchObject({
    kind: 'driver.approvalPending',
    vendorRequestId: 'plan-req',
    toolCallId: 'plan-call',
    ownerAsk: true,
    title: 'Exit plan mode',
    description: 'Ready to implement',
    blockedPath: '/work/plan.md',
    supportsMessage: true,
    options: [
      { optionId: 'allow', label: 'Approve plan', kind: 'allow_once' },
      { optionId: 'setMode:acceptEdits', kind: 'allow_always', payload: { updatedPermissions: [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] } },
      { optionId: 'setMode:bypassPermissions', kind: 'allow_always', payload: { updatedPermissions: [{ type: 'setMode', mode: 'bypassPermissions', destination: 'session' }] } },
      { optionId: 'allow_suggestion:2', kind: 'allow_always', payload: { updatedPermissions: [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'Edit' }], destination: 'session' }] } },
      { optionId: 'deny', label: 'Deny', kind: 'reject_once' },
    ],
  });
});
