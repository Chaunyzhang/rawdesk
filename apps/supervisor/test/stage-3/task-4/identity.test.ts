import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { TreeChallenge, TreeIdentityReport } from '@rawdesk/contracts/tree';
import { localIpcPath, localSocket, managedIoEndpoint, siblingEndpoint } from '@rawdesk/device-transport/local';
import type { BuildTarget } from '@rawdesk/contracts/update';
import { nativeStoreError, windowsStoreProgram } from '@rawdesk/artifact-store/delivery';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { exchangeFile } from '@rawdesk/process-platform/files';
import { parseLinuxListeningPorts } from '@rawdesk/process-platform/ports';
import { components, selectVersion, serviceLauncherValue } from '../../../src/runtime/native-install.js';
import { selectedDirectory } from '../../../src/runtime/launcher.js';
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
  const bridge = prefix + 'launch!control.sock';
  expect(localSocket(directory + '\\launch\\control.sock', 'win32')).toBe(bridge);
  expect(localSocket(bridge, 'win32')).toBe(bridge);
  expect(siblingEndpoint(bridge, 'register.sock', 'win32')).toBe(prefix + 'launch!register.sock');
  expect(managedIoEndpoint(bridge, 'abc', 'win32')).toBe(prefix + 'abc.io');
});

it('publishes the real version through an instance alias and refuses a linked version leaf', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-version-'));
  const instanceRoot = join(root, 'alias');
  const target = { platform: process.platform, arch: process.arch } as BuildTarget;
  const version = join('versions', 'release-' + 'a'.repeat(64));
  try {
    await mkdir(join(root, 'instance', version), { recursive: true });
    if (process.platform === 'win32') {
      const bin = join(root, 'instance', version, 'bin');
      await mkdir(bin);
      await copyFile(nativeProgram(), join(bin, 'rawdesk-tree-proxy.exe'));
    }
    await symlink(join(root, 'instance'), instanceRoot, 'junction');
    await selectVersion({ target, instanceRoot, versionDirectory: join(instanceRoot, version) });
    expect(await selectedDirectory(instanceRoot)).toBe(version);
    const leaf = join(instanceRoot, 'versions', 'other-' + 'b'.repeat(64));
    await symlink(join(instanceRoot, version), leaf, 'junction');
    await expect(selectVersion({ target, instanceRoot, versionDirectory: leaf + sep })).rejects.toThrow();
    expect(await selectedDirectory(instanceRoot)).toBe(version);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('locates the native packaging inputs from a foreign working directory', async () => {
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(tmpdir());
  try {
    const repository = resolve(import.meta.dirname, '../../../../..');
    for (const platform of ['win32', 'linux'] as const) {
      const { launcherPath, serviceTemplatePath } = await components({ platform, arch: 'x64' });
      const windows = platform === 'win32';
      expect(serviceTemplatePath).toBe(join(repository, 'apps/supervisor/resources',
        windows ? 'windows/logon-task.xml' : 'linux/rawdesk.service'));
      await access(serviceTemplatePath);
      if (windows) {
        const rendered = (await readFile(serviceTemplatePath, 'utf8')).replace('@LAUNCHER@',
          serviceLauncherValue('张 Ye & <demo> "test"', true));
        expect(rendered).toContain('<Command>&quot;张 Ye &amp; &lt;demo&gt; &quot;test&quot;&quot;</Command>');
      }
      expect(launcherPath).toBe(resolve(repository, process.env.CARGO_TARGET_DIR ?? 'apps/tree-proxy/target',
        windows ? 'x86_64-pc-windows-msvc' : 'x86_64-unknown-linux-gnu', 'release', windows ? 'rawdesk-launcher.exe' : 'rawdesk-launcher'));
    }
  } finally { cwd.mockRestore(); }
});

it('parses scoped IPv4 and bracketed IPv6 listeners including multiple owners', () => {
  expect(parseLinuxListeningPorts([
    'LISTEN 0 10 127.0.0.53%lo:53 0.0.0.0:*',
    'LISTEN 0 10 [::1]%lo:631 [::]:* users:(("a",pid=11,fd=3),("b",pid=12,fd=7))',
    'LISTEN 0 10 [fe80::1%eth0]:80 [::]:*',
  ].join('\n'))).toEqual([
    { address: '127.0.0.53', port: 53, pid: null }, { address: '::1', port: 631, pid: 11 },
    { address: '::1', port: 631, pid: 12 }, { address: 'fe80::1', port: 80, pid: null },
  ]);
});

it('retains both file contents when the old identity cannot authorize exchange', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-exchange-'));
  const old = join(root, 'published'), staged = join(root, 'staged');
  try {
    await Promise.all([writeFile(old, 'old'), writeFile(staged, 'new')]);
    expect(await exchangeFile(staged, old, { device: -1n, inode: -1n })).toEqual({ state: 'separate', copy: staged });
    expect(await readFile(old, 'utf8')).toBe('old');
    expect(await readFile(staged, 'utf8')).toBe('new');
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('locates the delivery helper in a checkout and a bundle and reports contract errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-delivery-'));
  try {
    const node = join(root, 'runtime', 'node.exe');
    const release = join(root, 'apps/tree-proxy/target/release/rawdesk-tree-proxy.exe');
    const module = pathToFileURL(join(root, 'packages/artifact-store/target/src/delivery.js')).href;
    expect(windowsStoreProgram(node, module)).toBe(release);
    await mkdir(join(root, 'bin'));
    const bundled = join(root, 'bin/rawdesk-tree-proxy.exe');
    await writeFile(bundled, '');
    expect(windowsStoreProgram(node, module)).toBe(bundled);
    for (const [status, code, location] of [
      [2, 'INVALID_ARGUMENT', 'params.file'], [3, 'WRITE_CONFLICT', 'params.file'], [1, 'EFFECT_UNKNOWN', 'artifact.store'],
      ['ENOENT', 'EXTERNAL_UNAVAILABLE', 'artifact.store'],
    ] as const) {
      expect(() => nativeStoreError(Object.assign(new Error('store'), { code: status })))
        .toThrow(expect.objectContaining({ code, location }));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});
