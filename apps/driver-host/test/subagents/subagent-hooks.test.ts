import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import type { TreeIdentityReport, TreeOutput } from '@rawdesk/contracts/tree';
import * as claudeReattach from '@rawdesk/driver-claude/reattach';
import { expect, it, vi } from 'vitest';
import { CheckpointFile } from '../../src/checkpoint.js';
import { childToolLive } from '../../src/child-observations.js';
import { ClaudePermissions, type ClaudeAdmission, type ClaudeToolAction } from '../../src/permission.js';
import { reattachSession } from '../../src/reattach.js';

const attachSpy = vi.fn();

const site = { deviceId: 'desk', instanceId: 'instance' };
const role = { ...site, worldId: 'world', roleId: 'editor' };
const round = { role, sessionId: 'rawdesk-session', occupancyGeneration: 2, roundId: 'round', attemptId: 'A' };
const promptId = '00000000-0000-4000-8000-000000000001';
const header = (requestId: string) => ({ requestId, sender: site, receiver: site, protocolMajor: 1, engineLaunchId: 'engine', connectionGeneration: 1 });
const usage = (input: number, output: number) => ({ model: { inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } });

type AdmissionOption = ClaudeAdmission | ((action: ClaudeToolAction, signal: AbortSignal) => Promise<ClaudeAdmission>);

// Round A launches a background subagent and ends; the subagent then asks for a git push.
async function withHost(admission: AdmissionOption, work: (h: Awaited<ReturnType<typeof fixture>>) => Promise<void>,
  bindWrapperDispatch?: () => string, permissionMode?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'i27-claude-'));
  const spy = vi.spyOn(claudeReattach, 'attachClaude').mockImplementation((...args) => { attachSpy(...args); return {} as never; });
  try { await work(await fixture(dir, admission, bindWrapperDispatch, permissionMode)); }
  finally { spy.mockRestore(); attachSpy.mockClear(); await rm(dir, { recursive: true, force: true }); }
}

async function fixture(dir: string, admission: AdmissionOption, bindWrapperDispatch?: () => string, permissionMode?: string) {
  const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
  const store = await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1, undefined, { testSkipSync: true });
  const vendorSessionId = store.snapshot().vendorSessionId;
  const target = { round, vendorSessionId, vendorConnectionGeneration: 1 };
  await store.update(state => {
    state.active = { live: { target, consumptionId: 'charge-A', pendingRequests: [] }, openRequestId: 'open',
      promptId, messageIds: ['mail-1'], accepted: true, consumed: true, model: 'model', accountRef: 'account', usage: {} };
    state.seat = { execution: site, role, sessionId: round.sessionId, occupancyGeneration: 2, vendorInstanceId: 'vendor-1', driverId: 'claude' } as never;
    state.host = { driverLaunchId: 'host-1', generation: 1 };
  });
  const proc = { pid: 10, parentPid: 1, processGroupId: 10, startedAtUnixMicros: 1 };
  const verified: TreeIdentityReport = { kind: 'tree.identity', tree, activeRound: round, header: header('identity'), agent: proc,
    proxy: proc, bootId: 'boot', challenge: 'challenge', executableDigest: 'digest', fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [] };
  const admit = vi.fn(typeof admission === 'function' ? admission : async () => admission);
  const decide = vi.fn(async () => ({ behavior: 'allow' as const }));
  const flush = vi.fn();
  // A host attached to this tree. A takeover attaches a new one to the same checkpoint.
  function attach() {
    const permissions = new ClaudePermissions(store, new AbortController().signal, admit, flush, bindWrapperDispatch);
    reattachSession(store, verified, {
      cwd: dir, tree, workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, fileId: '1', volumeId: '2' },
      accountRef: 'account', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316',
      executable: '/fixture/claude', model: 'model', systemPrompt: '',
      ...(permissionMode !== undefined && { permissionMode }),
    }, { tree, header, output: (async function* () {})(), write: async () => {}, acknowledge: async () => {},
      hasUnreadOutput: () => false, detach: async () => {},
    }, { hooks: permissions.hooks, decide, modelUsageDifferences, flush });
    return attachSpy.mock.lastCall![3];
  }
  let callbacks = attach();
  let sequence = 0;
  const record = (body: object, initializeId?: string) => callbacks.record({ kind: 'tree.output', tree, header: header('frame-' + ++sequence), stream: 'stdout',
    bytesBase64: Buffer.from(JSON.stringify({ session_id: vendorSessionId, ...body }) + '\n').toString('base64'), sequence, continued: false } as TreeOutput,
    initializeId);
  const input = { command: 'git push origin main' };
  const hook = { hook_event_name: 'PreToolUse' as const, session_id: vendorSessionId, cwd: dir, transcript_path: '',
    tool_name: 'Bash', tool_use_id: 'child-tool', tool_input: input, agent_id: 'task-1' };
  const reports = () => store.snapshot().reports.map(entry => entry.report);
  const extra = () => (store.snapshot().extraReports ?? []).map(entry => entry.report);
  const request = { kind: 'vendor', target, vendorRequestId: 'hook-1', toolCallId: 'child-tool' };

  // Round A: the Agent call goes to the background, then A ends.
  await record({ type: 'user', uuid: promptId, isReplay: true, message: { role: 'user', content: 'Start.' } });
  await record({ type: 'assistant', uuid: 'a-1', parent_tool_use_id: null, message: { id: 'm-1', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'push', run_in_background: true } }] } });
  await record({ type: 'system', subtype: 'task_started', uuid: 's-1', task_id: 'task-1', tool_use_id: 'agent-call', description: 'push' });
  await record({ type: 'user', uuid: 'u-1', parent_tool_use_id: null, message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'agent-call', content: 'launched' }] }, tool_use_result: { status: 'async_launched', agentId: 'task-1' } });
  await record({ type: 'result', subtype: 'success', uuid: 'r-A', result: 'A done', modelUsage: usage(10, 5), usage: {},
    duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, total_cost_usd: 0, permission_denials: [] });
  return { dir, store, get callbacks() { return callbacks; }, takeover() { callbacks = attach(); }, record, hook, input, target, request,
    reports, extra, admit, decide, flush };
}

