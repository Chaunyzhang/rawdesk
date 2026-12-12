import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { adoptDigest, openRoundDigest, type AdoptVendorTurn, type DeclineVendorTurn } from '@rawdesk/contracts/harness';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import * as sdk from '@rawdesk/driver-claude/sdk';
import { CheckpointFile } from '../../src/checkpoint.js';
import type { EngineConnection } from '../../src/engine-link.js';
import { HostedSession } from '../../src/session.js';
import { claudeProtocol, HostedSessions } from '../../src/sessions.js';
import { ClaudePermissions, type ClaudeAdmission, type ClaudeToolAction } from '../../src/permission.js';
import { reattachSession } from '../../src/reattach.js';
import * as claudeReattach from '@rawdesk/driver-claude/reattach';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { device, header, setup } from '../sessions/fixtures.js';

const denyNotAdopted = '这次是你自己醒来的回合，没有接成新的一轮，工具调用未执行。';
const declineNotices: Record<DeclineVendorTurn['reason'] | 'vendorClosed', string> = {
  treeChanged: '岗位原来的会话自己醒来了，但岗位已经换了工作环境或换了人，这个回合已打断，醒来说的话记在这一轮里。',
  roleChanged: '岗位原来的会话自己醒来了，但岗位已经换了工作环境或换了人，这个回合已打断，醒来说的话记在这一轮里。',
  handoff: '岗位正在换人，这次自己醒来的回合没有接成新的一轮，说的话记在这一轮里。',
  openFailed: '岗位自己醒来的回合没能接成新的一轮，已经说的话记在这一轮里。',
  vendorClosed: '岗位自己醒来的回合没能接成新的一轮，已经说的话记在这一轮里。',
};

