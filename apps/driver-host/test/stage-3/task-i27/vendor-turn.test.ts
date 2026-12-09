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
import { vendorTurnNotice } from '../../../src/subagent-text.js';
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
      send(id: string) { sent.push(id); }, interrupt } as never;
  });
  const config = { executable: process.execPath, cwd: dir, configDir: dir, tree, environment: {}, systemPrompt: '', model: 'model',
    grantVersion: 1, driverVersion: sdk.claudeDriverVersion, settingsVersion: 'config', accountConfigVersion: '1', accountRef: permit.binding.accountRef,
    workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' } };
  const session = new HostedSession(store, { proxy: { tree, header, launch, write: vi.fn(), acknowledge: vi.fn() },
    pipe: { hasUnreadOutput: () => false, detach: async () => {} }, registration: async () => ({ ...device, engineLaunchId: 'engine' }),
    resolve: async () => config, consumePermit: async () => 'consumed' as const, decide: vi.fn(), admit: vi.fn(), bindWrapperDispatch: undefined,
    rawdeskMcpUrl: async () => 'http://localhost/test', modelUsageDifferences: vi.fn(), adoptsVendorTurns: () => adopts,
    opening: launched => ({ session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId }, launch: launched,
      runtime: { execution: device, driverId: 'claude', platform: 'test', authMode: 'subscription', configurationDigest: 'b'.repeat(64) } }) }, 'host');
  const issued = new Map<string, object>();
  const endpoint = await new HostedSessions('driver', sdk.claudeDriverVersion, 'host').bind(store, seat, 1, claudeProtocol(session), {
    issuedOpen: async id => issued.get(id) as never, consumePermit: async () => 'consumed' as const, execution: () => undefined,
  });
  const connection: EngineConnection = { local: device, peer: device, generation: 1, engineLaunchId: 'engine',
    async deliver(report) { if (report.kind === 'driver.checkpoint') return {}; } };
  await endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: header('connect', 1), challenge: 'q' });
  const permitFor = (n: number) => ({ ...permit, consumptionId: 'usage-' + n, permitId: 'permit-' + n, intentId: 'open-' + n,
    binding: { ...permit.binding, round: { ...permit.binding.round, attemptId: 'attempt-' + n, roundId: 'round-' + n } } });
  let sequence = 0;
  const reports = () => store.snapshot().reports.map(entry => entry.report);
  const extra = () => (store.snapshot().extraReports ?? []).map(entry => entry.report);
  const all = () => [...reports(), ...extra()];
  return {
    store, session, interrupt, sent, reports, extra, all, connection, ended,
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
async function selfTurn(h: Host) {
  expect(await h.begin(1)).toMatchObject({ state: 'possiblySent' });
  await h.output({ type: 'system', subtype: 'init', model: 'model' });
  await h.output({ type: 'user', isReplay: true, message: { role: 'user', content: 'input' }, uuid: h.store.snapshot().active!.promptId });
  await h.output({ type: 'assistant', parent_tool_use_id: null, user_message_uuid: h.store.snapshot().active!.promptId,
    message: { id: 'm-1', model: 'model', role: 'assistant', content: [{ type: 'tool_use', id: 'agent-call', name: 'Agent', input: { prompt: 'p', run_in_background: true } }] } });
  await h.output({ type: 'system', subtype: 'task_started', task_id: 'task-1', tool_use_id: 'agent-call', description: 'child' });
  await h.output({ type: 'result', subtype: 'success', result: '收到', user_message_uuid: h.store.snapshot().active!.promptId });
  expect(h.store.snapshot().active).toBeUndefined();
  await h.output({ type: 'system', subtype: 'task_notification', task_id: 'task-1', status: 'completed', summary: 'done' });
  await h.output(text('总结'));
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
