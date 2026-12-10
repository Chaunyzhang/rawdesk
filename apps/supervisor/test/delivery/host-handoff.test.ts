import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import { reportMessages } from '../../src/host-messages.js';
import { hostSessions, type Host, type OriginalDispatch } from '../../src/host-session.js';
import { toolSessions } from '../../src/host-tools.js';
import { load, local } from './world-round-fixture.js';

const [{ running }, { roundWriterActions }, { worldCommit }] = await Promise.all([
  'apps/engine/test/support/role-commands.ts', 'apps/engine/src/execution/reconnect-actions.ts',
  'apps/engine/src/runtime/writer-commands.ts',
].map(load));

it.each(['exit', 'unconfirmed', 'invalidDriverReport'])('handles %s before the next writer has attached the host', async event => {
  const f = running(), { tree, header, permit } = f.frame, { round } = f;
  const root = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'rd-g13-'));
  const sockets = process.platform === 'win32' ? join(root, 'rd-S-1-5-21-' + 'a'.repeat(20)) : root;
  const opened = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const end = Promise.withResolvers<IteratorResult<string>>(), transfer = Promise.withResolvers<WriterIdentity>();
  const socket = new Socket();
  const child = Object.assign(new EventEmitter(), { connected: true, disconnect() {},
    send(packet: { method?: string }) { if (packet.method === 'open') opened.resolve(); } });
  const current: Host = { child, socket, tree, header, open: f.frame, seat: { role: round.role, occupancyGeneration: round.occupancyGeneration },
    verified: true, generation: 1,
    registration: { ...local.host, engineLaunchId: header.engineLaunchId }, environment: {}, credentialNames: {} };
  const next: WriterIdentity = { world: local.world, writerEpoch: 2, engineLaunchId: 'successor',
    build: { buildId: 'fixture', artifactDigest: 'b'.repeat(64) } };
  const controls = new Map([[round.role.roleId, { attemptId: round.attemptId }]]);
  const writer = roundWriterActions({ db: f.db, commit: worldCommit(f.writer, local.world, local.owner), identity: next,
    liveControls: controls, committed: { postMessage() {} }, schedule() {} });
  const writerCall = vi.fn(async (owner: WriterIdentity, action: string, value?: unknown) => {
    expect(owner).toEqual(next);
    return writer[action](value);
  });
  const onError = vi.fn(), hosts = new Map<string, Host>(), writers = new Map<string, WriterIdentity>();
  const transfers = new Map([[local.world.worldId, transfer]]);
  const tools = { ...toolSessions({ sockets, hosts, gitTools: { git: 'git', gh: 'gh' }, ledger: vi.fn() }), approval: vi.fn() };
  const messages = reportMessages({ closeToolReports: tools.closeToolReports, writerCall, onError });
  const serve = hostSessions({ instanceRoot: root, sockets, local: local.host, hosts, writers, transfers, writerCall, onError,
    stopping: () => false, development: undefined, retire() {}, releaseSeatTree() { current.closing = true; return release.promise; },
    tools, messages: new Map(Object.entries(messages)) });
  let serving: Promise<void> | undefined;
  try {
    await mkdir(join(sockets, tree.launchId), { recursive: true });
    serving = serve(current, undefined, root, { lines: { next: () => end.promise }, config: {}, wrapperPath: root,
      workspace: { cwd: root, workspaceIdentity: { workspace: f.frame.workspace, volumeId: 'disk', fileId: 'root' } },
      challenge: f.row('execution.send', round.attemptId).challenge } satisfies OriginalDispatch);
    await Promise.race([opened.promise, serving]);
    expect(current.observation).toBeUndefined();
    const old = { round, tree, connectionGeneration: 1, engineLaunchId: header.engineLaunchId };
    if (event === 'unconfirmed') {
      // registerWriter publishes its writer before reattach obtains the tree positions.
      writers.set(local.world.worldId, next);
      transfer.resolve(next);
      transfers.clear();
    }
    if (event === 'exit') {
      child.connected = false;
      child.emit('disconnect');
      child.emit('exit');
      expect(hosts.has(tree.launchId)).toBe(false);
    } else {
      child.emit('message', { id: 'failure', method: event, params: { openFailed: true, reason: event } });
    }
    if (event === 'invalidDriverReport') {
      // The new connection takes ownership while the failed open is releasing its tree.
      const { request } = writer.beginReconnect({ attemptId: round.attemptId });
      current.generation = request.header.connectionGeneration;
      current.registration = { ...local.host, engineLaunchId: next.engineLaunchId };
    }
    writers.set(local.world.worldId, next);
    transfer.resolve(next);
    transfers.clear();
    release.resolve();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(writerCall.mock.calls.filter(([, action]) => action === 'registerHostObservation')).toEqual([[next, 'registerHostObservation', old]]);
    const marks = writerCall.mock.calls.filter(([, action]) => action === 'markUnconfirmed');
    const state = f.row('occupancy.attempt', round.attemptId).state;
    if (event === 'invalidDriverReport') {
      expect(marks).toHaveLength(0);
      expect(state).toBe('inRound');
      expect(f.row('budget.reservation', permit.intentId).state).toBe('reserved');
      expect(controls.has(round.role.roleId)).toBe(true);
    } else {
      expect(marks).toHaveLength(1);
      // Only records hostLost synchronously; engine stops the original process tree asynchronously before handing over.
      expect(state).toBe('needsReconciliation');
      expect(f.row('execution.reconnect', round.attemptId).hostLost).toBe(true);
      expect(f.row('budget.reservation', permit.intentId).state).toBe('settled');
      expect(controls.has(round.role.roleId)).toBe(false);
    }
    expect(onError).not.toHaveBeenCalled();
  } finally {
    current.closing = true;
    child.connected = false;
    child.emit('exit');
    transfer.resolve(next);
    release.resolve();
    end.resolve({ done: true, value: undefined });
    socket.destroy();
    try { await serving; } finally { await rm(root, { recursive: true, force: true }); }
  }
});