// A hosted Claude session whose SDK is replaced: the test writes the CLI's stdout lines itself.
async function hosted(adopts = true) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-i27-turn-'));
  const { seat, tree, open, workspace, permit } = setup('A', sdk.claudeDriverVersion);
  const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A', { testSkipSync: true });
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
    resolve: async () => config, consumePermit: async () => 'consumed' as const, admit, bindWrapperDispatch: undefined,
    rawdeskMcpUrl: async () => 'http://localhost/test', modelUsageDifferences: vi.fn(), adoptsVendorTurns: () => adopts,
    opening: launched => ({ session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId }, launch: launched,
      runtime: { execution: device, driverId: 'claude', platform: 'test', authMode: 'subscription', configurationDigest: 'b'.repeat(64) } }) }, 'host');
  const issued = new Map<string, object>();
  const endpoint = await new HostedSessions('driver', sdk.claudeDriverVersion, 'host').bind(store, seat, 1, claudeProtocol(session), {
    issuedOpen: async id => issued.get(id) as never, consumePermit: async () => 'consumed' as const, execution: () => undefined,
  });
  const delivered: Record<string, any>[] = [];
  const reportWaiters: { match: (report: Record<string, any>) => boolean; resolve: (report: Record<string, any>) => void }[] = [];
  const drainedWaiters: (() => void)[] = [];
  let generation = 1;
  const makeConnection = (gen: number): EngineConnection => ({
    local: device, peer: device, generation: gen, engineLaunchId: 'engine',
    async deliver(report) {
      if (report.kind === 'driver.checkpoint') return {};
      delivered.push(report);
      for (let i = reportWaiters.length - 1; i >= 0; i--) {
        if (reportWaiters[i]!.match(report)) reportWaiters.splice(i, 1)[0]!.resolve(report);
      }
    },
    drained() {
      for (const resolve of drainedWaiters.splice(0)) resolve();
    },
  });
  let connection = makeConnection(generation);
  const handshake = (conn: EngineConnection) => endpoint.handshake(conn, { kind: 'driver.handshake', tree, header: header('connect', conn.generation), challenge: 'q' });
  await handshake(connection);
  const permitFor = (n: number) => ({ ...permit, consumptionId: 'usage-' + n, permitId: 'permit-' + n, intentId: 'open-' + n,
    binding: { ...permit.binding, round: { ...permit.binding.round, attemptId: 'attempt-' + n, roundId: 'round-' + n } } });
  let sequence = 0;
  const reports = () => store.snapshot().reports.map(entry => entry.report);
  const extra = () => (store.snapshot().extraReports ?? []).map(entry => entry.report);
  const all = () => [...reports(), ...extra()];
  const seen = (): Record<string, any>[] => [...delivered, ...[...store.snapshot().reports, ...store.snapshot().extraReports ?? []]
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map(entry => entry.report)];
  const waitReport = (match: (report: Record<string, any>) => boolean, sinceIndex = delivered.length) => {
    const existing = delivered.slice(sinceIndex).find(match);
    if (existing) return Promise.resolve(existing);
    return new Promise<Record<string, any>>(resolve => reportWaiters.push({ match, resolve }));
  };
  const nextDrained = () => new Promise<void>(resolve => drainedWaiters.push(resolve));
  const reconnect = async () => {
    endpoint.disconnect(connection);
    connection = makeConnection(++generation);
    await handshake(connection);
  };
  return {
    store, session, interrupt, sent, reports, extra, all, seen, delivered, ended, tree, config, detach, admit,
    waitReport, nextDrained, reconnect,
    get connection() { return connection; },
    hooks: () => callbacks.hooks!.PreToolUse![0]!.hooks[0]!,
    begin(n: number) {
      const id = 'open-' + n;
      const body = { ...open, header: header(id, generation), permit: permitFor(n) };
      const frame = { ...body, parameterDigest: openRoundDigest(body) };
      issued.set(id, { ...frame, kind: 'driver.openRoundV2', originalRequestId: id });
      return endpoint.open(connection, frame);
    },
    adopt(n: number, vendorTurnId: string) {
      const id = 'open-' + n;
      const body = { tree, workspace, permit: permitFor(n), vendorTurnId };
      const frame: AdoptVendorTurn = { kind: 'driver.adoptVendorTurn', header: header(id, generation), ...body, parameterDigest: adoptDigest(body) };
      issued.set(id, { ...body, kind: frame.kind, originalRequestId: id, parameterDigest: frame.parameterDigest });
      return endpoint.open(connection, frame);
    },
    decline(vendorTurnId: string, reason: DeclineVendorTurn['reason'], target = delivered.find(r => r.kind === 'driver.vendorTurn' && r.vendorTurnId === vendorTurnId)?.target ?? all().find(r => r.kind === 'driver.vendorTurn')?.target) {
      return session.declineVendorTurn(connection, { kind: 'driver.declineVendorTurn', header: header('decline-' + reason, generation),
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

// Round 1 starts a background subagent and ends. If notified, the subagent finishes before the CLI starts its turn.
async function endRound1(h: Host) {
  expect(await h.begin(1)).toMatchObject({ state: 'possiblySent' });
  await h.output({ type: 'system', subtype: 'init', model: 'model' });
  await h.output({ type: 'user', isReplay: true, message: { role: 'user', content: 'input' }, uuid: h.store.snapshot().active!.promptId });
  await h.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: h.store.snapshot().active!.promptId,
    message: { id: 'm-1', model: 'model', role: 'assistant', content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'p', run_in_background: true } }] } });
  await h.output({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'agent-call', description: 'child' });
  await h.output({ type: 'result', subtype: 'success', result: '收到', user_message_uuid: h.store.snapshot().active!.promptId });
}

