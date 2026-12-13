import { expect, it, vi } from 'vitest';
import { macLaunchBytes } from '../../src/host-capacity.js';
import { reservationBlocker } from '../../src/host-pool.js';
import { CapacityWaiters } from '../../src/vendor-hosts.js';
import { usage } from './allocation-fixture.js';

const MiB = 1024 ** 2;
const pages = { free: 128 * 64, inactive: 1200 * 64, fileBacked: 1056 * 64, speculative: 32 * 64, pageSize: 16384 };
it('credits only discounted non-speculative cache under known pressure with control headroom', () => {
  const available = (pressure: number) => macLaunchBytes({ ...pages, pressure }, 17);
  expect(available(1)).toBe(832 * MiB);
  expect(available(2)).toBe(576 * MiB);
  expect(available(4)).toBe(0);
  expect(available(0)).toBe(17);
  expect(macLaunchBytes({ ...pages, pressure: 1, inactive: 0 }, 17)).toBe(64 * MiB);
  expect(macLaunchBytes({ ...pages, pressure: 1, fileBacked: pages.speculative }, 17)).toBe(64 * MiB);
  expect(macLaunchBytes({ ...pages, pressure: 1, speculative: pages.free + 1 }, 17)).toBe(17);
  expect(macLaunchBytes({ pressure: 1 }, 17)).toBe(17);
});

it('identifies the limiting resource, counts outstanding reservations once and keeps critical pressure closed', () => {
  const reading = { available: { bytes: 600 * MiB, fileDescriptors: 7 }, idleTree: usage(130 * MiB), openRound: usage(263 * MiB) };
  expect(reservationBlocker(reading, [], false)).toBeUndefined();
  expect(reservationBlocker(reading, [{ ...reading, state: 'reserved' }], false)).toEqual({
    resource: 'bytes', available: 600 * MiB, required: 393 * MiB, reserved: 393 * MiB,
  });
  expect(reservationBlocker(reading, [{ ...reading, state: 'openingRound' }], true)).toBeUndefined();
  expect(reservationBlocker({ ...reading, available: { bytes: 600 * MiB, fileDescriptors: 1 } }, [], false)?.resource).toBe('fileDescriptors');
  expect(reservationBlocker({ available: { bytes: 0 } }, [], false)?.resource).toBe('bytes');
});

it('backs off on saturation and wakes on release even if release raced the capacity check', async () => {
  vi.useFakeTimers();
  try {
    const q = new CapacityWaiters();
    const rev = q.version;
    const ready = vi.fn();
    const first = q.wait(rev, 0).then(ready);
    const later = q.wait(rev, 8).then(ready);
    await vi.advanceTimersByTimeAsync(100);
    expect(ready).toHaveBeenCalledTimes(1);
    q.changed();
    await Promise.all([first, later, q.wait(rev, 8).then(ready)]);
    expect(ready).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
    const next = q.wait(q.version, 8).then(ready);
    await vi.advanceTimersByTimeAsync(1000);
    await next;
    expect(ready).toHaveBeenCalledTimes(4);
  } finally { vi.useRealTimers(); }
});
