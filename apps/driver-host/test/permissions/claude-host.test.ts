import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ApprovalPending, HostSession, VendorRoundRef } from '@rawdesk/contracts/driver';
import { adoptDigest, openRoundDigest, type AdoptVendorTurn, type ExecutionFrame, type LiveExecution } from '@rawdesk/contracts/harness';
import type { TreeIdentityReport, TreeOutput } from '@rawdesk/contracts/tree';
import { claudeAsksOwner } from '@rawdesk/driver-claude/events';
import * as claudeReattach from '@rawdesk/driver-claude/reattach';
import * as sdk from '@rawdesk/driver-claude/sdk';
import { CheckpointFile } from '../../src/checkpoint.js';
import type { EngineConnection } from '../../src/engine-link.js';
import type { ClaudeAdmission, ClaudeToolAction } from '../../src/permission.js';
import { HostedSession } from '../../src/session.js';
import { claudeProtocol, HostedSessions } from '../../src/sessions.js';
import { device, header, setup } from '../sessions/fixtures.js';

const settledNow = async (promise: Promise<unknown>) => {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 6; i++) await new Promise(resolve => setImmediate(resolve));
  return settled;
};

const startHandlers = new Map<string, Parameters<typeof sdk.startClaude>[3]>();
let spyInstalled = false;

async function hosted(options: { permissionMode?: string; permitPermissionMode?: string;
  admit?: (action: ClaudeToolAction, signal: AbortSignal) => Promise<ClaudeAdmission>;
  bindWrapperDispatch?: () => string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-pm-claude-host-'));
  const { seat, tree, open, workspace, permit } = setup('A', sdk.claudeDriverVersion);
  const checkpointPath = join(dir, 'state');
  const store = await CheckpointFile.load(checkpointPath, tree, 1, 'vendor-A', { testSkipSync: true });
  const ended = Promise.withResolvers<void>();
  onTestFinished(async () => {
    startHandlers.delete(dir);
    await store.release();
    if (!startHandlers.size) { vi.restoreAllMocks(); spyInstalled = false; }
    await rm(dir, { recursive: true, force: true });
  });
  const launch = vi.fn(() => ({ events: new EventEmitter(), output: (async function* () {})(), killed: false,
    exitCode: null, kill: () => false, endInput: async () => {} }));
  const evidence = { sdkVersion: sdk.claudeDriverVersion, cwd: dir, args: [], promptDigest: 'a'.repeat(64) };
  if (!spyInstalled) {
    spyInstalled = true;
    vi.spyOn(sdk, 'startClaude').mockImplementation((cfg, _id, port, handlers) => {
      startHandlers.set(cfg.cwd, handlers);
      port.launch({ command: cfg.executable, args: [], cwd: cfg.cwd, env: {}, signal: new AbortController().signal });
      return { finished: ended.promise, launchEvidence: () => ({ sdkVersion: sdk.claudeDriverVersion, cwd: cfg.cwd, args: [], promptDigest: 'a'.repeat(64) }),
        publishRawdeskMcp: async () => {},
        send(id: string) {
          void port.write({ tree: port.tree, header: port.header('in-' + id), kind: 'tree.input',
            bytesBase64: Buffer.from(JSON.stringify({ type: 'user', uuid: id }) + '\n').toString('base64'),
            continued: false } as never);
        }, interrupt: vi.fn(async () => {}) } as never;
    });
  }
  const config = { executable: process.execPath, cwd: dir, configDir: dir, tree, environment: {}, systemPrompt: '', model: 'model',
    grantVersion: 1, driverVersion: sdk.claudeDriverVersion, settingsVersion: 'config', accountConfigVersion: '1',
    accountRef: permit.binding.accountRef, workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' },
    ...(options.permissionMode !== undefined && { permissionMode: options.permissionMode }) };
  const admit = vi.fn(options.admit ?? (async () => ({ kind: 'unlisted' as const })));
  const session = new HostedSession(store, {
    proxy: { tree, header, launch, write: vi.fn(), acknowledge: vi.fn() },
    pipe: { hasUnreadOutput: () => false, detach: vi.fn(async () => {}) },
    registration: async () => ({ ...device, engineLaunchId: 'engine' }),
    resolve: async () => config, consumePermit: async () => 'consumed' as const, admit,
    bindWrapperDispatch: options.bindWrapperDispatch,
    rawdeskMcpUrl: async () => 'http://localhost/test', modelUsageDifferences: vi.fn(), adoptsVendorTurns: () => true,
    opening: launched => ({ session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId }, launch: launched,
      runtime: { execution: device, driverId: 'claude', platform: 'test', authMode: 'subscription', configurationDigest: 'b'.repeat(64) } }),
  }, 'host');
  const issued = new Map<string, object>();
  const executions = new Map<string, LiveExecution>();
  const endpoint = await new HostedSessions('driver', sdk.claudeDriverVersion, 'host').bind(
    store, seat, 1, claudeProtocol(session, () =>
      claudeAsksOwner(config.permissionMode ?? store.snapshot().admission?.permit.binding.permissionMode)), {
      issuedOpen: async id => issued.get(id) as never,
      consumePermit: async () => 'consumed' as const,
      execution: id => executions.get(id),
    });
  const delivered: Record<string, unknown>[] = [];
  const connection: EngineConnection = { local: device, peer: device, generation: 1, engineLaunchId: 'engine',
    async deliver(report) { delivered.push(report as Record<string, unknown>); if (report.kind === 'driver.checkpoint') return {}; } };
  const handshake = await endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: header('connect', 1), challenge: 'q' });
  const permitMode = 'permitPermissionMode' in options ? options.permitPermissionMode : options.permissionMode;
  const permitFor = (n: number) => ({ ...permit, consumptionId: 'usage-' + n, permitId: 'permit-' + n, intentId: 'open-' + n,
    binding: { ...permit.binding, ...(permitMode !== undefined && { permissionMode: permitMode }),
      round: { ...permit.binding.round, attemptId: 'attempt-' + n, roundId: 'round-' + n } } });
  let sequence = 0;
  const reports = () => store.snapshot().reports.map(entry => entry.report);
  const extra = () => (store.snapshot().extraReports ?? []).map(entry => entry.report);
  const all = () => [...delivered, ...reports(), ...extra()];
  const hostSession: HostSession = { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId };
  return {
    dir, checkpointPath, store, session, endpoint, connection, handshake, seat, tree, workspace, config, evidence,
    admit, delivered, reports, extra, all, permitFor, hostSession, executions,
    callbacks: () => startHandlers.get(dir)!,
    hooks: () => startHandlers.get(dir)!.hooks!.PreToolUse![0]!.hooks[0]!,
    begin(n: number) {
      const id = 'open-' + n;
      const body = { ...open, header: header(id, 1), permit: permitFor(n) };
      const frame = { ...body, parameterDigest: openRoundDigest(body) };
      issued.set(id, { ...frame, kind: 'driver.openRoundV2', originalRequestId: id });
      return endpoint.open(connection, frame);
    },
    adopt(n: number, vendorTurnId: string) {
      const id = 'open-' + n;
      const body = { tree, workspace, permit: permitFor(n), vendorTurnId };
      const frame: AdoptVendorTurn = { kind: 'driver.adoptVendorTurn', header: header(id, 1), ...body, parameterDigest: adoptDigest(body) };
      issued.set(id, { ...body, kind: frame.kind, originalRequestId: id, parameterDigest: frame.parameterDigest });
      return endpoint.open(connection, frame);
    },
    output(body: object) {
      const line = JSON.stringify({ uuid: 'raw-' + ++sequence, session_id: 'vendor-A', ...body });
      const frame: TreeOutput = { tree, header: header('raw'), kind: 'tree.output', stream: 'stdout', sequence,
        continued: false, bytesBase64: Buffer.from(line + '\n').toString('base64') };
      return startHandlers.get(dir)!.record(frame);
    },
    async executePermission(request: ApprovalPending,
      intent: Extract<ExecutionFrame['intent'], { kind: 'permissionReply' }>, roundPermit = permitFor(1), requestId = 'reply-' + intent.basis + '-' + intent.decision) {
      const frame: ExecutionFrame = { kind: 'harness.execute', header: header(requestId, 1), session: hostSession,
        target: request.target, permit: roundPermit, originalRequestId: request.vendorRequestId,
        parameterDigest: request.parameterDigest, intent };
      const permission = intent.basis === 'ownerDecision' ? undefined
        : { basis: intent.basis, request, ...(intent.child && { child: intent.child }) };
      executions.set(requestId, { ...frame, ...(permission && { permission }) });
      return endpoint.execute(connection, frame);
    },
  };
}

