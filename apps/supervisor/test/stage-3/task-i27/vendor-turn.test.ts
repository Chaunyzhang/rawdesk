import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'node:net';
import type { HostSession, VendorRoundRef } from '@rawdesk/contracts/driver';
import { expect, it, vi } from 'vitest';
import { dispatchControls } from '../../../src/host-dispatch.js';
import type { Host } from '../../../src/host-session.js';
import { publishRecord, saveEntry } from '../../../src/inventory.js';
import { wakeHost } from '../../../src/wake-host.js';
import { originalRound } from '../task-17/fixture.js';

const { challengeTree, readProcessSnapshot } = vi.hoisted(() => ({ challengeTree: vi.fn(), readProcessSnapshot: vi.fn() }));
vi.mock('../../../src/control.js', async importOriginal => ({ ...await importOriginal<typeof import('../../../src/control.js')>(), challengeTree }));
vi.mock('@rawdesk/process-platform/process-identity', async importOriginal => ({
  ...await importOriginal<typeof import('@rawdesk/process-platform/process-identity')>(), readProcessSnapshot }));

// The parent round waits at its boundary. Its last subagent ended, and the CLI started a turn the engine has not decided on.
async function releaseWait(vendorTurn?: object) {
  const root = await mkdtemp(join(tmpdir(), 'rd-i27-wake-'));
  try {
    const { frame: { launch } } = originalRound();
    const { tree, permit, header } = launch;
    const { round, execution } = permit.binding;
    const proxy = { pid: 100, parentPid: 1, processGroupId: 100, startedAtUnixMicros: 1000 };
    const agent = { pid: 101, parentPid: 100, processGroupId: 101, startedAtUnixMicros: 2000 };
    await saveEntry(root, { tree, execution, controller: execution, proxy, agent,
      bootId: 'boot', executableDigest: 'a'.repeat(64), controlSocket: join(root, 'control.sock') }, true);
    await publishRecord(join(root, 'trees', tree.launchId, 'driver.json'), { tree, vendorSessionId: 'native-session',
      vendorConnectionGeneration: 1, resumableSession: 'native-session', host: { driverLaunchId: 'driver-1' }, contiguousThrough: 0,
      partialLine: '', admission: { permit }, reports: [], extraReports: [], children: { 'task-1': { ended: true } },
      ...(vendorTurn && { vendorTurn }) });
    readProcessSnapshot.mockResolvedValue(new Map([[proxy.pid, proxy], [agent.pid, agent]]));
    challengeTree.mockResolvedValue({ activeRound: round, proxy, agent,
      positions: [{ stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: 0 }] });
    const release = vi.fn(async () => {});
    const hosts = new Map<string, Host>([[tree.launchId, { verified: true, open: launch, header } as unknown as Host]]);
    const target: VendorRoundRef = { round, vendorSessionId: 'native-session', vendorConnectionGeneration: 1 };
    const session: HostSession = { tree, driverLaunchId: 'driver-1', vendorInstanceId: 'vendor-1' };
    return { result: await wakeHost(root, execution, root, hosts, release).releaseWait(target, session, root), release };
  } finally { await rm(root, { recursive: true, force: true }); }
}

it('keeps a waiting tree whose CLI runs a turn the engine has not decided on (review #3.3)', async () => {
  const held = await releaseWait({ vendorTurnId: 'vendor/turn-1', lines: [], calls: [] });
  expect(held.result).toEqual({ disposition: 'blocked' });
  expect(held.release).not.toHaveBeenCalled();
  const idle = await releaseWait();
  expect(idle.result).toMatchObject({ disposition: 'released' });
  expect(idle.release).toHaveBeenCalledTimes(1);
});

function control(connected: boolean) {
  const child = Object.assign(new EventEmitter(), { connected, send: vi.fn() });
  const hosts = new Map([['launch', { child } as unknown as Host]]);
  const handler = dispatchControls({ hosts, writers: new Map(), transfers: new Map(), writerCall: vi.fn() as never }).control;
  let written = '';
  const socket = Object.assign(new EventEmitter(), { end: vi.fn((data: string) => { written = data; }), destroy: vi.fn() }) as unknown as Socket;
  const frame = { kind: 'driver.declineVendorTurn', header: { requestId: 'decline-1' } };
  void handler({ launchId: 'launch', message: { method: 'declineVendorTurn', frame } }, socket);
  return { child, written: () => written };
}

it('answers a decline for a host that is gone as not sent, and passes it to a connected host (review #5.3)', () => {
  const gone = control(false);
  expect(JSON.parse(gone.written())).toEqual({ value: { notSent: true } });
  const live = control(true);
  expect(live.child.send).toHaveBeenCalledWith(expect.objectContaining({ method: 'declineVendorTurn', frame: expect.objectContaining({ kind: 'driver.declineVendorTurn' }) }),
    expect.any(Function));
  const { id } = live.child.send.mock.calls[0]![0] as { id: string };
  live.child.emit('message', { method: 'controlled', id, result: { declined: true, interrupted: false } });
  expect(JSON.parse(live.written())).toEqual({ value: { declined: true, interrupted: false } });
});
