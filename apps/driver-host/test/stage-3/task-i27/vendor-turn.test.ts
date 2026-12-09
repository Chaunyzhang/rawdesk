import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { adoptDigest, openRoundDigest, type AdoptVendorTurn, type DeclineVendorTurn } from '@rawdesk/contracts/harness';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import * as sdk from '@rawdesk/driver-claude/sdk';
import { CheckpointFile } from '../../../src/checkpoint.js';
import type { EngineConnection } from '../../../src/engine-link.js';
import { HostedSession } from '../../../src/session.js';
import { claudeProtocol, HostedSessions } from '../../../src/sessions.js';
import { denialText, vendorTurnNotice } from '../../../src/subagent-text.js';
import { ClaudePermissions, type ClaudeAdmission, type ClaudeToolAction } from '../../../src/permission.js';
import { reattachSession } from '../../../src/reattach.js';
import * as claudeReattach from '@rawdesk/driver-claude/reattach';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { device, header, setup } from '../../stage-2/task-7/fixtures.js';

// A hosted Claude session whose SDK is replaced: the test writes the CLI's stdout lines itself.
async function hosted(adopts = true) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-i27-turn-'));
  const { seat, tree, open, workspace, permit } = setup('A', sdk.claudeDriverVersion);
  const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A');
  const interrupt = vi.fn(async () => {});
  const ended = Promise.withResolvers<void>();
  onTestFinished(async () => { await store.release(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
  const launch = vi.fn(() => ({ events: new EventEmitter(), output: (async function* () {})(), killed: false,
    exitCode: null, kill: () => false, endInput: async () => {} }));
  let callbacks: Parameters<typeof sdk.startClaude>[3];
  const sent: string[] = [];
  const evidence = { sdkVersion: sdk.claudeDriverVersion, cwd: dir, args: [], promptDigest: 'a'.repeat(64) };
  vi.spyOn(sdk, 'startClaude').mockImplementation((config, _id, port, handlers) => {
    callbacks = handlers;
    port.launch({ command: config.executable, args: [], cwd: dir, env: {}, signal: new AbortController().signal });
    return { finished: ended.promise, launchEvidence: () => evidence, publishRawdeskMcp: async () => {},
      send(id: string) {
        sent.push(id);
        // The SDK writes the user message through the proxy, as the real one does.
        void port.write({ tree, header: header('in-' + id), kind: 'tree.input', bytesBase64: Buffer.from(JSON.stringify({ type: 'user', uuid: id }) + '\n').toString('base64'),
          continued: false } as never);
      }, interrupt } as never;
  });
  const config = { executable: process.execPath, cwd: dir, configDir: dir, tree, environment: {}, systemPrompt: '', model: 'model',
    grantVersion: 1, driverVersion: sdk.claudeDriverVersion, settingsVersion: 'config', accountConfigVersion: '1', accountRef: permit.binding.accountRef,
    workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' } };
  const detach = vi.fn(async () => {});
  const admit = vi.fn<(action: ClaudeToolAction, signal: AbortSignal) => Promise<ClaudeAdmission>>();
  const session = new HostedSession(store, { proxy: { tree, header, launch, write: vi.fn(), acknowledge: vi.fn() },
    pipe: { hasUnreadOutput: () => false, detach }, registration: async () => ({ ...device, engineLaunchId: 'engine' }),
    resolve: async () => config, consumePermit: async () => 'consumed' as const, decide: vi.fn(), admit, bindWrapperDispatch: undefined,
    rawdeskMcpUrl: async () => 'http://localhost/test', modelUsageDifferences: vi.fn(), adoptsVendorTurns: () => adopts,
    opening: launched => ({ session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId }, launch: launched,
      runtime: { execution: device, driverId: 'claude', platform: 'test', authMode: 'subscription', configurationDigest: 'b'.repeat(64) } }) }, 'host');
  const issued = new Map<string, object>();
  const endpoint = await new HostedSessions('driver', sdk.claudeDriverVersion, 'host').bind(store, seat, 1, claudeProtocol(session), {
    issuedOpen: async id => issued.get(id) as never, consumePermit: async () => 'consumed' as const, execution: () => undefined,
  });
  // Every report the engine received, in the order it received them.
  const delivered: Record<string, any>[] = [];
  const connection: EngineConnection = { local: device, peer: device, generation: 1, engineLaunchId: 'engine',
    async deliver(report) { delivered.push(report); if (report.kind === 'driver.checkpoint') return {}; } };
  await endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: header('connect', 1), challenge: 'q' });
  const permitFor = (n: number) => ({ ...permit, consumptionId: 'usage-' + n, permitId: 'permit-' + n, intentId: 'open-' + n,
    binding: { ...permit.binding, round: { ...permit.binding.round, attemptId: 'attempt-' + n, roundId: 'round-' + n } } });
  let sequence = 0;
  const reports = () => store.snapshot().reports.map(entry => entry.report);
  const extra = () => (store.snapshot().extraReports ?? []).map(entry => entry.report);
  const all = () => [...reports(), ...extra()];
  // Delivered, then still queued in the order the engine link sends them.
  const seen = (): Record<string, any>[] => [...delivered, ...[...store.snapshot().reports, ...store.snapshot().extraReports ?? []]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(entry => entry.report)];
  return {
    store, session, interrupt, sent, reports, extra, all, seen, connection, ended, tree, config, detach, admit,
    hooks: () => callbacks.hooks!.PreToolUse![0]!.hooks[0]!,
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
    decline(vendorTurnId: string, reason: DeclineVendorTurn['reason'], target = store.snapshot().vendorTurn?.parent.target) {
      return session.declineVendorTurn(connection, { kind: 'driver.declineVendorTurn', header: header('decline-' + reason, 1),
        target: target!, tree, vendorTurnId, reason });
    },
    output(body: object) {
      const line = JSON.stringify({ uuid: 'raw-' + ++sequence, session_id: 'vendor-A', ...body });
      const frame: TreeOutput = { tree, header: header('raw'), kind: 'tree.output', stream: 'stdout', sequence,
        continued: false, bytesBase64: Buffer.from(line + '\n').toString('base64') };
      return callbacks.record(frame);
    },
  };
}

