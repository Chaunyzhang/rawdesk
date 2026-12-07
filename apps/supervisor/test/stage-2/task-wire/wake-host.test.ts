import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { HostSession, VendorRoundRef } from '@rawdesk/contracts/driver';
import { expect, it, vi } from 'vitest';
import type { Host } from '../../../src/host-session.js';
import { publishRecord, saveEntry } from '../../../src/inventory.js';
import { wakeHost } from '../../../src/wake-host.js';
import { originalRound } from '../../stage-3/task-17/fixture.js';

const { challengeTree, readProcessSnapshot } = vi.hoisted(() => ({
  challengeTree: vi.fn(),
  readProcessSnapshot: vi.fn(),
}));

vi.mock('../../../src/control.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../../src/control.js')>(),
  challengeTree,
}));

vi.mock('@rawdesk/process-platform/process-identity', async importOriginal => ({
  ...await importOriginal<typeof import('@rawdesk/process-platform/process-identity')>(),
  readProcessSnapshot,
}));

async function setupWait(extraReports: unknown[]) {
  const root = await mkdtemp(join(tmpdir(), 'rd-wake-host-'));
  const { frame: { launch } } = originalRound();
  const { tree, permit, header } = launch;
  const { round, execution } = permit.binding;
  const proxy = { pid: 100, parentPid: 1, processGroupId: 100, startedAtUnixMicros: 1000 };
  const agent = { pid: 101, parentPid: 100, processGroupId: 101, startedAtUnixMicros: 2000 };
  await saveEntry(root, {
    tree, execution, controller: execution, proxy, agent,
    bootId: 'boot', executableDigest: 'a'.repeat(64), controlSocket: join(root, 'control.sock'),
  }, true);
  await publishRecord(join(root, 'trees', tree.launchId, 'driver.json'), {
    tree, vendorSessionId: 'native-session', vendorConnectionGeneration: 1, resumableSession: 'native-session',
    host: { driverLaunchId: 'driver-1' }, contiguousThrough: 0, partialLine: '',
    admission: { permit }, reports: [], extraReports,
  });
  readProcessSnapshot.mockResolvedValue(new Map([[proxy.pid, proxy], [agent.pid, agent]]));
  challengeTree.mockResolvedValue({
    activeRound: round, proxy, agent,
    positions: [{ stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: 0 }],
  });
  const release = vi.fn(async () => {});
  const hosts = new Map<string, Host>([[
    tree.launchId, { verified: true, open: launch, header } as unknown as Host,
  ]]);
  const target: VendorRoundRef = { round, vendorSessionId: 'native-session', vendorConnectionGeneration: 1 };
  const session: HostSession = { tree, driverLaunchId: 'driver-1', vendorInstanceId: 'vendor-1' };
  const result = await wakeHost(root, execution, root, hosts, release).releaseWait(target, session, root);
  return { root, tree, target, result, release };
}

it('blocks releaseWait when checkpoint.extraReports is non-empty', async () => {
  const { root, result, release } = await setupWait([
    { id: '1', order: 1, report: { kind: 'driver.meterReading' } },
  ]);
  try {
    expect(result).toEqual({ disposition: 'blocked' });
    expect(release).not.toHaveBeenCalled();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('releases wait when checkpoint has no pending reports or extraReports', async () => {
  const { root, tree, target, result, release } = await setupWait([]);
  try {
    expect(release).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      disposition: 'released',
      sourceRef: JSON.stringify([tree.launchId, 'wait-release', target.round.attemptId]),
      resume: { sourceTree: tree, vendorSessionId: 'native-session', generation: 2 },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