async function childAsks(h: Awaited<ReturnType<typeof fixture>>, tool = 'child-tool', id = 'hook-1') {
  await h.record({ type: 'assistant', uuid: 'c-' + tool, parent_tool_use_id: 'agent-call', message: { id: 'm-' + tool, model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: tool, name: 'Bash', input: h.input }] } });
  await h.record({ type: 'control_request', request_id: id, request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: tool,
    input: { ...h.hook, tool_use_id: tool } } });
}

const canUseTool = (h: Awaited<ReturnType<typeof fixture>>, id: string, tool: string, input: Record<string, unknown> = h.input) =>
  h.record({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input, tool_use_id: tool } });
const call = (h: Awaited<ReturnType<typeof fixture>>, requestId: string, toolUseId: string, input: Record<string, unknown> = h.input) =>
  h.callbacks.permission({ requestId, toolUseId, tool: 'Bash', input, signal: new AbortController().signal });
const replies = (h: Awaited<ReturnType<typeof fixture>>, id: string) =>
  h.reports().filter(report => report.kind === 'driver.vendorReply' && report.vendorRequestId === id).map(report => 'outcome' in report && report.outcome);

it('records a background subagent hook after its round ended, pairs it with the child first, and answers it', () => withHost({ kind: 'unlisted' }, async h => {
  await childAsks(h);
  expect(h.extra()).toContainEqual(expect.objectContaining({ kind: 'driver.subagent', event: 'approvalPending', requestId: 'hook-1',
    target: h.target, child: { taskId: 'task-1', taskGeneration: 1 } }));
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.approvalPending', vendorRequestId: 'hook-1', toolCallId: 'child-tool', target: h.target }));
  expect(childToolLive(h.store.snapshot(), h.request, true)).toBe(true);

  const signal = new AbortController().signal;
  const pre = await h.callbacks.hooks.PreToolUse[0].hooks[0]!(h.hook, 'child-tool', { signal });
  expect(pre).toEqual({});
  expect(h.admit).toHaveBeenCalledWith(expect.objectContaining({ child: true, request: h.request }), expect.anything());
  expect(replies(h, 'hook-1')).toEqual(['acknowledged']);

  // The CLI asks again with can_use_tool under a new id; the SDK answers it with no open round.
  await canUseTool(h, 'can-1', 'child-tool');
  expect(await call(h, 'can-1', 'child-tool')).toEqual({ behavior: 'allow' });
  expect(h.decide).toHaveBeenCalledWith(h.target, expect.objectContaining({ requestId: 'can-1' }));
  await h.callbacks.answered('can-1', true);
  // Subsequent call from a still-live subagent relays instead of failing with parentEnded; only once the subagent ends is a call refused.
  await canUseTool(h, 'can-after', 'child-tool');
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.approvalPending', vendorRequestId: 'can-after', ownerAsk: true }));
  expect(await call(h, 'can-after', 'child-tool')).toEqual({ behavior: 'allow' });
  await h.callbacks.answered('can-after', true);
  expect(childToolLive(h.store.snapshot(), h.request, false)).toBe(true);
  expect(childToolLive(h.store.snapshot(), h.request, true)).toBe(false);
  // The subagent ends: its call is no longer live and late calls are refused.
  await h.record({ type: 'assistant', uuid: 'c-ended', parent_tool_use_id: 'agent-call', message: { id: 'm-ended', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'child-tool-ended', name: 'Bash', input: h.input }] } });
  await h.record({ type: 'system', subtype: 'task_notification', uuid: 'n-1', task_id: 'task-1', tool_use_id: 'agent-call', status: 'completed', summary: 'done', output_file: '' });
  expect(childToolLive(h.store.snapshot(), h.request, false)).toBe(false);
  await canUseTool(h, 'can-ended', 'child-tool-ended');
  expect(await call(h, 'can-ended', 'child-tool-ended')).toEqual({ behavior: 'deny', message: '这一轮已经结束，后台子代理不能再调工具。' });
}));