type Host = Awaited<ReturnType<typeof hosted>>;
const text = (body: string) => ({ type: 'assistant', parent_tool_use_id: null,
  message: { id: 'm-' + body, model: 'model', role: 'assistant', content: [{ type: 'text', text: body }], usage: { input_tokens: 1, output_tokens: 1 } } });

// Round 1 starts a background subagent and ends. The subagent then finishes, and the CLI starts a turn of its own.
async function selfTurn(h: Host, first: object = text('总结')) {
  expect(await h.begin(1)).toMatchObject({ state: 'possiblySent' });
  await h.output({ type: 'system', subtype: 'init', model: 'model' });
  await h.output({ type: 'user', isReplay: true, message: { role: 'user', content: 'input' }, uuid: h.store.snapshot().active!.promptId });
  await h.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: h.store.snapshot().active!.promptId,
    message: { id: 'm-1', model: 'model', role: 'assistant', content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'p', run_in_background: true } }] } });
  await h.output({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'agent-call', description: 'child' });
  await h.output({ type: 'result', subtype: 'success', result: '收到', user_message_uuid: h.store.snapshot().active!.promptId });
  expect(h.store.snapshot().active).toBeUndefined();
  await h.output({ type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed', summary: 'done' });
  await h.output(first);
  return h.store.snapshot().vendorTurn!;
}

it('holds a turn the CLI starts on its own and announces it on the ended round', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  expect(held).toMatchObject({ parent: { target: { round: { attemptId: 'attempt-1' } } }, cause: { taskIds: ['task-1'], runIds: ['task-1'] } });
  expect(held.lines).toHaveLength(1);
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorTurn', event: 'started', vendorTurnId: held.vendorTurnId,
    target: held.parent.target, session: { tree: h.store.snapshot().tree, driverLaunchId: 'host', vendorInstanceId: 'cli-A' } }));
  // Nothing of the turn is recorded on the ended round while the engine decides.
  expect(h.all().filter(r => r.kind === 'driver.activity' && r.body === '总结')).toEqual([]);
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  expect(h.store.snapshot().vendorTurn!.lines).toHaveLength(2);
});

