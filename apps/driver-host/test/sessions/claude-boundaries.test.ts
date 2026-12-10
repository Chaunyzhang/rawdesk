import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { executionDigest, openRoundDigest, type ExecutionFrame, type LiveExecution } from '@rawdesk/contracts/harness';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import * as sdk from '@rawdesk/driver-claude/sdk';
import { CheckpointFile } from '../../src/checkpoint.js';
import type { EngineConnection } from '../../src/engine-link.js';
import { HostedSession } from '../../src/session.js';
import { claudeProtocol, HostedSessions } from '../../src/sessions.js';
import { device, header, setup } from './fixtures.js';

async function fixture(dir: string) {
  const { seat, tree, open, mail, workspace, permit } = setup('A', sdk.claudeDriverVersion);
  const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A', { testSkipSync: true });
  const written = vi.fn(), detach = vi.fn(async () => {});
  const launch = vi.fn(() => ({ events: new EventEmitter(), output: (async function* () {})(), killed: false,
    exitCode: null, kill: () => false, endInput: async () => {} }));
  const send = vi.fn<(id: string, body: unknown) => void>();
  const publish = vi.fn(async () => {});
  let callbacks: Parameters<typeof sdk.startClaude>[3];
  const start = vi.spyOn(sdk, 'startClaude').mockImplementation((config, _id, port, handlers) => {
    callbacks = handlers;
    port.launch({ command: config.executable, args: [], cwd: dir, env: {}, signal: new AbortController().signal });
    return { finished: new Promise<void>(() => {}), launchEvidence: () => undefined, publishRawdeskMcp: publish,
      send(id, body) {
        send(id, body);
        void port.write({ kind: 'tree.stdin', tree, header: header('input'), continued: false,
          bytesBase64: Buffer.from(JSON.stringify({ type: 'user', uuid: id }) + '\n').toString('base64') });
      } };
  });
  const consume = vi.fn(async () => 'consumed' as const);
  const config = { executable: process.execPath, cwd: dir, configDir: dir, tree, environment: {}, model: 'model', systemPrompt: '',
    grantVersion: 1, driverVersion: sdk.claudeDriverVersion, settingsVersion: 'config', accountConfigVersion: '1', accountRef: permit.binding.accountRef,
    workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' }, apiBudget: { scope: 'query' as const, remainingUsd: 1 } };
  const hosted = new HostedSession(store, { proxy: { tree, header, launch, write: written, acknowledge: vi.fn() },
    pipe: { hasUnreadOutput: () => false, detach }, registration: async () => ({ ...device, engineLaunchId: 'engine' }),
    resolve: async () => config, consumePermit: consume, decide: vi.fn(), admit: vi.fn(), bindWrapperDispatch: undefined,
    rawdeskMcpUrl: async () => 'http://localhost/test', modelUsageDifferences: vi.fn() }, 'host');
  const commands = new Map<string, LiveExecution>();
  const opens = new Map<string, typeof open>();
  const endpoint = await new HostedSessions('driver', sdk.claudeDriverVersion, 'host').bind(store, seat, 1, claudeProtocol(hosted), {
    issuedOpen: async id => { const original = opens.get(id); return original && { ...original, kind: 'driver.openRoundV2', originalRequestId: id }; },
    consumePermit: consume, execution: id => commands.get(id),
  });
  const reports: Parameters<EngineConnection['deliver']>[0][] = [];
  const reportWaiters: ((report: Parameters<EngineConnection['deliver']>[0]) => boolean)[] = [];
  const drainedWaiters: (() => void)[] = [];
  let connection: EngineConnection = { local: device, peer: device, generation: 1, engineLaunchId: 'engine',
    async deliver(report) {
      reports.push(report);
      for (let i = reportWaiters.length - 1; i >= 0; i--) {
        if (reportWaiters[i]!(report)) reportWaiters.splice(i, 1);
      }
      if (report.kind === 'driver.checkpoint') return {};
    },
    drained() {
      for (const resolve of drainedWaiters.splice(0)) resolve();
    } };
  const nextDrained = () => new Promise<void>(resolve => drainedWaiters.push(resolve));
  const waitForReport = (match: (report: Parameters<EngineConnection['deliver']>[0]) => boolean) =>
    reports.some(match) ? Promise.resolve() : new Promise<void>(resolve => {
      reportWaiters.push(report => { if (!match(report)) return false; resolve(); return true; });
    });
  const handshake = () => endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: header('connect', connection.generation), challenge: 'q' });
  await handshake();
  function reconnect() {
    connection = { ...connection, generation: connection.generation + 1 };
    return handshake();
  }
  function begin(n: number) {
    const id = 'open-' + n;
    const body = { ...open, header: header(id, connection.generation), permit: { ...permit, consumptionId: 'usage-' + n, permitId: 'permit-' + n,
      binding: { ...permit.binding, round: { ...permit.binding.round, attemptId: 'attempt-' + n, roundId: 'round-' + n } } } };
    const frame = { ...body, parameterDigest: openRoundDigest(body) };
    opens.set(id, frame);
    return endpoint.open(connection, frame);
  }
  function intervene(id: string) {
    const state = store.snapshot();
    const command = { session: endpoint.address, target: state.active!.live.target, permit: state.admission!.permit,
      originalRequestId: state.admission!.requestId, intent: { kind: 'intervene' as const, inputs: [mail] as [typeof mail] } };
    const frame: ExecutionFrame = { ...command, kind: 'harness.execute', header: header(id, connection.generation), parameterDigest: executionDigest(command) };
    commands.set(id, frame);
    return endpoint.execute(connection, frame);
  }
  let sequence = 0;
  function output(body: object) {
    const line = JSON.stringify({ uuid: 'raw-' + ++sequence, session_id: 'vendor-A', ...body });
    const frame: TreeOutput = { tree, header: header('raw'), kind: 'tree.output', stream: 'stdout', sequence,
      continued: false, bytesBase64: Buffer.from(line + '\n').toString('base64') };
    return callbacks.record(frame);
  }
  return { store, hosted, start, launch, publish, send, consume, detach, endpoint, begin, intervene, output, reports,
    disconnect: () => endpoint.disconnect(connection), reconnect, nextDrained, waitForReport };
}