it('withdraws a cancelled hook and refuses a call the engine denied with the coded sentence', () => withHost({ kind: 'denied', reason: 'childStopped' }, async h => {
  await childAsks(h);
  const signal = new AbortController().signal;
  const pre = await h.callbacks.hooks.PreToolUse[0].hooks[0]!(h.hook, 'child-tool', { signal });
  expect(pre).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny',
    permissionDecisionReason: '这个后台子代理已经被停止，不能再调工具。' } });
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: h.target,
    body: '后台子代理 task-1 调用 Bash 被拦下：这个后台子代理已经被停止，不能再调工具。' }));
  expect(replies(h, 'hook-1')).toEqual(['rejected']);

  await h.record({ type: 'control_request', request_id: 'hook-2', request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'child-tool', input: h.hook } });
  await h.record({ type: 'control_cancel_request', request_id: 'hook-2' });
  expect(replies(h, 'hook-2')).toEqual(['cancelled']);
  // While the child still lives, can_use_tool relays to owner; once stopped/completed, it is denied.
  await canUseTool(h, 'can-after-cancel', 'child-tool');
  expect(await call(h, 'can-after-cancel', 'child-tool')).toEqual({ behavior: 'allow' });
  await h.record({ type: 'system', subtype: 'task_notification', uuid: 'n-stop', task_id: 'task-1', tool_use_id: 'agent-call', status: 'completed', summary: 'stopped', output_file: '' });
  await canUseTool(h, 'can-after-stop', 'child-tool');
  expect(await call(h, 'can-after-stop', 'child-tool')).toEqual({ behavior: 'deny', message: '这一轮已经结束，后台子代理不能再调工具。' });
}));