async function selfTurn(h: Host, first: object = text('总结'), withNotification = true) {
  await endRound1(h);
  if (withNotification) await h.output({ type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed', summary: 'done' });
  await h.output(first);
  return [...h.seen()].reverse().find(r => r.kind === 'driver.vendorTurn' && r.event === 'started');
}

it('holds a turn the CLI starts on its own and announces it on the ended round', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  expect(started).toMatchObject({ kind: 'driver.vendorTurn', event: 'started',
    target: { round: { attemptId: 'attempt-1' } }, cause: { taskIds: ['task-1'], runIds: ['task-1'] },
    session: { tree: h.tree, driverLaunchId: 'host', vendorInstanceId: 'cli-A' } });
  // Nothing of the turn is recorded on the ended round while the engine decides.
  expect(h.seen().filter(r => r.kind === 'driver.activity' && r.body === '总结')).toEqual([]);
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  expect(h.seen().filter(r => r.kind === 'driver.activity' && r.body === '总结')).toEqual([]);
  expect(h.seen().filter(r => r.kind === 'driver.terminal')).toHaveLength(1);
});

it('makes the adopted round live, replays the held turn on it and ends it with the turn', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  const vendorTurnId = started!.vendorTurnId as string;
  const target2 = expect.objectContaining({ round: expect.objectContaining({ attemptId: 'attempt-2' }) });
  expect(await h.adopt(2, vendorTurnId)).toMatchObject({ state: 'possiblySent' });
  // No input goes to the CLI: the turn is already running.
  expect(h.sent).toHaveLength(1);
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.roundOpenedV2', openRequestId: 'open-2', target: target2 }));
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.cancelReady', target: target2, evidenceRef: vendorTurnId }));
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: target2, body: '总结' }));
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.terminal', target: target2, state: 'completed' }));
});

it('runs a held turn on a round that opens before the engine adopts it, and reports the join', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  const vendorTurnId = started!.vendorTurnId as string;
  expect(await h.begin(2)).toMatchObject({ state: 'possiblySent' });
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorTurn', event: 'joined', vendorTurnId,
    joinedRound: expect.objectContaining({ attemptId: 'attempt-2' }), sourceRef: vendorTurnId + '/joined' }));
  // The joined turn completes cleanly without ending round 2 on its own result.
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  expect(h.seen().filter(r => r.kind === 'driver.terminal' && r.target.round.attemptId === 'attempt-2')).toEqual([]);
});

it.each([['treeChanged', true], ['roleChanged', true], ['handoff', false], ['openFailed', false]] as const)(
  'interrupts a declined %s turn=%s only when another tree or occupant serves the seat',
  async (reason, interrupted) => {
    const h = await hosted();
    const started = await selfTurn(h);
    const target = started!.target;
    expect(await h.decline(started!.vendorTurnId, reason, target)).toEqual({ declined: true, interrupted });
    expect(h.interrupt).toHaveBeenCalledTimes(interrupted ? 1 : 0);
    // The speech is on the ended round, with the decline's notice in place of the usual one.
    expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target, body: '总结' }));
    expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target, body: declineNotices[reason] }));
  },
);

it('keeps the turn running when the interrupt fails, and ignores a decline for another turn', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  expect(await h.decline('other-turn', 'treeChanged', started!.target)).toEqual({ declined: false, interrupted: false });
  h.interrupt.mockRejectedValueOnce(Error('CLI exited'));
  expect(await h.decline(started!.vendorTurnId, 'roleChanged', started!.target)).toEqual({ declined: true, interrupted: false });
  await h.output(text('还在说'));
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: started!.target, body: '还在说' }));
});

it('records a held turn on the ended round when the vendor exits before the engine decides', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  const vendorTurnId = started!.vendorTurnId as string;
  const endedNotice = h.waitReport(r => r.kind === 'driver.activity' && r.body === declineNotices.vendorClosed);
  const endedReport = h.waitReport(r => r.kind === 'driver.vendorTurn' && r.event === 'ended');
  h.ended.resolve();
  await Promise.all([endedNotice, endedReport]);
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorTurn', event: 'ended', vendorClosed: true,
    vendorTurnId, sourceRef: vendorTurnId + '/ended' }));
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: started!.target, body: '总结' }));
});

