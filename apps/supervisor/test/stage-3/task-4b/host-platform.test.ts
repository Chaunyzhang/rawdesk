import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ProcessIdentity } from '@rawdesk/contracts/tree';
import { holderCapacity } from '../../../src/host-capacity.js';
import { directVendorProcess, hostSystemEnvironment, vendorDescendants, windowsVendorJobMembers } from '../../../src/host-platform.js';
import { fitsHostReservation } from '../../../src/host-pool.js';
import { isManagedToolCwd } from '../../../src/host-tools.js';

function snapshot(...identities: ProcessIdentity[]) {
  return new Map(identities.map(p => [p.pid, p]));
}

const proxy = { pid: 10, parentPid: 5, processGroupId: 10, startedAtUnixMicros: 1000 };
const vendor = { pid: 11, parentPid: 10, processGroupId: 10, startedAtUnixMicros: 2000 };
const helper = { pid: 12, parentPid: 11, processGroupId: 10, startedAtUnixMicros: 3000 };
const unrelated = { pid: 13, parentPid: 5, processGroupId: 1, startedAtUnixMicros: 1000 };

it('identifies the Windows CLI before inventory publication and excludes the proxy from vendor descendants', () => {
  const processes = snapshot(proxy, vendor, helper, unrelated);
  expect(directVendorProcess(processes, proxy, 'win32')).toEqual(vendor);
  expect(vendorDescendants(snapshot(proxy, vendor, unrelated), proxy, vendor, 'win32')).toEqual([]);
  expect(vendorDescendants(processes, proxy, vendor, 'win32')).toEqual([helper]);
  expect(windowsVendorJobMembers(snapshot(vendor, helper, unrelated), proxy, vendor)).toEqual([vendor, helper]);
});

it('does not treat Windows group 1 or a reused Job leader PID as tree ownership', () => {
  const ungrouped = { ...vendor, processGroupId: 1 };
  expect(vendorDescendants(snapshot(proxy, ungrouped, unrelated), proxy, ungrouped, 'win32')).toEqual([]);
  const replaced = { ...proxy, startedAtUnixMicros: 4000 };
  expect(directVendorProcess(snapshot(replaced, vendor), proxy, 'win32')).toBeUndefined();
  expect(windowsVendorJobMembers(snapshot(replaced, vendor, helper), proxy, vendor)).toEqual([]);
});

it('retains the Linux rule for distinct vendor groups', () => {
  const leader = { ...vendor, processGroupId: vendor.pid };
  const child = { ...helper, processGroupId: leader.pid };
  const processes = snapshot(proxy, leader, child, unrelated);
  expect(directVendorProcess(processes, proxy, 'linux')).toEqual(leader);
  expect(vendorDescendants(processes, proxy, leader, 'linux')).toEqual([child]);
});

it('passes only the selected platform system paths and accepts their absolute working directories', () => {
  const env = { SystemRoot: 'C:\\Windows', TEMP: 'C:\\张 Ye\\Temp', XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus', RAWDESK_INSTANCE_ID: 'fixture', GIT_EDITOR: 'fixture' };
  expect(hostSystemEnvironment('win32', env)).toEqual({ SystemRoot: env.SystemRoot, TEMP: env.TEMP });
  expect(hostSystemEnvironment('linux', env)).toEqual({
    XDG_RUNTIME_DIR: env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS: env.DBUS_SESSION_BUS_ADDRESS,
  });
  expect(hostSystemEnvironment('darwin', env)).toEqual({});
  expect(isManagedToolCwd('C:\\张 Ye\\repo', 'win32')).toBe(true);
  expect(isManagedToolCwd('C:repo', 'win32')).toBe(false);
  expect(isManagedToolCwd('/srv/repo', 'linux')).toBe(true);
  expect(isManagedToolCwd('some/repo', 'linux')).toBe(false);
});

it.each(['win32', 'linux'] as const)('applies the reservation calculation with unknown kernel limits on %s', async platform => {
  const root = await mkdtemp(join(tmpdir(), 'rd4b-'));
  try {
    const execution = { deviceId: 'test-device', instanceId: 'test-instance' };
    const instanceRoot = join(root, 'instances', execution.instanceId);
    const capacity = holderCapacity(instanceRoot, root, { platform, availableBytes: () => 1000 });
    const request = {
      tree: { launchId: 'test-launch', treeId: 'test-tree', treeGeneration: 1 },
      account: { version: 1, accountRef: 'account', registration: { execution, driverId: 'claude', configRef: 'test', authMode: 'subscription' } },
      compatibilityVersion: '1', executable: process.execPath,
    } as const;
    const reading = await capacity.measure(request);
    expect(reading).toEqual({ available: { bytes: 1000 } });
    const idleTree = { bytes: 700, threads: 6, processes: 2, fileDescriptors: 30 };
    expect(fitsHostReservation({ ...reading, idleTree }, [], false)).toBe(true);
    expect(fitsHostReservation({ ...reading, idleTree }, [{ state: 'reserved', idleTree }], false)).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