it('makes the adopted round live, replays the held turn on it and ends it with the turn', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  expect(await h.adopt(2, held.vendorTurnId)).toMatchObject({ state: 'possiblySent' });
  expect(h.store.snapshot().vendorTurn).toBeUndefined();
  // No input goes to the CLI: the turn is already running.
  expect(h.sent).toHaveLength(1);
  const target = h.store.snapshot().active!.live.target;
  expect(target.round.attemptId).toBe('attempt-2');
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.roundOpenedV2', openRequestId: 'open-2', target }));
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.cancelReady', target, evidenceRef: held.vendorTurnId }));
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.terminal', target, state: 'completed', finalText: '总结' }));
  expect(h.store.snapshot().active).toBeUndefined();
  expect(h.store.snapshot().selfWake?.turn).toBeUndefined();
});

it('runs a held turn on a round that opens before the engine adopts it, and reports the join', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  expect(await h.begin(2)).toMatchObject({ state: 'possiblySent' });
  expect(h.store.snapshot().vendorTurn).toBeUndefined();
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorTurn', event: 'joined', vendorTurnId: held.vendorTurnId,
    joinedRound: expect.objectContaining({ attemptId: 'attempt-2' }), sourceRef: held.vendorTurnId + '/joined' }));
  expect(h.store.snapshot().selfWake?.turn).toMatchObject({ id: held.vendorTurnId, joined: 'attempt-2' });
});

it('interrupts a declined turn only when another tree or occupant serves the seat', async () => {
  for (const [reason, interrupted] of [['treeChanged', true], ['roleChanged', true], ['handoff', false], ['openFailed', false]] as const) {
    const h = await hosted();
    const held = await selfTurn(h);
    const target = held.parent.target;
    expect(await h.decline(held.vendorTurnId, reason)).toEqual({ declined: true, interrupted });
    expect(h.interrupt).toHaveBeenCalledTimes(interrupted ? 1 : 0);
    expect(h.store.snapshot().vendorTurn).toBeUndefined();
    // The speech is on the ended round, with the decline's notice in place of the usual one.
    expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target, body: '总结' }));
    expect(JSON.stringify(h.all())).toContain(JSON.stringify(vendorTurnNotice(reason)).slice(1, -1));
  }
});

it('keeps the turn running when the interrupt fails, and ignores a decline for another turn', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  expect(await h.decline('other-turn', 'treeChanged')).toEqual({ declined: false, interrupted: false });
  expect(h.store.snapshot().vendorTurn?.vendorTurnId).toBe(held.vendorTurnId);
  h.interrupt.mockRejectedValueOnce(Error('CLI exited'));
  expect(await h.decline(held.vendorTurnId, 'roleChanged')).toEqual({ declined: true, interrupted: false });
  await h.output(text('还在说'));
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: held.parent.target, body: '还在说' }));
});

it('records a held turn on the ended round when the vendor exits before the engine decides', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  h.ended.resolve();
  await vi.waitFor(() => expect(h.store.snapshot().vendorTurn).toBeUndefined());
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorTurn', event: 'ended', vendorClosed: true,
    vendorTurnId: held.vendorTurnId, sourceRef: held.vendorTurnId + '/ended' }));
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: held.parent.target, body: '总结' }));
  expect(JSON.stringify(h.all())).toContain(JSON.stringify(vendorTurnNotice('vendorClosed')).slice(1, -1));
});