it('leaves a remote session direct: the turn is recorded on the ended round at once', async () => {
  const h = await hosted(false);
  expect(await selfTurn(h)).toBeUndefined();
  expect(h.seen().filter(r => r.kind === 'driver.vendorTurn')).toEqual([]);
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', body: '总结',
    target: expect.objectContaining({ round: expect.objectContaining({ attemptId: 'attempt-1' }) }) }));
});

it('refuses to adopt a turn this session does not hold', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  await expect(h.adopt(2, 'other-turn')).rejects.toThrow('No held vendor turn to adopt');
  // The original held turn remains declineable.
  expect(await h.decline(started!.vendorTurnId, 'openFailed', started!.target)).toEqual({ declined: true, interrupted: false });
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

it('keeps the pipe while a held turn has an unanswered PreToolUse, and hands it off once the turn is decided', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  await h.output(ownCall);
  // The callback lives only in this host. A successor would not have it.
  const release = h.session.releaseAtSafePoint();
  expect(await settledNow(release)).toBe(false);
  expect(h.detach).not.toHaveBeenCalled();
  await h.decline(started!.vendorTurnId, 'handoff', started!.target);
  await release;
  expect(h.detach).toHaveBeenCalledTimes(1);
});

it('holds a taken-over host\'s can_use_tool of a held turn until the decision, then answers it', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  const ask = { type: 'control_request', request_id: 'ask-tool', request: { subtype: 'can_use_tool', tool_name: 'Bash',
    input: { command: 'ls' }, tool_use_id: 'own-call' } };
  await h.output(ask);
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
  // When declined for handoff, the replay refuses the call, and the waiting callback answers that refusal.
  await h.decline(started!.vendorTurnId, 'handoff', started!.target);
  permissions.heldReleased();
  expect(await answer).toEqual({ behavior: 'deny', message: denyNotAdopted });
});

it('runs a held turn that names no notification on the round that opened, without ending that round', async () => {
  const h = await hosted();
  // Start a held turn directly after round 1 ends without a preceding task_notification.
  const started = await selfTurn(h, text('总结'), false);
  expect(started).toMatchObject({ kind: 'driver.vendorTurn', event: 'started', cause: { runIds: [], taskIds: [] } });
  expect(await h.begin(2)).toMatchObject({ state: 'possiblySent' });
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorTurn', event: 'joined', vendorTurnId: started!.vendorTurnId,
    joinedRound: expect.objectContaining({ attemptId: 'attempt-2' }) }));
  // The held turn's own result closes the turn, not round 2, which has not answered its input yet.
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  expect(h.seen().filter(r => r.kind === 'driver.terminal' && r.target.round.attemptId === 'attempt-2')).toEqual([]);
  await h.output({ type: 'user', isReplay: true, message: { role: 'user', content: 'second' }, uuid: h.store.snapshot().active!.promptId });
  await h.output({ type: 'result', subtype: 'success', result: '轮次答复', user_message_uuid: h.store.snapshot().active!.promptId });
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.terminal', state: 'completed',
    target: expect.objectContaining({ round: expect.objectContaining({ attemptId: 'attempt-2' }) }) }));
});

it('records a second turn held behind the first on the ended round when the vendor exits, without holding it again', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  await h.output({ type: 'result', subtype: 'success', result: '总结' });
  await h.output(text('第二段'));
  const secondDelivered = h.waitReport(r => r.kind === 'driver.activity' && r.body === '第二段');
  const endedReport = h.waitReport(r => r.kind === 'driver.vendorTurn' && r.event === 'ended');
  h.ended.resolve();
  await Promise.all([secondDelivered, endedReport]);
  expect(new Set(h.seen().filter(r => r.kind === 'driver.vendorTurn' && r.event === 'started').map(r => r.vendorTurnId)))
    .toEqual(new Set([started!.vendorTurnId]));
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: started!.target, body: '第二段' }));
});

