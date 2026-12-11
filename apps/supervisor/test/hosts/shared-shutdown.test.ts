import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import * as hostPlatform from '../../src/host-platform.js';
import * as probeProcess from '../../src/probe-process.js';
import { vendorHosts } from '../../src/vendor-hosts.js';

const carrier = Object.assign(new EventEmitter(), {
  connected: true,
  unref: vi.fn(),
  send: vi.fn(),
  disconnect() { this.connected = false; carrier.emit('disconnect'); },
});

beforeEach(() => {
  carrier.connected = true;
  carrier.removeAllListeners();
  carrier.unref.mockReset();
  carrier.send.mockReset();
  vi.spyOn(hostPlatform, 'forkDriverHost').mockImplementation(() => carrier as never);
  vi.spyOn(probeProcess, 'runExecFile').mockImplementation((async (program: string, argsOrOpts: readonly string[] | object = []) => {
    const args = Array.isArray(argsOrOpts) ? argsOrOpts : [];
    if (program === '/usr/sbin/sysctl') return { stdout: args.includes('-n') ? '1024 4096 100' : 'boot', stderr: '' };
    if (program.endsWith('/bin/process-identity')) {
      return { stdout: args.includes('--count') ? '10' : JSON.stringify([{
        pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1, rssBytes: 1024,
      }]), stderr: '' };
    }
    return { stdout: JSON.stringify({ sharedSessionRecovery: true, sharedHost: true }), stderr: '' };
  }) as never);
  vi.spyOn(processIdentity, 'bootId').mockResolvedValue('boot');
  vi.spyOn(processIdentity, 'readProcessSnapshot').mockResolvedValue(new Map([[process.pid, {
    pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1,
  }]]));
});

afterEach(() => { vi.restoreAllMocks(); });

// Stage-2 shipped on macOS. The fixture stubs the Darwin kernel probes and fork-based host carrier.
it.runIf(process.platform === 'darwin')('guardian shutdown disconnects the carrier without releasing either bound session', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ov1-shutdown-')));
  try {
    const versionRoot = join(root, 'version'), instanceRoot = join(root, 'instances', 'prod');
    const executable = join(root, 'vendor');
    await mkdir(instanceRoot, { recursive: true });
    await writeFile(executable, '');
    const lockHelper = nativeProgram(versionRoot);
    await mkdir(dirname(lockHelper), { recursive: true });
    const builtHelper = nativeProgram();
    await symlink(builtHelper, lockHelper);

    const local = { deviceId: 'device', instanceId: 'prod' };
    const allocate = vendorHosts(instanceRoot, local);
    const config = {
      driverVersion: '1',
      executable,
      configDir: join(root, 'config'),
      sharedRoot: join(root, 'shared'),
      account: { registration: { driverId: 'codex', execution: local, authMode: 'apiKey', configRef: 'cfg' }, version: 1, accountRef: 'acc' },
    };
    const bind = (id: string) => allocate(
      config as never,
      versionRoot,
      { tree: { launchId: id }, permit: { binding: { round: {} } } } as never,
      { header: {} } as never,
      () => false,
    );
    const one = await bind('one'), two = await bind('two');
    expect(one?.hostLaunchId).toBe(two?.hostLaunchId);
    allocate.detach();
    expect(carrier.connected).toBe(false);
    for (const { peer } of [one!, two!]) {
      if (peer.connected) peer.disconnect();
      peer.unref?.();
    }
    expect(carrier.send).not.toHaveBeenCalled();
    const { pool } = await allocate.capacityFor(versionRoot);
    const entries = await pool.inventory();
    expect(entries).toHaveLength(2);
    expect(entries.map(entry => ({ launchId: entry.tree.launchId, state: entry.state, hostLaunchId: entry.hostLaunchId })))
      .toEqual(expect.arrayContaining([
        { launchId: 'one', state: 'reserved', hostLaunchId: one!.hostLaunchId },
        { launchId: 'two', state: 'reserved', hostLaunchId: two!.hostLaunchId },
      ]));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
