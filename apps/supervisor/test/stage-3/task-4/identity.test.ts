import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it } from 'vitest';
import type { TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { replyHeader } from '../../../src/control.js';
import { readInventory, saveEntry, type InventoryEntry } from '../../../src/inventory.js';
import { reconnectTree } from '../../../src/reconnect.js';

it('reconnects only the original live proxy across two instance roots and PID reuse', async () => {
  const root = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'rd-id-'));
  const servers: Server[] = [];
  try {
    const company = { deviceId: 'company', instanceId: 'prod' };
    const tree = { treeId: 'tree', launchId: 'launch', treeGeneration: 1 };
    const processes = new Map<number, TreeIdentityReport['proxy']>();
    const entries: InventoryEntry[] = [];
    for (const [index, instanceId] of ['alpha', 'beta'].entries()) {
      const path = join(root, instanceId);
      const controlSocket = process.platform === 'win32'
        ? '\\\\.\\pipe\\' + basename(root) + '-' + instanceId : join(path, 'control.sock');
      const pid = 42 + 2 * index;
      const proxy = { pid, startedAtUnixMicros: 1700000000000000 + index, parentPid: 1, processGroupId: pid };
      const agent = { pid: pid + 1, startedAtUnixMicros: proxy.startedAtUnixMicros + 1000, parentPid: pid, processGroupId: pid + 1 };
      processes.set(pid, proxy);
      processes.set(pid + 1, agent);
      const execution = { deviceId: 'runner', instanceId };
      const executableDigest = 'd'.repeat(64);
      await saveEntry(path, { controller: company, execution, bootId: 'boot', tree, proxy, agent, executableDigest, controlSocket }, true);
      entries.push((await readInventory(path))[0]!);
      const server = createServer(socket => {
        const reader = createInterface({ input: socket });
        reader.once('line', line => {
          const request: TreeChallenge = JSON.parse(line);
          const header = request.header;
          if (header.protocolMajor !== 1 || header.connectionGeneration !== 3 || header.engineLaunchId !== 'engine' ||
              header.receiver.instanceId !== instanceId || header.receiver.deviceId !== execution.deviceId ||
              header.sender.instanceId !== company.instanceId || header.sender.deviceId !== company.deviceId ||
              request.tree.launchId !== tree.launchId || request.tree.treeId !== tree.treeId ||
              request.tree.treeGeneration !== tree.treeGeneration) { socket.end(); return; }
          socket.end(JSON.stringify({ kind: 'tree.identity', header: replyHeader(header), tree, challenge: request.challenge,
            proxy, agent, bootId: 'boot', executableDigest, positions: [], fileDescriptorLimit: 1024, unconfirmedBytes: 0
          } satisfies TreeIdentityReport) + '\n');
        });
      });
      servers.push(server);
      server.listen(controlSocket);
      await once(server, 'listening');
    }
    const connect = (entry: InventoryEntry, kernel = processes, bootId = 'boot') => {
      const header = { sender: company, receiver: entry.execution, engineLaunchId: 'engine', requestId: 'writer',
        connectionGeneration: 3, protocolMajor: 1 };
      return reconnectTree(entry, { execution: entry.execution, bootId, processes: kernel }, {
        request: { kind: 'tree.challenge', tree, challenge: 'writer-challenge', header }, proxyHeader: header,
      });
    };
    for (const entry of entries) {
      const other = entries.find(other => other !== entry)!;
      await expect(connect(entry)).resolves.toMatchObject({ tree, proxy: entry.proxy, agent: entry.agent, challenge: 'writer-challenge' });
      await expect(connect({ ...entry, controlSocket: other.controlSocket })).rejects.toThrow('closed');
      await expect(connect(entry, processes, 'later-boot')).rejects.toThrow('boot');
      const original = entry.proxy!;
      const reused = new Map(processes).set(original.pid, { ...original, startedAtUnixMicros: original.startedAtUnixMicros + 1 });
      await expect(connect(entry, reused)).rejects.toThrow('Original proxy is offline');
    }
  } finally {
    await Promise.all(servers.filter(server => server.listening).map(server => new Promise<void>(done => server.close(() => done()))));
    await rm(root, { recursive: true, force: true });
  }
});

it('names Windows control, registration and stdio pipes in the same SID and instance namespace', () => {
  const scope = 'S-1-5-21-123-' + 'a'.repeat(20);
  const directory = 'C:\\RawDesk\\instances\\prod\\ipc\\rd-' + scope;
  const prefix = '\\\\.\\pipe\\rawdesk-' + scope + '-';
  expect(localIpcPath(directory, 's.sock', 'win32')).toBe(prefix + 's');
  expect(localIpcPath(directory, 'e-123.sock', 'win32')).toBe(prefix + 'e-123');
  expect(localIpcPath(directory, 'abc.io', 'win32')).toBe(prefix + 'abc.io');
  expect(localIpcPath(directory + '\\launch', 'register.sock', 'win32')).toBe(prefix + 'launch!register.sock');
});