it('announces a held turn again for an engine that reconnected, once per queue', async () => {
  const h = await hosted();
  const drainedFirst = h.nextDrained();
  const started = await selfTurn(h);
  await drainedFirst;
  expect(h.delivered.filter(r => r.kind === 'driver.vendorTurn' && r.event === 'started' && r.vendorTurnId === started!.vendorTurnId))
    .toHaveLength(1);
  // A new engine reconnects: announceHeld sends the held turn once on the new link.
  await h.reconnect();
  const since = h.delivered.length;
  const drainedSecond = h.nextDrained();
  const sending = Promise.withResolvers<void>();
  const releaseSend = Promise.withResolvers<void>();
  const deliver = h.connection.deliver;
  h.connection.deliver = async report => {
    if (report.kind === 'driver.vendorTurn' && 'event' in report && report.event === 'started') {
      sending.resolve();
      await releaseSend.promise;
    }
    return deliver(report);
  };
  const announced = h.waitReport(r => r.kind === 'driver.vendorTurn' && r.event === 'started', since);
  await h.session.announceHeld();
  await sending.promise;
  await h.session.announceHeld();
  releaseSend.resolve();
  expect(await announced).toMatchObject({ target: started!.target, cause: started!.cause });
  await drainedSecond;
  expect(h.delivered.slice(since).filter(r => r.kind === 'driver.vendorTurn' && r.event === 'started')).toHaveLength(1);
});

it('keeps no streaming increments of a held turn in its checkpoint', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  await h.output({ type: 'stream_event', parent_tool_use_id: null, event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '总' } } });
  await h.decline(started!.vendorTurnId, 'handoff', started!.target);
  // Only the held assistant speech was kept; the dropped stream delta is not emitted as speech.
  expect(h.seen().filter(r => r.kind === 'driver.activity' && r.body === '总')).toEqual([]);
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target: started!.target, body: '总结' }));
});

// With partial messages on, a turn's first frame is a stream increment; the complete message comes later.
const streamed = (event: object) => ({ type: 'stream_event', parent_tool_use_id: null, event });
const messageStart = streamed({ type: 'message_start', message: { id: 'm-s', model: 'model', role: 'assistant', content: [],
  usage: { input_tokens: 1, output_tokens: 1 } } });

it.each([['roleChanged', true], ['openFailed', false]] as const)(
  'declines a held turn with stream increments on %s (interrupted=%s) and keeps its later frames on the ended round',
  async (reason, interrupted) => {
    const h = await hosted();
    const started = await selfTurn(h, messageStart);
    const vendorTurnId = started!.vendorTurnId as string;
    const target = started!.target;
    expect(await h.decline(vendorTurnId, reason, target)).toEqual({ declined: true, interrupted });
    expect(h.interrupt).toHaveBeenCalledTimes(interrupted ? 1 : 0);
    const notices = () => h.seen().filter(r => r.kind === 'driver.activity' && r.activity?.kind === 'vendorEvent' &&
      r.sourceRef === vendorTurnId + '/selfWake');
    expect(notices()).toEqual([expect.objectContaining({ target, body: declineNotices[reason] })]);
    // The rest of the same turn arrives: it is not held again and not announced as another turn.
    await h.output(streamed({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '总' } }));
    await h.output(text('总结'));
    await h.output({ type: 'result', subtype: 'success', result: '总结' });
    expect(h.seen().filter(r => r.kind === 'driver.vendorTurn' && r.event === 'started')).toEqual([
      expect.objectContaining({ vendorTurnId })]);
    expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.activity', target, body: '总结' }));
    expect(notices()).toHaveLength(1);
    // Once ended, a subsequent round finishes on its own result rather than joining.
    expect(await h.begin(2)).toMatchObject({ state: 'possiblySent' });
    await h.output({ type: 'result', subtype: 'success', result: 'R2' });
    expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.terminal',
      target: expect.objectContaining({ round: expect.objectContaining({ attemptId: 'attempt-2' }) }) }));
  },
);

it('refuses a decline frame that fails its schema', async () => {
  const h = await hosted();
  const started = await selfTurn(h);
  await expect(h.decline(started!.vendorTurnId, 'unknown' as never, started!.target)).rejects.toThrow('Invalid decline frame');
  expect(await h.decline(started!.vendorTurnId, 'openFailed', started!.target)).toEqual({ declined: true, interrupted: false });
});