it('releases an un-opened verified tree when the host exits after the engine socket has ended', async () => {
  const f = running(), { tree, header } = f.frame, { round } = f;
  const root = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'rd-host-open-'));
  const sockets = process.platform === 'win32' ? join(root, 'rd-S-1-5-21-' + 'a'.repeat(20)) : root;
  const opened = Promise.withResolvers<void>();
  const end = Promise.withResolvers<IteratorResult<string>>();
  const socket = Object.assign(new EventEmitter(), { writableEnded: false, end: vi.fn(() => { socket.writableEnded = true; }) });
  const child = Object.assign(new EventEmitter(), { connected: true, disconnect() {},
    send: vi.fn((packet: { method?: string }) => { if (packet.method === 'open') opened.resolve(); }) });
  const current: Host = {
    child, socket: socket as never, tree, header, open: f.frame,
    seat: { role: round.role, occupancyGeneration: round.occupancyGeneration },
    verified: true, generation: 1,
    registration: { ...local.host, engineLaunchId: header.engineLaunchId },
    environment: {}, credentialNames: {},
  };
  const hosts = new Map<string, Host>(), writers = new Map<string, WriterIdentity>(), transfers = new Map();
  const tools = { ...toolSessions({ sockets, hosts, gitTools: { git: 'git', gh: 'gh' }, ledger: vi.fn() }), approval: vi.fn() };
  const releaseSeatTree = vi.fn(async () => {});
  const onError = vi.fn();
  const serve = hostSessions({
    instanceRoot: root, sockets, local: local.host, hosts, writers, transfers, writerCall: vi.fn(), onError,
    stopping: () => false, development: undefined, retire() {}, releaseSeatTree,
    tools, messages: new Map(),
  });
  let serving: Promise<void> | undefined;
  try {
    await mkdir(join(sockets, tree.launchId), { recursive: true });
    serving = serve(current, undefined, root, {
      lines: { next: () => end.promise }, config: {}, wrapperPath: root,
      workspace: { cwd: root, workspaceIdentity: { workspace: f.frame.workspace, volumeId: 'disk', fileId: 'root' } },
      challenge: f.row('execution.send', round.attemptId).challenge,
    } satisfies OriginalDispatch);
    await Promise.race([opened.promise, serving]);
    socket.writableEnded = true;
    child.emit('exit');
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(releaseSeatTree).toHaveBeenCalledTimes(1);
    expect(releaseSeatTree).toHaveBeenCalledWith({ ...current.seat, tree });
    expect(onError).not.toHaveBeenCalled();
  } finally {
    current.closing = true;
    end.resolve({ done: true, value: undefined });
    try { await serving; } finally { await rm(root, { recursive: true, force: true }); }
  }
});
