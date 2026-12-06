import { expect, it } from 'vitest';
import { vendorDescendants } from '../../../src/host-platform.js';

const proxy = { pid: 10, parentPid: 5, processGroupId: 10, startedAtUnixMicros: 1000 };
const vendor = { pid: 11, parentPid: 10, processGroupId: 10, startedAtUnixMicros: 2000 };
const exitedVendorChild = { pid: 12, parentPid: 11, processGroupId: 10, startedAtUnixMicros: 3000 };

it('does not mistake a replacement Windows Job for the exited account probe tree', () => {
  const replacement = { ...proxy, startedAtUnixMicros: 4000 };
  const nextVendor = { pid: 14, parentPid: 10, processGroupId: 10, startedAtUnixMicros: 5000 };
  const processes = new Map([[replacement.pid, replacement], [nextVendor.pid, nextVendor]]);
  expect(vendorDescendants(processes, proxy, vendor, 'win32')).toEqual([]);
});

it('uses start times to distinguish children of old and reused vendor PIDs', () => {
  const replacement = { ...vendor, processGroupId: 1, startedAtUnixMicros: 5000 };
  const nextChild = { pid: 14, parentPid: 11, processGroupId: 1, startedAtUnixMicros: 6000 };
  const processes = new Map([replacement, exitedVendorChild, nextChild].map(entry => [entry.pid, entry]));
  expect(vendorDescendants(processes, proxy, vendor, 'win32')).toEqual([exitedVendorChild]);
});

it.each(['linux', 'darwin'] as const)('rejects descendants of a reused vendor process group on %s', platform => {
  const leader = { ...vendor, processGroupId: vendor.pid };
  const replacement = { ...leader, startedAtUnixMicros: 4000 };
  const child = { pid: 14, parentPid: leader.pid, processGroupId: leader.pid, startedAtUnixMicros: 5000 };
  const processes = new Map([[replacement.pid, replacement], [child.pid, child]]);
  expect(vendorDescendants(processes, proxy, leader, platform)).toEqual([]);
});