it('moves a backgrounded subagent\'s waiting PreToolUse off its round before the round ends, and answers it as the subagent\'s', async () => {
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
  const asked = Promise.withResolvers<ClaudeAdmission>();
  const admitted = Promise.withResolvers<void>();
  h.admit.mockImplementationOnce(() => { admitted.resolve(); return asked.promise; });
  const decision = h.hooks()(ask.request.input as never, 'child-tool', { signal: new AbortController().signal });
  await admitted.promise;
  expect(h.admit.mock.calls[0]![0]).not.toHaveProperty('child');
  // The owner sends the subagent to the background, and the round ends while the card waits.
  await h.output({ type: 'system', subtype: 'task_updated', task_id: 'task-1', patch: { is_backgrounded: true } });
  await h.output({ type: 'result', subtype: 'success', result: '收到', user_message_uuid: promptId });
  const order = h.seen().map(r => r.kind === 'driver.subagent' ? 'subagent/' + r.event + '/' + r.requestId : r.kind === 'driver.terminal' ? 'terminal' : '')
    .filter(Boolean);
  expect(order.indexOf('subagent/approvalPending/hook-1')).toBeGreaterThanOrEqual(0);
  expect(order.indexOf('subagent/approvalPending/hook-1')).toBeLessThan(order.indexOf('terminal'));
  // The waiting decision now belongs to the subagent: its answer closes the child's card and releases can_use_tool.
  asked.resolve({ kind: 'unlisted' });
  expect(await decision).toEqual({});
  expect(h.seen()).toContainEqual(expect.objectContaining({ kind: 'driver.vendorReply', vendorRequestId: 'hook-1', outcome: 'acknowledged' }));
});

it('allows tool calls on !adoptsVendorTurns() and openFailed self-wake turns via admit/ownerAsk without interrupting', async () => {
  const h = await hosted(false);
  await endRound1(h);
  await h.output({ type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed', summary: 'done' });
  await h.output({ type: 'assistant', parent_tool_use_id: null,
    message: { id: 'm-non-adopt', model: 'model', role: 'assistant', content: [
      { type: 'text', text: 'working' },
      { type: 'tool_use', id: 'remote-tool', name: 'Bash', input: { command: 'echo ok' } },
    ] } });
  await h.output({ type: 'control_request', request_id: 'hook-remote', request: { subtype: 'hook_callback', callback_id: 'hook',
    input: { hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: h.config.cwd, transcript_path: '',
      tool_name: 'Bash', tool_use_id: 'remote-tool', tool_input: { command: 'echo ok' } } } });
  h.admit.mockResolvedValueOnce({ kind: 'unlisted' });
  expect(await h.hooks()({ hook_event_name: 'PreToolUse', session_id: 'vendor-A', cwd: h.config.cwd, transcript_path: '',
    tool_name: 'Bash', tool_use_id: 'remote-tool', tool_input: { command: 'echo ok' } }, 'remote-tool',
    { signal: new AbortController().signal })).toEqual({});
  expect(h.admit).toHaveBeenCalledTimes(1);
  expect(h.interrupt).not.toHaveBeenCalled();

  // openFailed declined turn relays PreToolUse through admit and hands off once answered.
  const h2 = await hosted(true);
  const started = await selfTurn(h2);
  await h2.output(ownCall);
  const release = h2.session.releaseAtSafePoint();
  h2.admit.mockResolvedValueOnce({ kind: 'unlisted' });
  expect(await h2.decline(started!.vendorTurnId, 'openFailed', started!.target)).toEqual({ declined: true, interrupted: false });
  expect(h2.interrupt).not.toHaveBeenCalled();
  expect(await h2.hooks()(ownCall.request.input as never, 'own-call', { signal: new AbortController().signal })).toEqual({});
  await release;
  expect(h2.detach).toHaveBeenCalledTimes(1);
});
