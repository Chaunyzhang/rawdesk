import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { modelUsageDifferences } from '@rawdesk/contracts/round';
import type { TreeIdentityReport, TreeOutput } from '@rawdesk/contracts/tree';
import { attachClaude } from '@rawdesk/driver-claude/reattach';
import { expect, it, vi } from 'vitest';
import { CheckpointFile, waitingClaudeHook } from '../../../src/checkpoint.js';
import { childToolLive } from '../../../src/child-observations.js';
import { ClaudePermissions, type ClaudeAdmission } from '../../../src/permission.js';
import { reattachSession } from '../../../src/reattach.js';
import { childDenialActivity, denialText, selfTurnRecorded } from '../../../src/subagent-text.js';

vi.mock('@rawdesk/driver-claude/reattach', async importOriginal => ({
  ...await importOriginal<typeof import('@rawdesk/driver-claude/reattach')>(),
  attachClaude: vi.fn(() => ({})),
}));

const site = { deviceId: 'desk', instanceId: 'instance' };
const role = { ...site, worldId: 'world', roleId: 'editor' };
const round = { role, sessionId: 'rawdesk-session', occupancyGeneration: 2, roundId: 'round', attemptId: 'A' };
const promptId = '00000000-0000-4000-8000-000000000001';
const header = (requestId: string) => ({ requestId, sender: site, receiver: site, protocolMajor: 1, engineLaunchId: 'engine', connectionGeneration: 1 });
const usage = (input: number, output: number) => ({ model: { inputTokens: input, outputTokens: output, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 } });

// Round A launches a background subagent and ends; the subagent then asks for a git push.
async function withHost(admission: ClaudeAdmission, work: (h: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'i27-claude-'));
  try { await work(await fixture(dir, admission)); }
  finally { vi.mocked(attachClaude).mockClear(); await rm(dir, { recursive: true, force: true }); }
}

async function fixture(dir: string, admission: ClaudeAdmission) {
  const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
  const store = await CheckpointFile.load(join(dir, 'checkpoint'), tree, 1);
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
  const admit = vi.fn(async () => admission);
  const decide = vi.fn(async () => ({ behavior: 'allow' as const }));
  const flush = vi.fn();
  const permissions = new ClaudePermissions(store, new AbortController().signal, admit, flush);
  reattachSession(store, verified, {
    cwd: dir, tree, workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' }, fileId: '1', volumeId: '2' },
    accountRef: 'account', accountConfigVersion: '1', settingsVersion: '1', driverVersion: '0.3.316',
    executable: '/fixture/claude', model: 'model', systemPrompt: '',
  }, { tree, header, output: (async function* () {})(), write: async () => {}, acknowledge: async () => {},
    hasUnreadOutput: () => false, detach: async () => {},
  }, { hooks: permissions.hooks, decide, modelUsageDifferences, flush });
  const callbacks = vi.mocked(attachClaude).mock.lastCall![3];
  let sequence = 0;
  const record = (body: object) => callbacks.record({ kind: 'tree.output', tree, header: header('frame-' + ++sequence), stream: 'stdout',
    bytesBase64: Buffer.from(JSON.stringify({ session_id: vendorSessionId, ...body }) + '\n').toString('base64'), sequence, continued: false } as TreeOutput);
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
  expect(store.snapshot().active).toBeUndefined();
  return { store, callbacks, record, hook, input, target, request, reports, extra, admit, decide, flush };
}

async function childAsks(h: Awaited<ReturnType<typeof fixture>>) {
  await h.record({ type: 'assistant', uuid: 'c-1', parent_tool_use_id: 'agent-call', message: { id: 'm-2', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'child-tool', name: 'Bash', input: h.input }] } });
  await h.record({ type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'child-tool', input: h.hook } });
}

