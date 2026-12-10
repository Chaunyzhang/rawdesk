import { getEventListeners, once } from 'node:events';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { afterEach, expect, it, vi } from 'vitest';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import * as reconnect from '../../src/reconnect.js';
import { publishRecord, saveEntry } from '../../src/inventory.js';
import { officialPeerHost } from '../../src/peer-host.js';
import { originalRound } from '../support/original-round.js';

const mockReconnect = vi.fn();

const cleanup: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  try {
    while (cleanup.length) await cleanup.pop()!();
  } finally {
    vi.restoreAllMocks();
  }
});

it.each(['succeeds', 'fails'])('removes the abort stop listener on signal in finally when reattach %s', async outcome => {
  vi.spyOn(processIdentity, 'bootId').mockResolvedValue('executor-boot');
  vi.spyOn(processIdentity, 'socketPeerPid').mockResolvedValue(process.pid);
  vi.spyOn(processIdentity, 'readProcessSnapshot').mockResolvedValue(new Map([[process.pid, {
    pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1,
  }]]));
  vi.spyOn(reconnect, 'reconnectTree').mockImplementation((...args) => mockReconnect(...args));
  vi.spyOn(reconnect, 'registerTreeController').mockResolvedValue(process.pid);
  const scratch = await mkdtemp(join(tmpdir(), 'rd-stop-signal-'));
  const { frame, link, context } = originalRound(), { launch } = frame;
  const root = join(scratch, 'instances', link.execution.instanceId);
  const endpoint = { instanceId: link.execution.instanceId, instanceRoot: root };
  await mkdir(root, { recursive: true });
  const sockets = socketDirectory(endpoint);
  const treeSockets = join(sockets, launch.tree.launchId);
  await mkdir(treeSockets, { recursive: true });
  cleanup.push(async () => {
    await rm(sockets, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  });

  let reattachCount = 0;
  const accepted = new Set<Socket>();
  const sdkServer = createServer(socket => {
    accepted.add(socket);
    socket.once('close', () => accepted.delete(socket));
    socket.write(JSON.stringify({ method: 'retained', params: { tree: launch.tree, round: launch.permit.binding.round } }) + '\n');
    createInterface({ input: socket }).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'reattach') {
        reattachCount++;
        socket.write(JSON.stringify({
          method: 'attached',
          id: msg.challenge.challenge,
          ...(outcome === 'fails' && { error: 'refused' }),
        }) + '\n');
      }
    });
  });
  sdkServer.listen(localIpcPath(treeSockets, 'sdk.sock'));
  await once(sdkServer, 'listening');

  const host = officialPeerHost(root, link.execution, root, sockets);
  const controller = new AbortController();
  cleanup.push(async () => {
    controller.abort();
    host.detach();
    for (const s of accepted) s.destroy();
    await new Promise<void>(resolve => sdkServer.close(() => resolve()));
  });

  const identity = { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 };
  await saveEntry(root, {
    tree: launch.tree,
    execution: link.execution,
    controller: launch.header.sender,
    bootId: 'executor-boot',
    executableDigest: 'a'.repeat(64),
    controlSocket: localIpcPath(treeSockets, 'control.sock'),
    proxy: identity,
    agent: identity,
  }, true);
  await publishRecord(join(root, 'trees', launch.tree.launchId, 'driver.json'), {
    tree: launch.tree,
    host: { driverLaunchId: 'driver-1' },
    admission: { requestId: launch.header.requestId, digest: launch.parameterDigest, permit: launch.permit },
    reports: [],
  });

  const challenge = {
    ...context.challenge,
    challenge: 'stop-listener-challenge',
    header: { ...launch.header, engineLaunchId: link.engineLaunchId, connectionGeneration: link.connectionGeneration },
  };
  mockReconnect.mockImplementation(async (entry, _device, binding, register) => {
    const resolved = typeof binding === 'function' ? await binding() : binding;
    await register?.(entry, resolved.proxyHeader);
    return {
      kind: 'tree.identity',
      tree: launch.tree,
      header: challenge.header,
      challenge: challenge.challenge,
      bootId: 'executor-boot',
      executableDigest: 'a'.repeat(64),
      fileDescriptorLimit: 1024,
      unconfirmedBytes: 0,
      positions: [],
      proxy: identity,
      agent: identity,
    };
  });

  const report = vi.fn(async () => ({}));
  const archive = vi.fn();
  const result = await host.resume(launch, link, challenge, true, report, controller.signal, archive);

  expect(reattachCount).toBe(1);
  const listeners = getEventListeners(controller.signal, 'abort');
  expect(listeners.map(listener => listener.name)).not.toContain('stop');
  expect(result).toBe(outcome === 'succeeds' ? undefined : false);
});