it('records the CLI\'s own turn on the ended round, relays its PreToolUse through admit, and meters it on that round', () => withHost({ kind: 'unlisted' }, async h => {
  await h.record({ type: 'system', subtype: 'task_notification', uuid: 'n-1', task_id: 'task-1', tool_use_id: 'agent-call', status: 'completed', summary: 'done', output_file: '' });
  await h.record({ type: 'assistant', uuid: 'w-1', parent_tool_use_id: null, message: { id: 'm-3', model: 'model', role: 'assistant',
    content: [{ type: 'text', text: 'The push finished.' }, { type: 'tool_use', id: 'self-tool', name: 'Bash', input: h.input }] } });
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: h.target,
    body: '岗位在这一轮结束后自己醒来说了话，这次没有接成新的一轮，说的话记在这一轮里。' }));
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: h.target, body: 'The push finished.' }));
  // A tool call in an non-blocked self-wake turn relays through PreToolUse/admit instead of being refused as vendorTurnNotAdopted.
  await h.record({ type: 'control_request', request_id: 'self-hook', request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'self-tool',
    input: { ...h.hook, tool_use_id: 'self-tool', agent_id: undefined } } });
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.approvalPending', vendorRequestId: 'self-hook', toolCallId: 'self-tool' }));
  const pre = await h.callbacks.hooks.PreToolUse[0].hooks[0]!({ ...h.hook, tool_use_id: 'self-tool', agent_id: undefined }, 'self-tool', { signal: new AbortController().signal });
  expect(pre).toEqual({});
  expect(h.admit).toHaveBeenCalledWith(expect.objectContaining({ request: expect.objectContaining({ vendorRequestId: 'self-hook' }) }), expect.anything());
  expect(replies(h, 'self-hook')).toEqual(['acknowledged']);

  await h.record({ type: 'result', subtype: 'success', uuid: 'r-self', result: 'The push finished.', modelUsage: usage(15, 8), usage: {},
    duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, total_cost_usd: 0, permission_denials: [] });
  const meter = h.extra().filter(report => report.kind === 'driver.meterReading');
  expect(meter).toEqual([expect.objectContaining({ target: h.target, usage: expect.objectContaining({ parentInclusion: 'independent',
    reading: expect.objectContaining({ consumptionId: 'charge-A', tokens: expect.objectContaining({ input: 5, output: 3 }) }) }) })]);
  expect(h.reports().filter(report => report.kind === 'driver.terminal')).toHaveLength(1);

  // The next round's charge starts after the self turn, so that turn is not billed twice.
  const promptC = '00000000-0000-4000-8000-00000000000c';
  const targetC = { ...h.target, round: { ...h.target.round, attemptId: 'C', roundId: 'round-C' } };
  await h.store.update(state => {
    state.active = { live: { target: targetC, consumptionId: 'charge-C', pendingRequests: [] }, openRequestId: 'open-C',
      promptId: promptC, messageIds: ['mail-C'], accepted: true, consumed: false, model: 'model', accountRef: 'account', usage: {} };
  });
  await h.record({ type: 'user', uuid: promptC, isReplay: true, message: { role: 'user', content: 'C input' } });
  await h.record({ type: 'result', subtype: 'success', uuid: 'r-C', result: 'C done', modelUsage: usage(20, 10), usage: {}, user_message_uuid: promptC,
    duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, total_cost_usd: 0, permission_denials: [] });
  const charged = h.reports().flatMap(report => report.kind === 'driver.usage' && report.reading.consumptionId === 'charge-C' ? [report.reading.tokens] : []);
  expect(charged).toEqual([expect.objectContaining({ input: 5, output: 2 })]);
}));

it('answers a can_use_tool the old host refused, after a takeover, so it is cleared', () => withHost({ kind: 'unlisted' }, async h => {
  await childAsks(h);
  // No answered PreToolUse precedes it under bypassPermissions: the host refuses it at record time.
  await canUseTool(h, 'can-x', 'child-tool');
  h.takeover();
  expect(await call(h, 'can-x', 'child-tool')).toEqual({ behavior: 'deny', message: '这一轮已经结束，后台子代理不能再调工具。' });
  expect(h.decide).not.toHaveBeenCalled();
  await h.callbacks.answered('can-x', true);
  // Clearing can-x removes the prior denial while leaving hook-1 live to disconnect on takeover initialize.
  expect(await call(h, 'can-x', 'child-tool')).toBeNull();
  await h.record({ type: 'control_response', response: { subtype: 'success', request_id: 'init-1', pending_permission_requests: [] } }, 'init-1');
  expect(replies(h, 'hook-1')).toEqual(['disconnected']);
}, undefined, 'bypassPermissions'));

