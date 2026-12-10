import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { siblingEndpoint } from '@rawdesk/device-transport/local';
import { transferLiveTree } from '../../src/host-recycle.js';
import { hostRequest } from '../../src/host-session.js';
import { saveEntry } from '../../src/inventory.js';
import { SharedTreePeer } from '../../src/shared-tree-peer.js';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { originalRound } from '../support/original-round.js';

const processState = { snapshot: new Map() };

function carrier(pid = 2002) {
  type Packet = { method: string; id: string; challenge?: { challenge: string } };
  const queued: Packet[] = [], waiters: ((packet: Packet) => void)[] = [];
  const peer = Object.assign(new EventEmitter(), {
    pid,
    connected: true,
    disconnect() {},
    send(packet: Packet) {
      const resolve = waiters.shift();
      if (resolve) resolve(packet);
      else queued.push(packet);
      return true;
    },
  });
  return {
    peer,
    nextMessage: () => (queued.length ? Promise.resolve(queued.shift()!) : new Promise<Packet>(resolve => waiters.push(resolve))),
  };
}

it('fails pending host requests immediately when moving to a replacement carrier', async () => {
  const disconnectedOld = carrier(2001), disconnectedNext = carrier(2002);
  const disconnectedTree = new SharedTreePeer(disconnectedOld.peer);
  const interrupted = hostRequest(disconnectedTree, 'adoptLive', 'adopted', {});
  await disconnectedOld.nextMessage();
  disconnectedTree.move(disconnectedNext.peer);
  await expect(Promise.race([
    interrupted.then(() => 'accepted', (error: Error) => error.message),
    Promise.resolve().then(() => 'waiting'),
  ])).resolves.toBe('Host disconnected during adoptLive');
});

it('completes recycle only on the replacement carrier and the original adopt request', async () => {

  const root = mkdtempSync(join(tmpdir(), 'rd-u06b-'));
  const controlSocket = join(root, 'control.sock');
  const hostSocket = siblingEndpoint(controlSocket, 'host.sock');
  const { frame: { launch, inputs }, link } = originalRound();
  const snapSpy = vi.spyOn(processIdentity, 'readProcessSnapshot').mockImplementation(async () => processState.snapshot);
  const round = launch.permit.binding.round;
  const header = { ...launch.header };
  const proxy = { pid: 1001, parentPid: 1, processGroupId: 1001, startedAtUnixMicros: 11 };
  const agent = { pid: 1002, parentPid: 1001, processGroupId: 1001, startedAtUnixMicros: 12 };
  processState.snapshot = new Map([[proxy.pid, proxy], [agent.pid, agent]]);
  const executableDigest = 'b'.repeat(64);
  const bootId = 'boot-1';

  const controlServer = createServer(socket => {
    const lines = createInterface({ input: socket });
    lines.on('line', line => {
      const req = JSON.parse(line);
      socket.write(JSON.stringify({
        kind: 'tree.identity',
        tree: launch.tree,
        header: { ...req.header, sender: req.header.receiver, receiver: req.header.sender },
        challenge: req.challenge,
        bootId,
        executableDigest,
        proxy,
        agent,
        activeRound: round,
        positions: [],
        fileDescriptorLimit: 1024,
        unconfirmedBytes: 0,
      }) + '\n');
    });
  });
  const hostServer = createServer(socket => {
    socket.once('data', () => socket.end('ok'));
  });
  await Promise.all([
    new Promise<void>(resolve => controlServer.listen(controlSocket, resolve)),
    new Promise<void>(resolve => hostServer.listen(hostSocket, resolve)),
  ]);

  try {
    await saveEntry(root, {
      tree: launch.tree,
      execution: link.execution,
      controller: header.sender,
      executableDigest,
      bootId,
      controlSocket,
      proxy,
      agent,
    }, true);

    const runCase = async (writerEngineLaunchId: string) => {
      const old = carrier(2001), next = carrier(2002);
      const tree = new SharedTreePeer(old.peer);
      const steps: string[] = [];
      let currentWriter = {
        world: link.world,
        engineLaunchId: link.engineLaunchId,
        build: { buildId: 'fixture', artifactDigest: executableDigest },
        writerEpoch: 1,
      };
      const fakeSocket = Object.assign(new EventEmitter(), { destroyed: false });
      const current = {
        tree: launch.tree,
        header,
        open: { permit: launch.permit },
        registration: { ...link.execution, engineLaunchId: link.engineLaunchId },
        verified: true,
        child: tree,
        socket: fakeSocket,
        credentialNames: {},
        environment: {},
      };
      const original = {
        challenge: { kind: 'tree.challenge' as const, header, tree: launch.tree, challenge: randomUUID() },
        config: {},
        workspace: { rootPath: root },
        wrapperPath: '/unused',
        lines: [][Symbol.iterator](),
        inputs,
      };
      const ports = {
        root,
        sockets: root,
        directory: root,
        local: link.execution,
        writer: () => currentWriter,
        owns: () => true,
        reportLoss: vi.fn(async () => {}),
        writerCall: vi.fn(async (_w, method) => {
          if (method === 'beginReconnect') {
            return {
              observation: { seen: true },
              request: { kind: 'tree.challenge', header: { ...header, engineLaunchId: writerEngineLaunchId, connectionGeneration: header.connectionGeneration + 1 }, tree: launch.tree, challenge: 'reconnect-ch' },
            };
          }
          return {};
        }),
      };

      const transfer = transferLiveTree(current as never, original as never, ports);
      const done = transfer(next.peer as never, async () => { tree.move(next.peer); steps.push('activated'); });

      const rel = await old.nextMessage();
      expect(rel.method).toBe('releaseAtSafePoint');
      steps.push('released');
      old.peer.emit('message', { method: 'safePointReleased', id: rel.id, result: { generation: 1, config: {}, launch: {}, session: { tree: launch.tree } } });

      if (writerEngineLaunchId !== link.engineLaunchId) {
        currentWriter = { ...currentWriter, engineLaunchId: writerEngineLaunchId };
      }

      const adopt = await next.nextMessage();
      expect(adopt.method).toBe('adoptLive');
      old.peer.emit('message', { method: 'adopted', id: adopt.id, result: 'old generation' });
      next.peer.emit('message', { method: 'adopted', id: 'other-request', result: 'other request' });
      next.peer.emit('message', { method: 'safePointReleased', id: adopt.id, result: 'prior step' });
      expect(steps).toEqual(['released']);

      next.peer.emit('message', { method: 'adopted', id: adopt.id, result: {} });
      const follow = await next.nextMessage();
      steps.push(follow.method);
      if (follow.method === 'resumeReports') {
        next.peer.emit('message', { method: 'reportsResumed', id: follow.id, result: {} });
      } else {
        expect(follow.method).toBe('reattach');
        next.peer.emit('message', { method: 'attached', id: follow.challenge!.challenge });
      }
      await done;
      return steps;
    };

    expect(await runCase(link.engineLaunchId)).toEqual(['released', 'activated', 'resumeReports']);
    expect(await runCase('engine-next')).toEqual(['released', 'activated', 'reattach']);
  } finally {
    snapSpy.mockRestore();
    await Promise.all([
      new Promise<void>(resolve => controlServer.close(() => resolve())),
      new Promise<void>(resolve => hostServer.close(() => resolve())),
    ]);
    rmSync(root, { recursive: true, force: true });
  }
});
