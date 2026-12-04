import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import type { TreeChallenge } from '@rawdesk/contracts/tree';
import { saveEntry } from '../src/inventory.js';
import { startTree } from '../src/start-tree.js';

// Fix the boot ID used to look up the existing launch. The control socket is real.
vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: (_file: string, _args: string[], done: (error: null, result: { stdout: string }) => void) =>
    done(null, { stdout: 'boot' }),
}));

it('rejects a stale identity reply on the startup control connection before checking processes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tree-'));
  const controlSocket = join(root, 'proxy.sock');
  const controller = { deviceId: 'company', instanceId: 'prod' };
  const execution = { deviceId: 'runner', instanceId: 'dev' };
  const header = { protocolMajor: 1, sender: controller, receiver: execution, engineLaunchId: 'engine',
    connectionGeneration: 1, requestId: 'start' };
  const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
  const proxy = { pid: 20, parentPid: 1, processGroupId: 20, startedAtUnixMicros: 1 };
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => {
      const challenge: TreeChallenge = JSON.parse(line);
      socket.end(JSON.stringify({ kind: 'tree.identity', tree, challenge: challenge.challenge, bootId: 'boot', proxy,
        executableDigest: 'digest', positions: [], fileDescriptorLimit: 1000, unconfirmedBytes: 0,
        header: { ...challenge.header, sender: execution, receiver: controller, requestId: 'stale' } }) + '\n');
    });
  });
  try {
    await saveEntry(root, { controller, execution, tree, bootId: 'boot', controlSocket, proxy, executableDigest: 'digest' }, true);
    server.listen(controlSocket);
    await once(server, 'listening');
    await expect(startTree({ kind: 'tree.challenge', tree, challenge: 'company-nonce', header }, header, {
      instanceRoot: root, versionRoot: root, controlSocket, environment: {}, executable: '', args: [],
      ready: async () => {}, proxyHeader: requestId => ({ ...header, requestId }),
    })).rejects.toThrow('Identity response does not match the challenge');
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