it('reconciles only the old host\'s callbacks on initialize, and keeps an answered PreToolUse for its can_use_tool', () => withHost({ kind: 'unlisted' }, async h => {
  const signal = new AbortController().signal;
  await childAsks(h, 'tool-answered', 'hook-answered');
  expect(await h.callbacks.hooks.PreToolUse[0].hooks[0]!({ ...h.hook, tool_use_id: 'tool-answered' }, 'tool-answered', { signal })).toEqual({});
  await childAsks(h, 'tool-waiting', 'hook-waiting');
  h.takeover();
  // A new PreToolUse reaches the new host before the CLI replies to initialize.
  await childAsks(h, 'tool-new', 'hook-new');
  await h.record({ type: 'control_response', response: { subtype: 'success', request_id: 'init-1', pending_permission_requests: [] } }, 'init-1');
  expect(replies(h, 'hook-waiting')).toEqual(['disconnected']);
  expect(replies(h, 'hook-new')).toEqual([]);
  // Disconnected hook-waiting can no longer be approved through can_use_tool under bypassPermissions.
  await canUseTool(h, 'can-waiting', 'tool-waiting');
  expect(await call(h, 'can-waiting', 'tool-waiting')).toEqual({ behavior: 'deny', message: '这一轮已经结束，后台子代理不能再调工具。' });
  // The answered call's can_use_tool arrives after the reply and still goes to the owner's decision.
  await canUseTool(h, 'can-answered', 'tool-answered');
  expect(await call(h, 'can-answered', 'tool-answered')).toEqual({ behavior: 'allow' });
  expect(h.decide).toHaveBeenCalledWith(h.target, expect.objectContaining({ requestId: 'can-answered' }));
  await h.callbacks.answered('can-answered', true);
  // hook-new survived takeover and still reaches admit when invoked.
  expect(await h.callbacks.hooks.PreToolUse[0].hooks[0]!({ ...h.hook, tool_use_id: 'tool-new' }, 'tool-new', { signal })).toEqual({});
  expect(h.admit).toHaveBeenLastCalledWith(expect.objectContaining({ request: expect.objectContaining({ vendorRequestId: 'hook-new' }) }), expect.anything());
}, undefined, 'bypassPermissions'));

it('refuses a late call of the ended round while the next round runs', () => withHost({ kind: 'unlisted' }, async h => {
  // The subagent's call is recorded on A; then the subagent finishes, so the call's callback arrives late.
  await h.record({ type: 'assistant', uuid: 'c-late', parent_tool_use_id: 'agent-call', message: { id: 'm-late', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'late-tool', name: 'Bash', input: h.input }] } });
  await h.record({ type: 'system', subtype: 'task_notification', uuid: 'n-1', task_id: 'task-1', tool_use_id: 'agent-call', status: 'completed', summary: 'done', output_file: '' });
  const targetB = { ...h.target, round: { ...h.target.round, attemptId: 'B', roundId: 'round-B' } };
  await h.store.update(state => {
    state.active = { live: { target: targetB, consumptionId: 'charge-B', pendingRequests: [] }, openRequestId: 'open-B',
      promptId: '00000000-0000-4000-8000-00000000000b', messageIds: ['mail-B'], accepted: true, consumed: true, model: 'model', accountRef: 'account', usage: {} };
  });
  await h.record({ type: 'control_request', request_id: 'late-hook', request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'late-tool',
    input: { ...h.hook, tool_use_id: 'late-tool' } } });
  const pre = await h.callbacks.hooks.PreToolUse[0].hooks[0]!({ ...h.hook, tool_use_id: 'late-tool' }, 'late-tool', { signal: new AbortController().signal });
  expect(pre).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny',
    permissionDecisionReason: '这一轮已经结束，后台子代理不能再调工具。' } });
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: h.target, activity: expect.objectContaining({ kind: 'approval', toolCallId: 'late-tool' }) }));
  expect(h.admit).not.toHaveBeenCalled();
  // Round B was unaffected and does not own late-hook.
  await canUseTool(h, 'can-late-on-b', 'late-tool');
  expect(await call(h, 'can-late-on-b', 'late-tool')).toEqual({ behavior: 'deny', message: '这一轮已经结束，后台子代理不能再调工具。' });
}));