it('leaves a remote session as in 2a: the turn is recorded on the ended round at once', async () => {
  const h = await hosted(false);
  expect(await selfTurn(h)).toBeUndefined();
  expect(h.all().filter(r => r.kind === 'driver.vendorTurn')).toEqual([]);
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', body: '总结',
    target: expect.objectContaining({ round: expect.objectContaining({ attemptId: 'attempt-1' }) }) }));
});

it('refuses to adopt a turn this session does not hold', async () => {
  const h = await hosted();
  await selfTurn(h);
  await expect(h.adopt(2, 'other-turn')).rejects.toThrow();
  expect(h.store.snapshot().vendorTurn).toBeDefined();
});

const settledNow = async (promise: Promise<unknown>) => {
  let settled = false;
  void promise.then(() => { settled = true; }, () => { settled = true; });
  for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
  return settled;
};
const ownCall = { type: 'control_request', request_id: 'ask-own', request: { subtype: 'hook_callback', callback_id: 'hook',
  input: { hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: '/work', transcript_path: '', tool_name: 'Bash',
    tool_use_id: 'own-call', tool_input: { command: 'ls' } } } };

it('keeps the pipe while a held turn has an unanswered PreToolUse, and hands it off once the turn is decided (review #3.1)', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  await h.output(ownCall);
  expect(h.store.snapshot().vendorTurn!.calls).toEqual(['own-call']);
  // The callback lives only in this host. A successor would not have it.
  const release = h.session.releaseAtSafePoint();
  expect(await settledNow(release)).toBe(false);
  expect(h.detach).not.toHaveBeenCalled();
  await h.decline(held.vendorTurnId, 'openFailed');
  await release;
  expect(h.detach).toHaveBeenCalledTimes(1);
});

it('holds a taken-over host\'s can_use_tool of a held turn until the decision, then answers it (review #3.2)', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  const ask = { type: 'control_request', request_id: 'ask-tool', request: { subtype: 'can_use_tool', tool_name: 'Bash',
    input: { command: 'ls' }, tool_use_id: 'own-call' } };
  await h.output(ask);
  expect(h.store.snapshot().vendorTurn!.calls).toEqual(['own-call']);
  // A successor host attached to the same CLI.
  const permissions = new ClaudePermissions(h.store, new AbortController().signal, vi.fn(), vi.fn());
  const attach = vi.spyOn(claudeReattach, 'attachClaude').mockReturnValue({} as never);
  const proc = { pid: 10, parentPid: 1, processGroupId: 10, startedAtUnixMicros: 1 };
  const verified = { kind: 'tree.identity', tree: h.tree, header: header('identity'), agent: proc, proxy: proc, bootId: 'boot',
    challenge: 'c', executableDigest: 'd', fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [] } as unknown as TreeIdentityReport;
  reattachSession(h.store, verified, h.config, { tree: h.tree, header, output: (async function* () {})(), write: async () => {},
    acknowledge: async () => {}, hasUnreadOutput: () => false, detach: async () => {} }, { hooks: permissions.hooks,
    whileHeld: (id, signal) => permissions.whileHeld(id, signal), decide: vi.fn(), modelUsageDifferences: vi.fn(), flush: vi.fn() });
  const callbacks = attach.mock.lastCall![3];
  const answer = callbacks.permission({ requestId: 'ask-tool', toolUseId: 'own-call', tool: 'Bash', input: { command: 'ls' },
    signal: new AbortController().signal } as never);
  expect(await settledNow(answer)).toBe(false);
  // The engine declined the turn: the replay refuses the call, and the waiting callback answers that refusal.
  await h.decline(held.vendorTurnId, 'openFailed');
  permissions.heldReleased();
  expect(await answer).toEqual({ behavior: 'deny', message: denialText('vendorTurnNotAdopted') });
});

