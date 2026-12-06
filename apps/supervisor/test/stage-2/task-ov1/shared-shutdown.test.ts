import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { vendorHosts } from '../../../src/vendor-hosts.js';

const carrier = Object.assign(new EventEmitter(), { connected: true, unref: vi.fn(), send: vi.fn(),
  disconnect() { this.connected = false; carrier.emit('disconnect'); } });
vi.mock('node:child_process', async original => {
  const { promisify } = await import('node:util');
  return { ...await original<typeof import('node:child_process')>(), fork: () => carrier,
    execFile: Object.assign(vi.fn(), { [promisify.custom]: async (program: string) => ({
      stdout: program === '/usr/sbin/sysctl' ? 'boot' : JSON.stringify({ sharedSessionRecovery: true, sharedHost: true }),
    }) }) };
});
vi.mock('../../../src/host-pool.js', () => ({ HostPool: class {
  async reserve() { return { state: 'reserved', hostLaunchId: 'shared' }; }
} }));

// Stage-2 shipped on macOS. The fixture stubs the Darwin boot query and fork-based host carrier.
it.runIf(process.platform === 'darwin')('guardian shutdown disconnects the carrier without releasing either bound session', async () => {
  const local = { deviceId: 'device', instanceId: 'prod' };
  const allocate = vendorHosts('/fixture/instances/prod', local);
  const config = { account: { registration: { driverId: 'codex', execution: local } } };
  const bind = (id: string) => allocate(config as never, '/fixture', { tree: { launchId: id },
    permit: { binding: { round: {} } } } as never, { header: {} } as never, () => false);
  const one = await bind('one'), two = await bind('two');
  expect(one?.hostLaunchId).toBe(two?.hostLaunchId);
  allocate.detach();
  expect(carrier.connected).toBe(false);
  expect(carrier.unref).toHaveBeenCalledOnce();
  for (const { peer } of [one!, two!]) {
    if (peer.connected) peer.disconnect();
    peer.unref?.();
  }
  expect(carrier.send).not.toHaveBeenCalled();
  expect(carrier.connected).toBe(false);
  expect(carrier.unref).toHaveBeenCalled();
});
