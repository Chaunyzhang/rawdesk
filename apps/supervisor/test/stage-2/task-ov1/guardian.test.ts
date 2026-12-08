import { EventEmitter } from 'node:events';
import { Socket } from 'node:net';
import { expect, it, vi } from 'vitest';
import { SharedTreePeer } from '../../../src/shared-tree-peer.js';
import { dispatchControls } from '../../../src/host-dispatch.js';
import { hostRequest } from '../../../src/host-session.js';
import { hostTrees } from '../../../src/host-trees.js';
import { hostReconnect } from '../../../src/host-reconnect.js';
import { launchMessages } from '../../../src/host-messages.js';
import type { HostSession } from '../../../src/host-session.js';

function carrier() {
  return Object.assign(new EventEmitter(), { connected: true, disconnect: vi.fn(), kill: vi.fn(() => true), send: vi.fn((_message: object, _done?: (error: Error | null) => void) => true) });
}

it('settles the old request on move and accepts only a successor reply to the next one', async () => {
  const old = carrier(), next = carrier(), peer = new SharedTreePeer(old);
  const pending = hostRequest(peer, 'adoptLive', 'adopted', {}).then(() => 'ok', () => 'lost');
  peer.move(next);
  expect(await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve('pending')))])).toBe('lost');
  const answer = hostRequest(peer, 'adoptLive', 'adopted', {});
  const { id } = next.send.mock.lastCall![0] as { id: string };
  old.emit('message', { id, method: 'adopted', result: 'old' });
  next.emit('message', { id, method: 'adopted', result: 'new' });
  await expect(answer).resolves.toBe('new');
});

it('closes a dispatched mail on physical IPC disconnect', () => {
  const child = carrier(), socket = new Socket();
  try {
    const { control } = dispatchControls({ hosts: new Map([['tree', { child }]]) } as never);
    control({ launchId: 'tree', message: { method: 'execute' } }, socket);
    child.emit('disconnect');
    expect(socket.destroyed).toBe(true);
  } finally { socket.destroy(); }
});

it('reports a writer-owned round missing from the local inventory for reconciliation', async () => {
  const tree = { launchId: 'gone', treeId: 'tree', treeGeneration: 1 };
  const writer = {}, round = { attemptId: 'attempt', role: { roleId: 'role' } };
  const observation = { originalId: round.attemptId, identity: { round, tree, engineLaunchId: 'writer', open: { requestId: 'open' } }, generation: 1, version: 2 };
  const writerCall = vi.fn(async (_writer: object, action: string, _value?: unknown) =>
    action === 'reconnectRounds' ? { rounds: [{ id: round.attemptId, tree, observation }] } : {});
  const service = hostReconnect({ instanceRoot: '/nonexistent-rawdesk-ov1', writers: new Map([['world', writer]]),
    hosts: new Map(), writerCall } as never);
  await service.reconnectHosts();
  expect(writerCall).toHaveBeenCalledWith(writer, 'markUnconfirmed', { observation, reason: expect.any(String) });
});

it('treeControl returns the command error on the wire when writer identity differs', async () => {
  const service = hostTrees({ supervisor: { endpointFor: () => undefined } } as never);
  const end = vi.fn();
  await service.treeControl({ round: { role: { worldId: 'c' } }, tree: {}, action: 'read' }, { end } as never, 'old');
  expect(JSON.parse(end.mock.calls[0]![0])).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
});

it('stops waiting for a live proxy that never published ready when its seat is closing', async () => {
  const send = vi.fn();
  const current = { child: { connected: true, send }, tree: { launchId: 'tree' }, open: { permit: { binding: { round: {} } } },
    vendor: { async start(_call: unknown, _header: unknown, options: { ready(pid: number): Promise<void> }) {
      Object.assign(current, { closing: true });
      await options.ready(process.pid);
    } } };
  const session = { current, versionRoot: '/tmp', original: { challenge: { header: { requestId: 'launch' } }, workspace: { cwd: '/tmp' } }, dir: '/nonexistent-rawdesk-ov1' };
  vi.useFakeTimers();
  try {
    const launch = launchMessages({ local: {} as never, instanceRoot: '/tmp', stopping: () => false }).launch!(
      session as unknown as HostSession, { id: 'call', method: 'launch', params: { cwd: '/tmp' } });
    await vi.advanceTimersByTimeAsync(20);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ id: 'call', error: expect.any(String) }));
    await launch;
  } finally { vi.useRealTimers(); }
});

it('finishes reconciliation of the other round before returning when one lost its permit', async () => {
  const writer = {}, round = { attemptId: 'second', role: { roleId: 'second' } };
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const writerCall = vi.fn(async (_writer: object, action: string, value?: { observation?: { originalId: string } }) => {
    if (action === 'reconnectRounds') return { rounds: ['first', 'second'].map(id =>
      ({ id, tree: { launchId: id }, observation: { originalId: id, identity: { engineLaunchId: 'writer', open: { requestId: id } }, generation: 1, version: 2 } })) };
    if (action === 'markUnconfirmed' && value?.observation?.originalId === 'first') throw Error('No original confirmed send');
    if (action === 'markUnconfirmed') { started.resolve(); await finish.promise; }
    return { expectedRound: round };
  });
  const service = hostReconnect({ instanceRoot: '/nonexistent-rawdesk-ov1', writers: new Map([['world', writer]]),
    hosts: new Map(), writerCall } as never);
  const run = service.reconnectHosts().then(() => 'done', () => 'failed');
  try {
    await started.promise;
    expect(await Promise.race([run, new Promise(resolve => setImmediate(() => resolve('waiting')))])).toBe('waiting');
    expect(writerCall).not.toHaveBeenCalledWith(writer, 'beginReconnect', { attemptId: 'second' });
  } finally { finish.resolve(); await run; }
  await expect(run).resolves.toBe('done');
});