it('records a background subagent hook after its round ended, pairs it with the child first, and answers it', () => withHost({ kind: 'unlisted' }, async h => {
  await childAsks(h);
  const state = h.store.snapshot();
  expect(waitingClaudeHook(state)).toBe(true);
  expect(h.extra()).toContainEqual(expect.objectContaining({ kind: 'driver.subagent', event: 'approvalPending', requestId: 'hook-1',
    target: h.target, child: { taskId: 'task-1', taskGeneration: 1 } }));
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.approvalPending', vendorRequestId: 'hook-1', toolCallId: 'child-tool', target: h.target }));
  expect(childToolLive(state, h.request, true)).toBe(true);

  const signal = new AbortController().signal;
  const pre = await h.callbacks.hooks.PreToolUse[0].hooks[0]!(h.hook, 'child-tool', { signal });
  expect(pre).toEqual({});
  expect(h.admit).toHaveBeenCalledWith(expect.objectContaining({ child: true, request: h.request }), expect.anything());
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorReply', vendorRequestId: 'hook-1', outcome: 'acknowledged' }));
  expect(waitingClaudeHook(h.store.snapshot())).toBe(false);

  // The CLI asks again with can_use_tool under a new id; the SDK answers it with no open round.
  await h.record({ type: 'control_request', request_id: 'can-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: h.input, tool_use_id: 'child-tool' } });
  expect(await h.callbacks.permission({ requestId: 'can-1', toolUseId: 'child-tool', tool: 'Bash', input: h.input, signal }))
    .toEqual({ behavior: 'allow' });
  expect(h.decide).toHaveBeenCalledWith(h.target, expect.objectContaining({ requestId: 'can-1' }));
  // review #1.3: the reply clears both callbacks even though no round is open.
  await h.callbacks.answered('can-1', true);
  expect(h.store.snapshot().childPermissions).toBeUndefined();
  // review #1.1: after both callbacks closed, the wrapper's probe still finds the running subagent's call.
  expect(childToolLive(h.store.snapshot(), h.request, false)).toBe(true);
  expect(childToolLive(h.store.snapshot(), h.request, true)).toBe(false);
  // The subagent ends: its call is no longer live.
  await h.record({ type: 'system', subtype: 'task_notification', uuid: 'n-1', task_id: 'task-1', tool_use_id: 'agent-call', status: 'completed', summary: 'done', output_file: '' });
  expect(childToolLive(h.store.snapshot(), h.request, false)).toBe(false);
}));

it('withdraws a cancelled hook and refuses a call the engine denied with the coded sentence', () => withHost({ kind: 'denied', reason: 'childStopped' }, async h => {
  await childAsks(h);
  const signal = new AbortController().signal;
  const pre = await h.callbacks.hooks.PreToolUse[0].hooks[0]!(h.hook, 'child-tool', { signal });
  expect(pre).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: denialText('childStopped') } });
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: h.target,
    body: childDenialActivity('task-1', 'Bash', 'childStopped') }));
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorReply', vendorRequestId: 'hook-1', outcome: 'rejected' }));
  expect(h.store.snapshot().childPermissions).toBeUndefined();

  await h.record({ type: 'control_request', request_id: 'hook-2', request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'child-tool', input: h.hook } });
  expect(waitingClaudeHook(h.store.snapshot())).toBe(true);
  await h.record({ type: 'control_cancel_request', request_id: 'hook-2' });
  expect(waitingClaudeHook(h.store.snapshot())).toBe(false);
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorReply', vendorRequestId: 'hook-2', outcome: 'cancelled' }));
}));

it('records the CLI\'s own turn on the ended round, refuses its tool call, and meters it on that round (review #4)', () => withHost({ kind: 'unlisted' }, async h => {
  await h.record({ type: 'system', subtype: 'task_notification', uuid: 'n-1', task_id: 'task-1', tool_use_id: 'agent-call', status: 'completed', summary: 'done', output_file: '' });
  await h.record({ type: 'assistant', uuid: 'w-1', parent_tool_use_id: null, message: { id: 'm-3', model: 'model', role: 'assistant',
    content: [{ type: 'text', text: 'The push finished.' }, { type: 'tool_use', id: 'self-tool', name: 'Bash', input: h.input }] } });
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: h.target, body: selfTurnRecorded }));
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: h.target, body: 'The push finished.' }));
  // A tool call in that turn: no round adopted it.
  await h.record({ type: 'control_request', request_id: 'self-hook', request: { subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'self-tool',
    input: { ...h.hook, tool_use_id: 'self-tool', agent_id: undefined } } });
  expect(h.reports()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: h.target, body: denialText('vendorTurnNotAdopted') }));
  const pre = await h.callbacks.hooks.PreToolUse[0].hooks[0]!({ ...h.hook, tool_use_id: 'self-tool' }, 'self-tool', { signal: new AbortController().signal });
  expect(pre).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: denialText('vendorTurnNotAdopted') } });
  expect(h.admit).not.toHaveBeenCalled();
  await h.callbacks.answered('self-hook', true);
  expect(h.store.snapshot().childPermissions).toBeUndefined();

  await h.record({ type: 'result', subtype: 'success', uuid: 'r-self', result: 'The push finished.', modelUsage: usage(15, 8), usage: {},
    duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, total_cost_usd: 0, permission_denials: [] });
  const meter = h.extra().filter(report => report.kind === 'driver.meterReading');
  expect(meter).toEqual([expect.objectContaining({ target: h.target, usage: expect.objectContaining({ parentInclusion: 'independent',
    reading: expect.objectContaining({ consumptionId: 'charge-A', tokens: expect.objectContaining({ input: 5, output: 3 }) }) }) })]);
  expect(h.reports().filter(report => report.kind === 'driver.terminal')).toHaveLength(1);
}));