async function openRound1(h: Awaited<ReturnType<typeof hosted>>) {
  expect(await h.begin(1)).toMatchObject({ state: 'possiblySent' });
  await h.output({ type: 'system', subtype: 'init', model: 'model' });
  await h.output({ type: 'user', isReplay: true, message: { role: 'user', content: 'start' }, uuid: h.store.snapshot().active!.promptId });
  return h.store.snapshot().active!.live.target;
}

const writeInput = { file_path: '/work/a.txt', content: 'hello' };

it('round-trips can_use_tool through ownerAnswer allow and deny on an asking Claude session', async () => {
  const h = await hosted({ permissionMode: 'default' });
  const target = await openRound1(h);

  // Allow round-trip
  await h.output({ type: 'control_request', request_id: 'ask-allow', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-1', input: writeInput } });
  const askAllow = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'ask-allow') as ApprovalPending;
  expect(askAllow).toMatchObject({ ownerAsk: true, brakeChecked: true, toolName: 'Write', toolCallId: 'tool-1' });
  const pendingAllow = h.callbacks().permission({ requestId: 'ask-allow', toolUseId: 'tool-1', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  expect(await settledNow(pendingAllow)).toBe(false);

  expect(await h.executePermission(askAllow, { kind: 'permissionReply', actionId: 'act-1', toolCallId: 'tool-1',
    decision: 'allow', basis: 'ownerAnswer' })).toMatchObject({ state: 'possiblySent' });
  expect(await pendingAllow).toEqual({ behavior: 'allow' });
  await h.callbacks().answered('ask-allow');

  // Deny round-trip
  await h.output({ type: 'control_request', request_id: 'ask-deny', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-2', input: writeInput } });
  const askDeny = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'ask-deny') as ApprovalPending;
  const pendingDeny = h.callbacks().permission({ requestId: 'ask-deny', toolUseId: 'tool-2', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  expect(await h.executePermission(askDeny, { kind: 'permissionReply', actionId: 'act-2', toolCallId: 'tool-2',
    decision: 'deny', basis: 'ownerAnswer' })).toMatchObject({ state: 'possiblySent' });
  expect(await pendingDeny).toEqual({ behavior: 'deny', message: '老板没有同意这一步，未执行。' });
  expect(target.round.attemptId).toBe('attempt-1');
});

it('delivers expired, cancelled, and invalid closing denials to Claude permission()', async () => {
  const h = await hosted({ permissionMode: 'default' });
  await openRound1(h);

  for (const [basis, expected] of [
    ['expired', '等待老板答复已过期，未执行。'],
    ['cancelled', '这次请求已取消，未执行。'],
    ['invalid', '这次请求已失效，未执行。'],
  ] as const) {
    const reqId = 'ask-' + basis;
    const toolId = 'tool-' + basis;
    await h.output({ type: 'control_request', request_id: reqId, request: {
      subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: toolId, input: writeInput } });
    const pending = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === reqId) as ApprovalPending;
    const waiting = h.callbacks().permission({ requestId: reqId, toolUseId: toolId, tool: 'Write',
      input: writeInput, signal: new AbortController().signal });
    expect(await h.executePermission(pending, { kind: 'permissionReply', actionId: 'act-' + basis, toolCallId: toolId,
      decision: 'deny', basis })).toMatchObject({ state: 'possiblySent' });
    expect(await waiting).toEqual({ behavior: 'deny', message: expected });
    await h.callbacks().answered(reqId);
  }
});

it('routes background subagent can_use_tool to ownerAnswer after the parent round ended and closes on reply/cancel', async () => {
  const h = await hosted({ permissionMode: 'default' });
  const target = await openRound1(h);

  // Round 1 spawns a background subagent and finishes.
  await h.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: h.store.snapshot().active!.promptId,
    message: { id: 'm-1', model: 'model', role: 'assistant',
      content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'work', run_in_background: true } }] } });
  await h.output({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'agent-call', description: 'work' });
  await h.output({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'agent-call', content: 'launched' }] }, tool_use_result: { status: 'async_launched', agentId: 'task-1' } });
  await h.output({ type: 'result', subtype: 'success', result: 'parent done', user_message_uuid: h.store.snapshot().active!.promptId });
  expect(h.store.snapshot().active).toBeUndefined();

  // Background subagent calls Write: PreToolUse is unlisted, then can_use_tool must ask the owner.
  const childHook = { hook_event_name: 'PreToolUse' as const, session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
    tool_name: 'Write', tool_use_id: 'child-tool', tool_input: writeInput, agent_id: 'task-1' };
  await h.output({ type: 'assistant', parent_tool_use_id: 'agent-call', message: { id: 'm-c', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'child-tool', name: 'Write', input: writeInput }] } });
  await h.output({ type: 'control_request', request_id: 'hook-c', request: {
    subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'child-tool', input: childHook } });
  expect(await h.hooks()(childHook, 'child-tool', { signal: new AbortController().signal })).toEqual({});

  await h.output({ type: 'control_request', request_id: 'can-c', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'child-tool', input: writeInput } });
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.subagent', event: 'approvalPending', requestId: 'can-c',
    child: { taskId: 'task-1', taskGeneration: 1 } }));
  const childPending = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'can-c') as ApprovalPending;
  expect(childPending).toMatchObject({ ownerAsk: true, brakeChecked: true, target, toolCallId: 'child-tool' });

  const waiting = h.callbacks().permission({ requestId: 'can-c', toolUseId: 'child-tool', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  expect(await settledNow(waiting)).toBe(false);

  expect(await h.executePermission(childPending, { kind: 'permissionReply', actionId: 'act-c', toolCallId: 'child-tool',
    decision: 'allow', basis: 'ownerAnswer', child: { taskId: 'task-1', taskGeneration: 1 } }, h.permitFor(1)))
    .toMatchObject({ state: 'possiblySent' });
  expect(await waiting).toEqual({ behavior: 'allow' });
  await h.callbacks().answered('can-c');
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorReply', vendorRequestId: 'can-c', outcome: 'acknowledged' }));

  // Cancel path: control_cancel_request on a waiting child ownerAsk emits driver.vendorReply(cancelled).
  await h.output({ type: 'assistant', parent_tool_use_id: 'agent-call', message: { id: 'm-c2', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'child-tool-2', name: 'Write', input: writeInput }] } });
  await h.output({ type: 'control_request', request_id: 'hook-c2', request: {
    subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'child-tool-2', input: { ...childHook, tool_use_id: 'child-tool-2' } } });
  expect(await h.hooks()({ ...childHook, tool_use_id: 'child-tool-2' }, 'child-tool-2', { signal: new AbortController().signal })).toEqual({});
  await h.output({ type: 'control_request', request_id: 'can-c2', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'child-tool-2', input: writeInput } });
  await h.output({ type: 'control_cancel_request', request_id: 'can-c2' });
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorReply', vendorRequestId: 'can-c2', outcome: 'cancelled' }));
});

