import { execFile, fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import { localIpcPath } from '@rawdesk/device-transport/local';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
import { testEnvironment } from '../../../../packages/system-integrations/test/test-environment.mjs';
import { allocateDevInstance, openDevInstance } from '../../src/dev-instance.js';
import { saveEntry, type InventoryEntry } from '../../src/inventory.js';
import { cachedProgram } from '../stage-3/slice-7/approval-programs.js';
import { checkout, installCleanupHook, instancePair, trackCleanup } from './instance-fixture.js';

const macTest = it.runIf(process.platform === 'darwin');

installCleanupHook(() => vi.unstubAllEnvs());
const pair = () => instancePair((k, v) => vi.stubEnv(k, v));

it('passes only the executing dev instance’s registered trees to the stop operation', async () => {
  const { dev, prod, prodAddress } = await pair();
  const tree = { treeId: 'worker', launchId: 'launch', treeGeneration: 1 };
  const entry: InventoryEntry = { tree, execution: dev.instance, controller: dev.instance,
    executableDigest: 'a'.repeat(64), bootId: 'boot', controlSocket: localIpcPath(join(dev.sockets, tree.launchId), 'control.sock') };
  const other = { ...entry, execution: prodAddress, controlSocket: localIpcPath(join(prod.instanceRoot, 'sockets', tree.launchId), 'control.sock') };
  await saveEntry(prod.instanceRoot, other, true);
  await saveEntry(dev.instanceRoot, entry, true);
  await saveEntry(dev.instanceRoot, { ...other, tree: { ...tree, launchId: 'foreign' } }, true);
  const stopped: InventoryEntry[] = [];
  const attach = (owned: InventoryEntry) => ({ execution: owned.execution, tree: owned.tree,
    async stopAndWait() { stopped.push(owned); } });
  await expect(dev.stopTrees(async () => attach(other))).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  await dev.stopTrees(async owned => attach(owned));
  expect(stopped).toEqual([entry]);
});

async function stopFixture() {
  const home = await mkdtemp(join(tmpdir(), 'development-stop-'));
  trackCleanup(home);
  const dev = openDevInstance(allocateDevInstance(home).instanceId, home);
  trackCleanup(dev.sockets);
  const candidate = join(dev.instanceRoot, 'versions', 'candidate');
  await mkdir(join(candidate, 'bin'), { recursive: true });
  await copyFile(cachedProgram(checkout, 'process-identity'), join(candidate, 'bin', 'process-identity'));
  await symlink(candidate, dev.current);
  // macOS sandbox tests can sample real processes but cannot query the boot sysctls.
  const bootId = 'd74bff14-c5fa-4563-b8f3-8ebfe9e2ad70';
  const boot = join(home, 'boot.cjs');
  await writeFile(boot, `
    const cp = require('node:child_process'), exec = cp.execFileSync;
    cp.execFileSync = (file, args, ...rest) => {
      if (file === '/usr/sbin/sysctl' && args?.length === 2 && args[0] === '-n') {
        if (args[1] === 'kern.bootsessionuuid') return '${bootId}';
        if (args[1] === 'kern.boottime') return '{ sec = 1700000000, usec = 0 }';
      }
      return exec(file, args, ...rest);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const execArgv = ['--require', boot];
  const entry = join(checkout, 'apps/supervisor/target/src/dev-instance.js');
  const env = testEnvironment({ HOME: home });
  const stop = () => promisify(execFile)(process.execPath, [...execArgv, entry, dev.instance.instanceId, 'stop'],
    { env, timeout: 25_000 });
  return { dev, home, candidate, bootId, execArgv, entry, env, stop };
}

macTest('waits for the selected guardian to exit before stop returns, even with an empty tree inventory', async () => {
  const { dev, home, candidate, execArgv, entry, env, stop } = await stopFixture();
  const fixture = join(home, 'delayed-guardian.mjs');
  await writeFile(fixture, `
    import { openDevInstance } from ${JSON.stringify(entry)};
    const dev = openDevInstance(${JSON.stringify(dev.instance.instanceId)}, ${JSON.stringify(home)});
    const server = await dev.serveStop(async () => {}, () => {
      void server.close().then(() => {
        process.send('draining');
      });
    });
    process.on('message', msg => { if (msg === 'release') process.exit(0); });
    process.send('ready');
  `);
  const guardian = fork(fixture, { cwd: candidate, detached: true, execArgv, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = once(guardian, 'close');
  try {
    const ready = await Promise.race([once(guardian, 'message'), closed.then(([code]) => {
      throw new Error('Guardian exited before serving stop: ' + code);
    })]);
    expect(ready[0]).toBe('ready');
    const before = await readProcessSnapshot(dev.current);
    const identity = before.get(guardian.pid!)!;
    expect(identity.processGroupId).toBe(guardian.pid);
    const peer = before.get(process.pid)!;
    const offline = once(guardian, 'message');
    async function checkStop() {
      await stop();
      const after = await readProcessSnapshot(dev.current);
      expect(after.has(identity.pid)).toBe(false);
      expect(after.get(peer.pid)).toMatchObject({ pid: peer.pid, processGroupId: peer.processGroupId,
        startedAtUnixMicros: peer.startedAtUnixMicros });
    }
    await Promise.all([checkStop(), offline.then(([state]) => {
      expect(state).toBe('draining');
      const concurrent = checkStop();
      guardian.send('release');
      return concurrent;
    })]);
  } finally { guardian.kill('SIGKILL'); await closed; }
});

macTest('stops successfully with reused inventory PIDs and preserves the unrelated processes', async () => {
  const { dev, bootId, stop } = await stopFixture();
  const children = [0, 1].map(() => spawn(process.execPath, ['-e', 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'], { detached: true, stdio: 'ignore' }));
  const closed = children.map(child => once(child, 'close'));
  try {
    const before = await readProcessSnapshot(dev.current);
    const proxy = before.get(children[0]!.pid!)!;
    const agent = before.get(children[1]!.pid!)!;
    expect(proxy.processGroupId).toBe(proxy.pid);
    expect(agent.processGroupId).toBe(agent.pid);
    const tree = { treeId: 'old', launchId: 'old', treeGeneration: 1 };
    const oldProxy = { ...proxy, startedAtUnixMicros: proxy.startedAtUnixMicros - 1 };
    await saveEntry(dev.instanceRoot, { tree, execution: dev.instance, controller: dev.instance, bootId,
      executableDigest: 'a'.repeat(64), controlSocket: join(dev.sockets, tree.launchId, 'control.sock'),
      proxy: oldProxy, agent: { ...agent, startedAtUnixMicros: agent.startedAtUnixMicros - 1 } }, true);
    const hosts = join(dev.instanceRoot, 'dev-driver-hosts');
    await mkdir(hosts);
    const file = join(hosts, oldProxy.pid + '-' + oldProxy.startedAtUnixMicros + '.json');
    const registration = JSON.stringify({ instance: dev.instance, bootId, host: oldProxy });
    await writeFile(file, registration);
    await stop();
    expect(await readdir(hosts)).toEqual([]);

    const marks = join(dev.instanceRoot, 'dev-service-processes');
    await mkdir(marks);
    // Even an exact live identity on a different boot must be discarded without waiting.
    const mark = [proxy.pid, proxy.processGroupId, proxy.startedAtUnixMicros].join('.');
    for (const service of ['supervisor', 'keyagent']) await writeFile(join(marks, service + '.' + mark), 'other-boot');
    await writeFile(file, registration);
    await writeFile(join(hosts, 'invalid.json'), JSON.stringify({ instance: dev.instance, bootId, host: { ...oldProxy, pid: 0 } }));
    await expect(stop()).rejects.toThrow(/INSTANCE_MISMATCH/);
    expect(await readdir(marks)).toEqual([]);
    expect(await readdir(hosts)).toEqual(['invalid.json']);
    const after = await readProcessSnapshot(dev.current);
    for (const child of [proxy, agent]) expect(after.get(child.pid)).toEqual(child);
  } finally {
    for (const child of children) child.kill('SIGKILL');
    await Promise.all(closed);
  }
});

it('finishes independent tree stops and returns each failed launch', async () => {
  const { dev } = await pair();
  for (const launchId of ['bad-a', 'bad-b', 'live']) {
    await saveEntry(dev.instanceRoot, { tree: { treeId: launchId, launchId, treeGeneration: 1 }, execution: dev.instance,
      controller: dev.instance, bootId: 'boot', executableDigest: 'a'.repeat(64),
      controlSocket: localIpcPath(join(dev.sockets, launchId), 'control.sock') }, true);
  }
  const finished: string[] = [];
  const stopping = dev.stopTrees(async entry => ({ execution: dev.instance, tree: entry.tree,
    async stopAndWait() {
      if (entry.tree.launchId !== 'live') throw new Error(entry.tree.launchId);
      finished.push(entry.tree.launchId);
    } }));
  await expect(stopping).rejects.toSatisfy((err: AggregateError) =>
    err instanceof AggregateError && err.errors.map(e => e.message).sort().join(',') === 'bad-a,bad-b');
  expect(finished).toEqual(['live']);
});