async function withHost(work: (host: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 's7-claude-'));
  try {
    const host = await fixture(dir);
    try { await work(host); }
    finally { await host.store.release(); }
  } finally { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); }
}

it('classifies open failures on either side of proxy launch and preserves the original receipt', () => withHost(async h => {
  h.start.mockImplementationOnce(() => { throw new Error('cwd identity changed'); });
  expect(await h.begin(1)).toEqual({ state: 'notSent', sourceRef: 'open-1' });
  expect(h.store.snapshot().active).toBeUndefined();
  expect(await h.begin(1)).toMatchObject({ state: 'notSent' });
  expect(h.launch).not.toHaveBeenCalled();
  h.publish.mockRejectedValueOnce(new Error('publish failed after launch'));
  await expect(h.begin(2)).rejects.toThrow('publish failed');
  expect(h.launch).toHaveBeenCalledTimes(1);
  expect(await h.begin(2)).toEqual({ state: 'possiblySent', sourceRef: 'open-2' });
  expect(h.store.snapshot().active?.openRequestId).toBe('open-2');
  expect(h.consume).toHaveBeenCalledTimes(2);
}));

it('permits a retry before intervention reaches the SDK and fences retries after SDK entry', () => withHost(async h => {
  await h.begin(1);
  expect(await h.intervene('mail')).toEqual({ state: 'notSent', sourceRef: 'mail' });
  expect(h.store.snapshot().commands).toEqual([]);
  await h.output({ type: 'system', subtype: 'init', model: 'model' });
  const live = vi.spyOn(h.hosted, 'vendorLive').mockReturnValueOnce(true).mockReturnValueOnce(false);
  expect(await h.intervene('mail')).toMatchObject({ state: 'notSent' });
  live.mockRestore();
  expect(h.store.snapshot().active).toMatchObject({ interventionMail: { batches: [] } });
  h.send.mockImplementationOnce(() => { throw new Error('SDK enqueue failed'); });
  await expect(h.intervene('mail')).rejects.toThrow('SDK enqueue failed');
  expect(await h.intervene('mail')).toEqual({ state: 'possiblySent', sourceRef: 'mail' });
  expect(h.send).toHaveBeenCalledTimes(2);
}));