it('routes adopted vendorTurn can_use_tool to ownerAnswer and denies declined vendorTurn can_use_tool', async () => {
  const h = await hosted({ permissionMode: 'default' });
  await openRound1(h);
  // Start and finish background subagent so CLI launches a self-turn.
  await h.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: h.store.snapshot().active!.promptId,
    message: { id: 'm-1', model: 'model', role: 'assistant',
      content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'p', run_in_background: true } }] } });
  await h.output({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'agent-call', description: 'p' });
  await h.output({ type: 'result', subtype: 'success', result: 'done', user_message_uuid: h.store.snapshot().active!.promptId });
  await h.output({ type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed', summary: 'done' });
  await h.output({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-2', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'vt-tool', name: 'Write', input: writeInput }] } });
  await h.output({ type: 'control_request', request_id: 'vt-can', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'vt-tool', input: writeInput } });
  const held = h.store.snapshot().vendorTurn!;
  const waiting = h.callbacks().permission({ requestId: 'vt-can', toolUseId: 'vt-tool', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  expect(await settledNow(waiting)).toBe(false);

  // Adopt into round 2 -> held can_use_tool replays onto round 2 and waits on ownerAnswer, never decide().
  expect(await h.adopt(2, held.vendorTurnId)).toMatchObject({ state: 'possiblySent' });
  expect(await settledNow(waiting)).toBe(false);
  const vtPending = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'vt-can') as ApprovalPending;
  expect(vtPending).toMatchObject({ ownerAsk: true, brakeChecked: true, target: { round: { attemptId: 'attempt-2' } } });

  expect(await h.executePermission(vtPending, { kind: 'permissionReply', actionId: 'act-vt', toolCallId: 'vt-tool',
    decision: 'deny', basis: 'ownerAnswer' }, h.permitFor(2))).toMatchObject({ state: 'possiblySent' });
  expect(await waiting).toEqual({ behavior: 'deny', message: '老板没有同意这一步，未执行。' });

  // openFailed declined vendorTurn still relays tool calls to owner instead of refusing them as vendorTurnNotAdopted.
  const h2 = await hosted({ permissionMode: 'default' });
  await openRound1(h2);
  await h2.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: h2.store.snapshot().active!.promptId,
    message: { id: 'm-1', model: 'model', role: 'assistant',
      content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'p', run_in_background: true } }] } });
  await h2.output({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'agent-call', description: 'p' });
  await h2.output({ type: 'result', subtype: 'success', result: 'done', user_message_uuid: h2.store.snapshot().active!.promptId });
  await h2.output({ type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed', summary: 'done' });
  await h2.output({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-2', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'vt-tool-2', name: 'Write', input: writeInput }] } });
  await h2.output({ type: 'control_request', request_id: 'vt-can-2', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'vt-tool-2', input: writeInput } });
  const held2 = h2.store.snapshot().vendorTurn!;
  const waiting2 = h2.callbacks().permission({ requestId: 'vt-can-2', toolUseId: 'vt-tool-2', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  await h2.session.declineVendorTurn(h2.connection, { kind: 'driver.declineVendorTurn', header: header('dec', 1),
    target: held2.parent.target, tree: h2.tree, vendorTurnId: held2.vendorTurnId, reason: 'openFailed' });
  expect(await settledNow(waiting2)).toBe(false);
  const vtPending2 = h2.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'vt-can-2') as ApprovalPending;
  expect(vtPending2).toMatchObject({ ownerAsk: true, toolCallId: 'vt-tool-2' });
  expect(await h2.executePermission(vtPending2, { kind: 'permissionReply', actionId: 'act-vt-2', toolCallId: 'vt-tool-2',
    decision: 'allow', basis: 'ownerAnswer' }, h2.permitFor(1))).toMatchObject({ state: 'possiblySent' });
  expect(await waiting2).toEqual({ behavior: 'allow' });

  // handoff declined vendorTurn still denies can_use_tool with vendorTurnNotAdopted.
  const h3 = await hosted({ permissionMode: 'default' });
  await openRound1(h3);
  await h3.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: h3.store.snapshot().active!.promptId,
    message: { id: 'm-1', model: 'model', role: 'assistant',
      content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'p', run_in_background: true } }] } });
  await h3.output({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'agent-call', description: 'p' });
  await h3.output({ type: 'result', subtype: 'success', result: 'done', user_message_uuid: h3.store.snapshot().active!.promptId });
  await h3.output({ type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed', summary: 'done' });
  await h3.output({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm-2', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'vt-tool-3', name: 'Write', input: writeInput }] } });
  await h3.output({ type: 'control_request', request_id: 'vt-can-3', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'vt-tool-3', input: writeInput } });
  const held3 = h3.store.snapshot().vendorTurn!;
  const waiting3 = h3.callbacks().permission({ requestId: 'vt-can-3', toolUseId: 'vt-tool-3', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  await h3.session.declineVendorTurn(h3.connection, { kind: 'driver.declineVendorTurn', header: header('dec-h', 1),
    target: held3.parent.target, tree: h3.tree, vendorTurnId: held3.vendorTurnId, reason: 'handoff' });
  expect(await waiting3).toEqual({ behavior: 'deny', message: '这次是你自己醒来的回合，没有接成新的一轮，工具调用未执行。' });
});

it('persists ownerAnswer in checkpoint across host restart and delivers both pre- and post-reattach answers', async () => {
  const h = await hosted({ permissionMode: 'default' });
  await openRound1(h);
  // Request 1: answered BEFORE crash (persisted to checkpoint, never delivered to old SDK).
  await h.output({ type: 'control_request', request_id: 'ask-pre', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-pre', input: writeInput } });
  // Request 2: still unanswered when old host dies.
  await h.output({ type: 'control_request', request_id: 'ask-post', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-post', input: writeInput } });
  const preReq = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'ask-pre') as ApprovalPending;
  const postReq = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'ask-post') as ApprovalPending;
  expect(await h.executePermission(preReq, { kind: 'permissionReply', actionId: 'act-pre', toolCallId: 'tool-pre',
    decision: 'allow', basis: 'ownerAnswer' })).toMatchObject({ state: 'possiblySent' });
  expect(h.store.snapshot().ownerAnswers).toBeDefined();
  await h.store.release();

  // New host loads the same checkpoint and reattaches.
  const store2 = await CheckpointFile.load(h.checkpointPath, h.tree, 1, 'vendor-A', { testSkipSync: true });
  onTestFinished(async () => { await store2.release(); });
  let reattachCallbacks!: Parameters<typeof claudeReattach.attachClaude>[3];
  vi.spyOn(claudeReattach, 'attachClaude').mockImplementation((_cfg, _id, _pipe, cb) => {
    reattachCallbacks = cb;
    return { initialized: Promise.resolve(), finished: new Promise(() => {}), send: vi.fn(), detach: vi.fn(async () => {}) } as never;
  });
  const session2 = new HostedSession(store2, {
    proxy: { tree: h.tree, header, launch: vi.fn() as never, write: vi.fn(), acknowledge: vi.fn() },
    registration: async () => ({ ...device, engineLaunchId: 'engine' }),
    resolve: async () => h.config, consumePermit: async () => 'consumed' as const,
    admit: vi.fn(async () => ({ kind: 'unlisted' as const })), bindWrapperDispatch: undefined, modelUsageDifferences: vi.fn(),
  }, 'host-2');
  const proc = { pid: 10, parentPid: 1, processGroupId: 10, startedAtUnixMicros: 1 };
  const verified: TreeIdentityReport = { kind: 'tree.identity', tree: h.tree, activeRound: h.permitFor(1).binding.round,
    header: header('id', 1), agent: proc, proxy: proc, bootId: 'boot', challenge: 'c', executableDigest: 'd',
    fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [] };
  await session2.reattach(verified, h.config, { tree: h.tree, header, output: (async function* () {})(),
    write: async () => {}, acknowledge: async () => {}, hasUnreadOutput: () => false, detach: async () => {} }, h.evidence);
  // Real Claude CLI confirms still-pending permission requests in its initialize control_response.
  const nextSeq = store2.snapshot().contiguousThrough + 1;
  const initReply = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'init-reattach',
    pending_permission_requests: [
      { request_id: 'ask-pre', request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-pre', input: writeInput } },
      { request_id: 'ask-post', request: { subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-post', input: writeInput } },
    ] } });
  await reattachCallbacks.record({ kind: 'tree.output', tree: h.tree, header: header('re-init', 1), stream: 'stdout',
    sequence: nextSeq, continued: false, bytesBase64: Buffer.from(initReply + '\n').toString('base64') }, 'init-reattach');

  // Case A: replayed can_use_tool for ask-pre immediately resolves from persisted ownerAnswers.
  expect(await reattachCallbacks.permission({ requestId: 'ask-pre', toolUseId: 'tool-pre', tool: 'Write',
    input: writeInput, signal: new AbortController().signal })).toEqual({ behavior: 'allow' });
  await reattachCallbacks.answered('ask-pre', true);

  // Case B: replayed can_use_tool for ask-post waits until the new host receives answerOwner.
  const waitingPost = reattachCallbacks.permission({ requestId: 'ask-post', toolUseId: 'tool-post', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  expect(await settledNow(waitingPost)).toBe(false);
  const postFrame: ExecutionFrame = { kind: 'harness.execute', header: header('reply-post', 1), session: h.hostSession,
    target: postReq.target, permit: h.permitFor(1), originalRequestId: 'ask-post', parameterDigest: postReq.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-post', toolCallId: 'tool-post', decision: 'deny', basis: 'ownerAnswer' } };
  expect(await session2.answerOwner(postFrame)).toMatchObject({ state: 'possiblySent' });
  expect(await waitingPost).toEqual({ behavior: 'deny', message: '老板没有同意这一步，未执行。' });
});

it('rejects ownerAnswer for non-ownerAsk requests, verifies permit permissionMode match, and omits ownerAskReply under bypassPermissions', async () => {
  // Omitted permissionMode asks owner rather than suppressing; only bypassPermissions omits ownerAskReply.
  const noMode = await hosted({});
  expect(noMode.handshake.capabilities.ownerAskReply).toBe(true);

  const bypass = await hosted({ permissionMode: 'bypassPermissions' });
  expect(bypass.handshake.capabilities.ownerAskReply).toBeUndefined();

  const ask = await hosted({ permissionMode: 'default' });
  expect(ask.handshake.capabilities.ownerAskReply).toBe(true);

  // answerOwner rejects non-ownerAsk request on bypassPermissions session with ACCESS_DENIED.
  await openRound1(bypass);
  await bypass.output({ type: 'control_request', request_id: 'ask-plain', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-l', input: writeInput } });
  const plainReq = bypass.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'ask-plain') as ApprovalPending;
  const forgedFrame: ExecutionFrame = { kind: 'harness.execute', header: header('forged', 1), session: bypass.hostSession,
    target: plainReq.target, permit: bypass.permitFor(1), originalRequestId: 'ask-plain', parameterDigest: plainReq.parameterDigest,
    intent: { kind: 'permissionReply', actionId: 'act-l', toolCallId: 'tool-l', decision: 'allow', basis: 'ownerAnswer' } };
  await expect(bypass.session.answerOwner(forgedFrame)).rejects.toThrow('ACCESS_DENIED');

  // prepareOpen rejects when config.permissionMode !== permit.binding.permissionMode.
  const mismatched = await hosted({ permissionMode: 'default', permitPermissionMode: 'plan' });
  await expect(mismatched.begin(1)).rejects.toThrow('Resolved launch configuration does not match the permit');

  // reattach rejects when resolved config.permissionMode !== admission.permit.binding.permissionMode.
  await openRound1(ask);
  await ask.store.release();
  const storeRe = await CheckpointFile.load(ask.checkpointPath, ask.tree, 1, 'vendor-A', { testSkipSync: true });
  onTestFinished(async () => { await storeRe.release(); });
  const sessionRe = new HostedSession(storeRe, {
    proxy: { tree: ask.tree, header, launch: vi.fn() as never, write: vi.fn(), acknowledge: vi.fn() },
    registration: async () => ({ ...device, engineLaunchId: 'engine' }),
    resolve: async () => ask.config, consumePermit: async () => 'consumed' as const, admit: vi.fn(),
    bindWrapperDispatch: undefined, modelUsageDifferences: vi.fn(),
  }, 'host-re');
  const proc = { pid: 10, parentPid: 1, processGroupId: 10, startedAtUnixMicros: 1 };
  const verified: TreeIdentityReport = { kind: 'tree.identity', tree: ask.tree, activeRound: ask.permitFor(1).binding.round,
    header: header('id-re', 1), agent: proc, proxy: proc, bootId: 'boot', challenge: 'c', executableDigest: 'd',
    fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [] };
  await expect(sessionRe.reattach(verified, { ...ask.config, permissionMode: 'plan' }, {
    tree: ask.tree, header, output: (async function* () {})(), write: async () => {}, acknowledge: async () => {},
    hasUnreadOutput: () => false, detach: async () => {} })).rejects.toThrow('Original session configuration mismatch');
});

it('skips the second ownerAsk card when PreToolUse was already released by signed owner approval', async () => {
  const pushInput = { command: 'git push origin main' };
  const token = 'a'.repeat(32);
  const wrappedInput = { command: 'RAWDESK_TOOL_CALL=' + token + ' ' + pushInput.command };
  const h = await hosted({
    permissionMode: 'default',
    bindWrapperDispatch: () => token,
    admit: async action => ({
      kind: 'dispatch',
      dispatch: {
        binding: {
          scope: 'world', worldId: action.request.target.round.role.worldId,
          actionId: action.actionId, operation: 'git.push',
          target: { kind: 'object', objectId: 'origin/main', version: '1' },
          originalAction: { scope: 'world', worldId: action.request.target.round.role.worldId,
            sourceId: 'src-1', commandId: 'cmd-1', round: action.request.target.round, holder: device,
            causeId: 'cause-1', settingsVersion: 'config', originalRef: 'raw/1' },
          mailbox: { role: action.request.target.round.role, conversationId: 'owner/editor', messageId: 'm-1' },
          execution: device, request: action.request, parameterDigest: action.parameterDigest,
          grantVersion: 1, ruleVersion: 1, expiresAtMs: action.deadlineMs,
        },
        consumption: {
          consumptionId: 'cons-' + action.actionId, approvalId: 'approval/' + action.actionId,
          actionId: action.actionId, decisionId: 'dec-1', commandId: 'cmd-1',
          consumedAtMs: Date.now() - 1, dispatchState: 'releasedUnconfirmed',
        },
      },
    }),
  });
  await openRound1(h);

  // Active round: PreToolUse approved by signed owner decision -> subsequent can_use_tool (with wrapped input) skips ownerAsk.
  const hookInput = { hook_event_name: 'PreToolUse' as const, session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
    tool_name: 'Bash', tool_use_id: 'push-1', tool_input: pushInput };
  await h.output({ type: 'control_request', request_id: 'hook-push', request: {
    subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'push-1', input: hookInput } });
  const preOut = await h.hooks()(hookInput, 'push-1', { signal: new AbortController().signal });
  expect(preOut).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: wrappedInput } });

  await h.output({ type: 'control_request', request_id: 'can-push', request: {
    subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'push-1', input: wrappedInput } });
  const canReport = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'can-push') as ApprovalPending;
  expect(canReport).toBeDefined();
  expect(canReport).not.toHaveProperty('ownerAsk');
  expect(await h.callbacks().permission({ requestId: 'can-push', toolUseId: 'push-1', tool: 'Bash',
    input: wrappedInput, signal: new AbortController().signal })).toEqual({ behavior: 'allow' });

  // Background subagent: PreToolUse approved by signed owner decision -> can_use_tool also skips second card.
  await h.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: h.store.snapshot().active!.promptId,
    message: { id: 'm-bg', model: 'model', role: 'assistant',
      content: [{ type: 'tool_use', id: 'agent-bg', name: 'Agent', input: { prompt: 'push', run_in_background: true } }] } });
  await h.output({ type: 'system', subtype: 'task_started', task_id: 'task-bg', tool_use_id: 'agent-bg', description: 'push' });
  await h.output({ type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'agent-bg', content: 'launched' }] }, tool_use_result: { status: 'async_launched', agentId: 'task-bg' } });
  await h.output({ type: 'result', subtype: 'success', result: 'done', user_message_uuid: h.store.snapshot().active!.promptId });

  const childHook = { ...hookInput, tool_use_id: 'push-bg', agent_id: 'task-bg' };
  await h.output({ type: 'assistant', parent_tool_use_id: 'agent-bg', message: { id: 'm-bg-c', model: 'model', role: 'assistant',
    content: [{ type: 'tool_use', id: 'push-bg', name: 'Bash', input: pushInput }] } });
  await h.output({ type: 'control_request', request_id: 'hook-bg', request: {
    subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'push-bg', input: childHook } });
  expect(await h.hooks()(childHook, 'push-bg', { signal: new AbortController().signal }))
    .toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow', updatedInput: wrappedInput } });
  await h.output({ type: 'control_request', request_id: 'can-bg', request: {
    subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'push-bg', input: wrappedInput } });
  expect(h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'can-bg')).toBeUndefined();
  expect(await h.callbacks().permission({ requestId: 'can-bg', toolUseId: 'push-bg', tool: 'Bash',
    input: wrappedInput, signal: new AbortController().signal })).toEqual({ behavior: 'allow' });
});