it('accepts the can_use_tool of an allowed direct git call that carries the wrapper\'s rewritten input', () => {
  const token = 'a'.repeat(32);
  return withHost(async action => ({
    kind: 'dispatch',
    dispatch: {
      binding: {
        scope: 'world', worldId: action.request.target.round.role.worldId, actionId: action.actionId, operation: 'git.push',
        target: { kind: 'object', objectId: 'origin/main', version: '1' },
        originalAction: { scope: 'world', worldId: action.request.target.round.role.worldId, sourceId: 'src-1', commandId: 'cmd-1',
          round: action.request.target.round, holder: site, causeId: 'cause-1', settingsVersion: '1', originalRef: 'raw/1' },
        mailbox: { role: action.request.target.round.role, conversationId: 'owner/editor', messageId: 'm-1' },
        execution: site, request: action.request, parameterDigest: action.parameterDigest,
        grantVersion: 1, ruleVersion: 1, expiresAtMs: action.deadlineMs,
      },
      consumption: {
        consumptionId: 'cons-' + action.actionId, approvalId: 'approval/' + action.actionId,
        actionId: action.actionId, decisionId: 'dec-1', commandId: 'cmd-1',
        consumedAtMs: Date.now() - 1, dispatchState: 'releasedUnconfirmed',
      },
    },
  }), async h => {
    await childAsks(h);
    const wrapped = { command: 'RAWDESK_TOOL_CALL=' + token + ' ' + h.input.command };
    const pre = await h.callbacks.hooks.PreToolUse[0].hooks[0]!(h.hook, 'child-tool', { signal: new AbortController().signal });
    expect(pre).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: wrapped } });
    await canUseTool(h, 'can-1', 'child-tool', wrapped);
    expect(await call(h, 'can-1', 'child-tool', wrapped)).toEqual({ behavior: 'allow' });
    expect(h.decide).toHaveBeenCalledTimes(1);
  }, () => token);
});

it('treats non-blocked self-wake PreToolUse and admitted wrapper probes as live in childToolLive, and rejects blocked or superseded turns', () => withHost({ kind: 'unlisted' }, async h => {
  await h.record({ type: 'system', subtype: 'task_notification', uuid: 'n-sw', task_id: 'task-1', tool_use_id: 'agent-call', status: 'completed', summary: 'done', output_file: '' });
  await h.record({ type: 'assistant', uuid: 'w-sw', parent_tool_use_id: null, message: { id: 'm-sw', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'sw-tool', name: 'Bash', input: h.input }] } });
  await h.record({ type: 'control_request', request_id: 'sw-hook', request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'sw-tool',
    input: { ...h.hook, tool_use_id: 'sw-tool', agent_id: undefined } } });
  const swRequest = { kind: 'vendor', target: h.target, vendorRequestId: 'sw-hook', toolCallId: 'sw-tool' };

  // Pending self-wake hook is live (both before decline and under declined: 'openFailed').
  expect(childToolLive(h.store.snapshot(), swRequest, true)).toBe(true);
  await h.store.update(state => {
    state.selfWake = { ...state.selfWake, turn: { id: 'sw-turn', keys: [], declined: 'openFailed' } };
  });
  expect(childToolLive(h.store.snapshot(), swRequest, true)).toBe(true);

  // Blocked decline reasons refuse pending self-wake probe.
  for (const blocked of ['treeChanged', 'roleChanged', 'handoff'] as const) {
    await h.store.update(state => { state.selfWake!.turn!.declined = blocked; });
    expect(childToolLive(h.store.snapshot(), swRequest, true)).toBe(false);
  }
  await h.store.update(state => { state.selfWake!.turn!.declined = 'openFailed'; });

  // Once admitted (or even after can_use_tool cleans up the hook entry), pending=false wrapper check stays live.
  expect(await h.callbacks.hooks.PreToolUse[0].hooks[0]!({ ...h.hook, tool_use_id: 'sw-tool', agent_id: undefined }, 'sw-tool', { signal: new AbortController().signal })).toEqual({});
  expect(childToolLive(h.store.snapshot(), swRequest, true)).toBe(false);
  expect(childToolLive(h.store.snapshot(), swRequest, false)).toBe(true);

  await h.store.update(state => {
    for (const k of Object.keys(state.childPermissions ?? {})) delete state.childPermissions![k];
    if (state.childPermissions && !Object.keys(state.childPermissions).length) delete state.childPermissions;
  });
  expect(childToolLive(h.store.snapshot(), swRequest, false)).toBe(true);

  // If the seat changed/superseded onto a new active round, self-wake wrapper probe returns false.
  await h.store.update(state => {
    state.active = { live: { target: { ...h.target, round: { ...h.target.round, attemptId: 'B', roundId: 'round-B' } }, consumptionId: 'c-B', pendingRequests: [] },
      openRequestId: 'open-B', promptId: '00000000-0000-4000-8000-00000000000b', messageIds: ['m-B'], accepted: true, consumed: true, model: 'model', accountRef: 'account', usage: {} };
  });
  expect(childToolLive(h.store.snapshot(), swRequest, false)).toBe(false);
}));