it('runs a held turn that names no notification on the round that opened, without ending that round (review #3.3)', async () => {
  const h = await hosted();
  await selfTurn(h);
  // The CLI started this turn without a notification the host saw.
  await h.store.update(state => { delete state.selfWake!.pending; delete state.selfWake!.tasks; });
  expect(await h.begin(2)).toMatchObject({ state: 'possiblySent' });
  expect(h.store.snapshot().selfWake?.turn).toMatchObject({ joined: 'attempt-2' });
  // The held turn's own result closes the turn, not round 2, which has not answered its input yet.
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  expect(h.store.snapshot().active?.live.target.round.attemptId).toBe('attempt-2');
  expect(h.all().filter(r => r.kind === 'driver.terminal' && r.target.round.attemptId === 'attempt-2')).toEqual([]);
});

it('records a second turn held behind the first on the ended round when the vendor exits, without holding it again (review #3.4)', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  await h.output(text('第二段'));
  expect(h.store.snapshot().vendorTurn!.lines).toHaveLength(3);
  h.ended.resolve();
  await vi.waitFor(() => expect(h.store.snapshot().vendorTurn).toBeUndefined());
  await new Promise(resolve => setImmediate(resolve));
  expect(h.store.snapshot().vendorTurn).toBeUndefined();
  expect(new Set(h.seen().filter(r => r.kind === 'driver.vendorTurn' && r.event === 'started').map(r => r.vendorTurnId))).toEqual(new Set([held.vendorTurnId]));
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: held.parent.target, body: '第二段' }));
});

it('announces a held turn again for an engine that reconnected, once per queue (review #4)', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  const started = () => h.all().filter(r => r.kind === 'driver.vendorTurn' && r.event === 'started' && r.vendorTurnId === held.vendorTurnId);
  await h.session.announceHeld();
  expect(started()).toHaveLength(1);
  // The previous engine received the first announcement and is gone.
  await h.store.update(state => { state.extraReports = state.extraReports!.filter(entry => entry.report.kind !== 'driver.vendorTurn'); });
  await h.session.announceHeld();
  expect(started()).toEqual([expect.objectContaining({ target: held.parent.target, cause: held.cause })]);
});

it('keeps no streaming increments of a held turn in its checkpoint (review #6.1)', async () => {
  const h = await hosted();
  await selfTurn(h);
  await h.output({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '总' } } });
  expect(h.store.snapshot().vendorTurn!.lines).toHaveLength(1);
});

// With partial messages on, a turn's first frame is a stream increment; the complete message comes later.
const streamed = (event: object) => ({ type: 'stream_event', parent_tool_use_id: null, event });
const messageStart = streamed({ type: 'message_start', message: { id: 'm-s', model: 'model', role: 'assistant', content: [],
  usage: { input_tokens: 1, output_tokens: 1 } } });

it('declines a held turn that has only stream increments so far: interrupts it only for another occupant, says why once and keeps its later frames on the ended round (review r8 #1)', async () => {
  for (const [reason, interrupted] of [['roleChanged', true], ['openFailed', false]] as const) {
    const h = await hosted();
    const held = await selfTurn(h, messageStart);
    expect(held.lines).toEqual([]);
    const target = held.parent.target;
    expect(await h.decline(held.vendorTurnId, reason)).toEqual({ declined: true, interrupted });
    expect(h.interrupt).toHaveBeenCalledTimes(interrupted ? 1 : 0);
    const notices = () => h.seen().filter(r => r.kind === 'driver.activity' && r.activity?.kind === 'vendorEvent' &&
      r.sourceRef === held.vendorTurnId + '/selfWake');
    expect(notices()).toEqual([expect.objectContaining({ target, body: vendorTurnNotice(reason) })]);
    // The rest of the same turn arrives: it is not held again and not announced as another turn.
    await h.output(streamed({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '总' } }));
    await h.output(text('总结'));
    expect(h.store.snapshot().vendorTurn).toBeUndefined();
    await h.output({ type: 'result', subtype: 'success', result: '总结' });
    expect(h.seen().filter(r => r.kind === 'driver.vendorTurn' && r.event === 'started')).toEqual([
      expect.objectContaining({ vendorTurnId: held.vendorTurnId })]);
    expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target, body: '总结' }));
    expect(notices()).toHaveLength(1);
    expect(h.store.snapshot().selfWake?.turn).toBeUndefined();
  }
});