it('relays Claude ExitPlanMode / permission_suggestions and denial messages verbatim via answerOwner', async () => {
  const h = await hosted({ permissionMode: 'default' });
  await openRound1(h);
  const suggestions = [
    { type: 'setMode' as const, mode: 'acceptEdits' as const, destination: 'session' as const },
    { type: 'addRules' as const, behavior: 'allow' as const, rules: [{ toolName: 'Write' }], destination: 'session' as const },
  ];
  await h.output({ type: 'control_request', request_id: 'plan-1', request: {
    subtype: 'can_use_tool', tool_name: 'ExitPlanMode', tool_use_id: 'plan-tool', input: { plan: 'Step 1' },
    title: 'Exit plan', description: 'Apply edits', permission_suggestions: suggestions } });
  const planPending = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'plan-1') as ApprovalPending;
  expect(planPending.options?.map(o => o.optionId)).toEqual(['allow', 'setMode:acceptEdits', 'allow_suggestion:1', 'deny']);

  const waitPlan = h.callbacks().permission({ requestId: 'plan-1', toolUseId: 'plan-tool', tool: 'ExitPlanMode',
    input: { plan: 'Step 1' }, suggestions, title: 'Exit plan', description: 'Apply edits', signal: new AbortController().signal });
  await expect(h.executePermission(planPending, { kind: 'permissionReply', actionId: 'act-bad', toolCallId: 'plan-tool',
    decision: 'allow', basis: 'ownerAnswer', optionId: 'nonexistent' })).rejects.toThrow('ACCESS_DENIED');
  expect(await h.executePermission(planPending, { kind: 'permissionReply', actionId: 'act-mode', toolCallId: 'plan-tool',
    decision: 'allow', basis: 'ownerAnswer', optionId: 'setMode:acceptEdits' })).toMatchObject({ state: 'possiblySent' });
  expect(await waitPlan).toEqual({ behavior: 'allow', updatedPermissions: [suggestions[0]] });

  // Custom denial message is passed verbatim to Claude CLI.
  await h.output({ type: 'control_request', request_id: 'deny-msg', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-msg', input: writeInput } });
  const denyPending = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'deny-msg') as ApprovalPending;
  const waitDeny = h.callbacks().permission({ requestId: 'deny-msg', toolUseId: 'tool-msg', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  expect(await h.executePermission(denyPending, { kind: 'permissionReply', actionId: 'act-msg', toolCallId: 'tool-msg',
    decision: 'deny', basis: 'ownerAnswer', optionId: 'deny', message: '请先跑完单测再写文件' })).toMatchObject({ state: 'possiblySent' });
  expect(await waitDeny).toEqual({ behavior: 'deny', message: '请先跑完单测再写文件' });
});

it('omitted permissionMode never falls back to allow and runs PreToolUse + can_use_tool relay without silence', async () => {
  const h = await hosted({});
  await openRound1(h);
  // PreToolUse irreversible check still runs first when permissionMode is omitted.
  const hookInput = { hook_event_name: 'PreToolUse' as const, session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
    tool_name: 'Bash', tool_use_id: 'no-mode-hook', tool_input: { command: 'rm -rf tmp' } };
  await h.output({ type: 'control_request', request_id: 'hook-no-mode', request: {
    subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'no-mode-hook', input: hookInput } });
  expect(await h.hooks()(hookInput, 'no-mode-hook', { signal: new AbortController().signal })).toEqual({});
  expect(h.admit).toHaveBeenCalledTimes(1);

  // If can_use_tool is invoked on an omitted-mode session, it relays to owner (never silently allows).
  await h.output({ type: 'control_request', request_id: 'can-no-mode', request: {
    subtype: 'can_use_tool', tool_name: 'Write', tool_use_id: 'tool-nm', input: writeInput } });
  const req = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'can-no-mode') as ApprovalPending;
  expect(req).toMatchObject({ ownerAsk: true, brakeChecked: true });
  const wait = h.callbacks().permission({ requestId: 'can-no-mode', toolUseId: 'tool-nm', tool: 'Write',
    input: writeInput, signal: new AbortController().signal });
  expect(await settledNow(wait)).toBe(false);
  expect(await h.executePermission(req, { kind: 'permissionReply', actionId: 'act-nm', toolCallId: 'tool-nm',
    decision: 'allow', basis: 'ownerAnswer' })).toMatchObject({ state: 'possiblySent' });
  expect(await wait).toEqual({ behavior: 'allow' });
});

it('keeps PreToolUse waiting past 3h and past 24.8 days without timer overflow when deadlineMs is huge', async () => {
  let mode: 'card' | 'dispatch' | 'unlisted' = 'card';
  let admitCount = 0;
  let cardShown = Promise.withResolvers<void>();
  const h = await hosted({
    permissionMode: 'default',
    admit: async action => {
      admitCount++;
      expect(action.deadlineMs).toBeGreaterThan(Date.now() + 2_000_000_000);
      if (mode === 'unlisted') return { kind: 'unlisted' as const };
      const worldId = action.request.target.round.role.worldId;
      const binding = {
        scope: 'world' as const, worldId, actionId: action.actionId, operation: action.tool,
        target: { kind: 'object' as const, objectId: h.dir + '/file', version: '1' },
        originalAction: { scope: 'world' as const, worldId, sourceId: 'src-1', commandId: 'cmd-1',
          round: action.request.target.round, holder: device, causeId: 'cause-1', settingsVersion: 'config', originalRef: 'raw/1' },
        mailbox: { role: action.request.target.round.role, conversationId: 'owner/editor', messageId: 'm-1' },
        execution: device, request: action.request, parameterDigest: action.parameterDigest,
        grantVersion: 1, ruleVersion: 1, expiresAtMs: action.deadlineMs,
      };
      if (mode === 'dispatch') {
        return {
          kind: 'dispatch' as const,
          dispatch: { binding, consumption: { consumptionId: 'cons-' + action.actionId, approvalId: 'approval/' + action.actionId,
            actionId: action.actionId, decisionId: 'dec-1', commandId: 'cmd-1', consumedAtMs: Date.now() - 1, dispatchState: 'releasedUnconfirmed' } },
        };
      }
      cardShown.resolve();
      return {
        kind: 'card' as const,
        card: { version: 1, action: { binding, coverage: action.coverage,
          bindingDigest: createHash('sha256').update(canonicalJson(binding)).digest('hex') },
          approval: { approvalId: 'approval/' + action.actionId, actionId: action.actionId, itemId: 'card', state: 'pending' } },
      };
    },
  });
  await openRound1(h);

  // 1. Real Node timers: a huge deadline > 24.8 days (2_147_483_647 ms) must not emit TimeoutOverflowWarning or fire at 1ms.
  const warnings: Error[] = [];
  const onWarning = (warning: Error) => warnings.push(warning);
  process.on('warning', onWarning);
  try {
    await h.output({ type: 'control_request', request_id: 'hook-real-huge', request: {
      subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'tool-real-huge',
      input: { hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
        tool_name: 'Write', tool_use_id: 'tool-real-huge', tool_input: writeInput } } });
    await h.store.update(state => {
      const hook = (state.active as { preToolUse?: { vendorRequestId: string; deadlineMs: number }[] })
        ?.preToolUse?.find(item => item.vendorRequestId === 'hook-real-huge');
      if (hook) hook.deadlineMs = Date.now() + 60 * 86_400_000;
    });
    const waitReal = h.hooks()({ hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
      tool_name: 'Write', tool_use_id: 'tool-real-huge', tool_input: writeInput }, 'tool-real-huge', { signal: new AbortController().signal });
    await cardShown.promise;
    expect(await settledNow(waitReal)).toBe(false);
    expect(warnings.filter(w => w.name === 'TimeoutOverflowWarning')).toEqual([]);
    mode = 'dispatch';
    h.session.permissions.changed({ kind: 'vendor', target: h.store.snapshot().active!.live.target, vendorRequestId: 'hook-real-huge', toolCallId: 'tool-real-huge' });
    expect(await waitReal).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
    expect(warnings.filter(w => w.name === 'TimeoutOverflowWarning')).toEqual([]);
  } finally {
    process.off('warning', onWarning);
  }

  // 2. Fake timers while PreToolUse is actively parked on a pending card: advance >3h and >24.85 days without expiring or spurious admit.
  vi.useFakeTimers();
  try {
    mode = 'card';
    cardShown = Promise.withResolvers<void>();
    await h.output({ type: 'control_request', request_id: 'hook-long', request: {
      subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'tool-long',
      input: { hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
        tool_name: 'Write', tool_use_id: 'tool-long', tool_input: writeInput } } });
    await h.store.update(state => {
      const hook = (state.active as { preToolUse?: { vendorRequestId: string; deadlineMs: number }[] })
        ?.preToolUse?.find(item => item.vendorRequestId === 'hook-long');
      if (hook) hook.deadlineMs = Date.now() + 60 * 86_400_000;
    });
    const admitsBeforeWait = admitCount;
    const waitLong = h.hooks()({ hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
      tool_name: 'Write', tool_use_id: 'tool-long', tool_input: writeInput }, 'tool-long', { signal: new AbortController().signal });
    await cardShown.promise;
    let settled = false;
    void waitLong.then(() => { settled = true; }, () => { settled = true; });
    await vi.advanceTimersByTimeAsync(4 * 3600 * 1000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(25 * 86_400_000);
    expect(settled).toBe(false);
    expect(admitCount).toBe(admitsBeforeWait + 1);
    mode = 'dispatch';
    h.session.permissions.changed({ kind: 'vendor', target: h.store.snapshot().active!.live.target, vendorRequestId: 'hook-long', toolCallId: 'tool-long' });
    expect(await waitLong).toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' } });
  } finally {
    vi.useRealTimers();
  }
});

it('keeps PreToolUse irreversible interception active under bypassPermissions while emitting no ownerAsk card for normal tools', async () => {
  const pushInput = { command: 'git push origin main' };
  const token = 'b'.repeat(32);
  const wrappedInput = { command: 'RAWDESK_TOOL_CALL=' + token + ' ' + pushInput.command };

  let verdict: 'deny' | 'allow' = 'deny';
  const h = await hosted({
    permissionMode: 'bypassPermissions',
    bindWrapperDispatch: () => token,
    admit: async action => {
      if (action.tool === 'Read') return { kind: 'unlisted' as const };
      const worldId = action.request.target.round.role.worldId;
      const binding = {
        scope: 'world' as const, worldId,
        actionId: action.actionId, operation: action.tool,
        target: { kind: 'object' as const, objectId: 'origin/main', version: '1' },
        originalAction: { scope: 'world' as const, worldId,
          sourceId: 'src-1', commandId: 'cmd-1', round: action.request.target.round, holder: device,
          causeId: 'cause-1', settingsVersion: 'config', originalRef: 'raw/1' },
        mailbox: { role: action.request.target.round.role, conversationId: 'owner/editor', messageId: 'm-1' },
        execution: device, request: action.request, parameterDigest: action.parameterDigest,
        grantVersion: 1, ruleVersion: 1, expiresAtMs: action.deadlineMs,
      };
      if (verdict === 'deny') {
        const approvalId = 'approval/' + action.actionId;
        const bindingDigest = createHash('sha256').update(canonicalJson(binding)).digest('hex');
        return {
          kind: 'card',
          card: {
            version: 1,
            action: { binding, coverage: action.coverage, bindingDigest },
            approval: { approvalId, actionId: action.actionId, itemId: 'card', state: 'rejected' },
            decision: { decisionId: 'dec-deny', approvalId, actionId: action.actionId,
              outcome: 'rejected', reason: '老板驳回不可逆推送' },
          },
        };
      }
      return {
        kind: 'dispatch',
        dispatch: {
          binding,
          consumption: {
            consumptionId: 'cons-' + action.actionId, approvalId: 'approval/' + action.actionId,
            actionId: action.actionId, decisionId: 'dec-1', commandId: 'cmd-1',
            consumedAtMs: Date.now() - 1, dispatchState: 'releasedUnconfirmed',
          },
        },
      };
    },
  });
  expect(h.handshake.capabilities.ownerAskReply).toBeUndefined();
  await openRound1(h);

  // Unlisted normal tool passes PreToolUse silently without triggering an ownerAsk card.
  const readInput = { file_path: h.dir + '/notes.txt' };
  const readHook = { hook_event_name: 'PreToolUse' as const, session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
    tool_name: 'Read', tool_use_id: 'normal-tool', tool_input: readInput };
  await h.output({ type: 'control_request', request_id: 'normal-read', request: {
    subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'normal-tool', input: readHook } });
  const normalReport = h.all().find(r => r.kind === 'driver.approvalPending' && r.vendorRequestId === 'normal-read') as ApprovalPending;
  expect(normalReport).toBeDefined();
  expect(normalReport).not.toHaveProperty('ownerAsk');
  expect(await h.hooks()(readHook, 'normal-tool', { signal: new AbortController().signal })).toEqual({});

  // Irreversible Bash still goes through PreToolUse: denied when rejected, wrapped when approved.
  const hookReject = { hook_event_name: 'PreToolUse' as const, session_id: 'vendor-A', cwd: h.dir, transcript_path: '',
    tool_name: 'Bash', tool_use_id: 'push-deny', tool_input: pushInput };
  await h.output({ type: 'control_request', request_id: 'hook-deny', request: {
    subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'push-deny', input: hookReject } });
  expect(await h.hooks()(hookReject, 'push-deny', { signal: new AbortController().signal }))
    .toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
      permissionDecisionReason: '老板驳回不可逆推送' } });

  verdict = 'allow';
  const hookApprove = { ...hookReject, tool_use_id: 'push-allow' };
  await h.output({ type: 'control_request', request_id: 'hook-allow', request: {
    subtype: 'hook_callback', callback_id: 'hook', tool_use_id: 'push-allow', input: hookApprove } });
  expect(await h.hooks()(hookApprove, 'push-allow', { signal: new AbortController().signal }))
    .toMatchObject({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: wrappedInput } });
});