it('delivers a concurrent result once after an unsent intervention rolls back and opens the next round', () => withHost(async h => {
  await h.begin(1);
  await h.output({ type: 'system', subtype: 'init', model: 'model' });
  const result = Promise.withResolvers<'new' | 'replayed'>();
  const handle = h.hosted.handle.bind(h.hosted);
  vi.spyOn(h.hosted, 'handle').mockImplementationOnce((...args) => {
    const sender = handle(...args);
    // sendClaudeMail registers the batch before yielding. Queue the CLI's result
    // and detach the engine while that registration is still waiting on disk.
    queueMicrotask(() => {
      result.resolve(h.output({ type: 'result', subtype: 'success', result: 'done' }));
      h.disconnect();
    });
    return sender;
  });
  expect(await Promise.all([h.intervene('mail'), result.promise])).toEqual([{ state: 'notSent', sourceRef: 'mail' }, 'new']);
  expect(h.send).toHaveBeenCalledTimes(1);
  const state = h.store.snapshot();
  expect(state.active).toBeUndefined();
  const terminals = state.reports.filter(({ report }) => report.kind === 'driver.terminal');
  expect(terminals).toMatchObject([{ report: { state: 'completed', finalText: 'done', target: { round: { attemptId: 'attempt-1' } } } }]);
  const drained = h.nextDrained();
  await h.reconnect();
  await drained;
  expect(h.store.snapshot().reports).toEqual([]);
  expect(h.reports.filter(r => r.kind === 'driver.terminal')).toMatchObject([{ header: { requestId: terminals[0]!.id } }]);
  expect(await h.begin(2)).toMatchObject({ state: 'possiblySent', sourceRef: 'open-2' });
  expect(h.store.snapshot().active?.live.target.round.attemptId).toBe('attempt-2');
  expect(h.start).toHaveBeenCalledTimes(1);
}));

it('reports the platform budget for each permit when the warm round has no second init', () => withHost(async h => {
  const secondNotice = h.waitForReport(r => r.kind === 'driver.activity' && r.sourceRef === 'usage-2/api-budget');
  for (const n of [1, 2]) {
    await h.begin(n);
    if (n === 1) await h.output({ type: 'system', subtype: 'init', model: 'model' });
    await h.output({ type: 'user', isReplay: true, message: { role: 'user', content: 'input' }, uuid: h.store.snapshot().active!.promptId });
    await h.output({ type: 'result', subtype: 'success', result: 'ok' });
    expect(h.store.snapshot().active).toBeUndefined();
  }
  await secondNotice;
  const notices = h.reports.filter(r => r.kind === 'driver.activity' && r.sourceRef.endsWith('/api-budget'));
  expect(notices).toMatchObject([1, 2].map(n => ({ sourceRef: 'usage-' + n + '/api-budget', activity: { kind: 'vendorEvent' },
    target: { round: { attemptId: 'attempt-' + n } } })));
  expect(h.start).toHaveBeenCalledTimes(1);
  expect(h.consume).toHaveBeenCalledTimes(2);
}));

it('holds a planned cold handoff until a record already in progress commits', () => withHost(async h => {
  await h.begin(1);
  const record = h.store.record.bind(h.store);
  const resume = Promise.withResolvers<void>();
  vi.spyOn(h.store, 'record').mockImplementationOnce(async (...args) => { await resume.promise; return record(...args); });
  const writing = h.output({ type: 'system', subtype: 'init', model: 'model' });
  const moving = h.endpoint.releaseAtSafePoint();
  expect(h.detach).not.toHaveBeenCalled();
  resume.resolve();
  await writing;
  expect((await moving).contiguousThrough).toBe(1);
  expect(h.detach).toHaveBeenCalledTimes(1);
}));