it('refuses a decline frame that fails its schema (review #6.3)', async () => {
  const h = await hosted();
  const held = await selfTurn(h);
  await expect(h.decline(held.vendorTurnId, 'unknown' as never)).rejects.toThrow('Invalid decline frame');
  expect(h.store.snapshot().vendorTurn).toBeDefined();
});

it('moves a backgrounded subagent\'s waiting PreToolUse off its round before the round ends, and answers it as the subagent\'s (6.6)', async () => {
  const h = await hosted();
  expect(await h.begin(1)).toMatchObject({ state: 'possiblySent' });
  const promptId = h.store.snapshot().active!.promptId;
  await h.output({ type: 'system', subtype: 'init', model: 'model' });
  await h.output({ type: 'user', isReplay: true, message: { role: 'user', content: 'input' }, uuid: promptId });
  // A foreground subagent: the round waits for it.
  await h.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: promptId,
    message: { id: 'm-1', model: 'model', role: 'assistant', content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'p' } }] } });
  await h.output({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'agent-call', description: 'child' });
  await h.output({ type: 'assistant', parent_tool_use_id: 'agent-call',
    message: { id: 'm-2', model: 'model', role: 'assistant', content: [{ type: 'tool_use', id: 'child-tool', name: 'Bash', input: { command: 'ls' } }] } });
  const ask = { type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback', callback_id: 'hook',
    input: { hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: h.config.cwd, transcript_path: '', tool_name: 'Bash',
      tool_use_id: 'child-tool', tool_input: { command: 'ls' } } } };
  await h.output(ask);
  // Registered as the round's own: its subagent still runs in the foreground.
  expect(h.store.snapshot().active!.live.pendingRequests).toEqual([expect.objectContaining({ vendorRequestId: 'hook-1' })]);
  const asked = Promise.withResolvers<ClaudeAdmission>();
  h.admit.mockReturnValueOnce(asked.promise);
  const decision = h.hooks()(ask.request.input as never, 'child-tool', { signal: new AbortController().signal });
  await vi.waitFor(() => expect(h.admit).toHaveBeenCalledTimes(1));
  expect(h.admit.mock.calls[0]![0]).not.toHaveProperty('child');
  // The owner sends the subagent to the background, and the round ends while the card waits.
  await h.output({ type: 'system', subtype: 'task_updated', task_id: 'task-1', patch: { is_backgrounded: true } });
  await h.output({ type: 'result', subtype: 'success', result: '收到', user_message_uuid: promptId });
  const order = h.seen().map(r => r.kind === 'driver.subagent' ? 'subagent/' + r.event + '/' + r.requestId : r.kind === 'driver.terminal' ? 'terminal' : '')
    .filter(Boolean);
  expect(order.indexOf('subagent/approvalPending/hook-1')).toBeGreaterThanOrEqual(0);
  expect(order.indexOf('subagent/approvalPending/hook-1')).toBeLessThan(order.indexOf('terminal'));
  const [, entry] = Object.entries(h.store.snapshot().childPermissions ?? {})[0]!;
  expect(entry).toMatchObject({ kind: 'claudePreToolUse', state: 'waiting', vendorRequestId: 'hook-1', toolCallId: 'child-tool',
    toolName: 'Bash', child: { taskId: 'task-1' }, target: { round: { attemptId: 'attempt-1' } } });
  // The waiting decision now belongs to the subagent: its answer closes the child's card and keeps the call for can_use_tool.
  asked.resolve({ kind: 'unlisted' });
  expect(await decision).toEqual({});
  expect(h.all()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorReply', vendorRequestId: 'hook-1', outcome: 'acknowledged' }));
  expect(Object.values(h.store.snapshot().childPermissions ?? {})).toEqual([expect.objectContaining({ vendorRequestId: 'hook-1', state: 'admitted' })]);
});
