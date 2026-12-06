import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { VendorRoundRef } from '@rawdesk/contracts/driver';
import type { RegisteredAccount } from '@rawdesk/contracts/harness';
import { expect, it, vi } from 'vitest';
import { probeHostAccount } from '../../../src/account-probe.js';
import { publishRecord, saveEntry } from '../../../src/inventory.js';

const { execute, snapshot } = vi.hoisted(() => ({ execute: vi.fn(), snapshot: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(),
  execFile: Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: execute }),
}));
vi.mock('../../../src/probe-process.js', () => ({
  probeOutput: async (...args: unknown[]) => (await execute(...args)).stdout,
}));
vi.mock('@rawdesk/process-platform/process-identity', async importOriginal => ({
  ...await importOriginal<typeof import('@rawdesk/process-platform/process-identity')>(), readProcessSnapshot: snapshot,
}));

it('probes a recovered account after group reuse and retains a tree with a surviving descendant', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-2t-probe-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  try {
    const execution = { deviceId: 'fixture-device', instanceId: 'fixture-instance' };
    const tree = { launchId: '45d1a5c1-52d8-4724-9781-a002e14d802f', treeId: 'fixture-tree', treeGeneration: 1 };
    const account: RegisteredAccount = { accountRef: 'fixture-account', version: 2,
      registration: { execution, authMode: 'subscription', driverId: 'codex', configRef: 'fixture-account-config' } };
    const session: VendorRoundRef = { vendorSessionId: 'fixture-vendor-session', vendorConnectionGeneration: 3,
      round: { role: { ...execution, companyId: 'fixture-company', roleId: 'fixture-role' },
        attemptId: 'fixture-attempt', occupancyGeneration: 1, roundId: 'fixture-round', sessionId: 'fixture-session' } };
    const proxy = { pid: 10, parentPid: 5, processGroupId: 10, startedAtUnixMicros: 1000 };
    const agent = { pid: 11, parentPid: 10, processGroupId: 11, startedAtUnixMicros: 2000 };
    const nextLeader = { ...agent, startedAtUnixMicros: 5000 };
    const nextChild = { pid: 13, parentPid: 11, processGroupId: 11, startedAtUnixMicros: 6000 };
    const survivingChild = { pid: 12, parentPid: 1, processGroupId: 11, startedAtUnixMicros: 3000 };
    const config = { executable: join(root, 'fixture-vendor'), configDir: join(root, 'fixture-config'), driverId: 'codex' };
    await saveEntry(root, { tree, execution, controller: execution, proxy, agent, bootId: 'fixture-boot',
      executableDigest: 'a'.repeat(64), controlSocket: join(root, 'proxy.sock') }, true);
    await publishRecord(join(root, 'execution.json'), { accounts: { [account.registration.configRef]: config } });
    await publishRecord(join(root, 'trees', tree.launchId, 'driver.json'), {
      tree, vendorSessionId: session.vendorSessionId, vendorConnectionGeneration: session.vendorConnectionGeneration,
      resumableSession: session.vendorSessionId, admission: { permit: { binding: { round: session.round, execution,
        accountRef: account.accountRef, accountConfigVersion: String(account.version) } } },
    });

    const state = { accountRef: account.accountRef, state: 'available', sourceRef: 'fixture-usage', observedAtMs: 123, windows: [] };
    const signal = new AbortController().signal;
    execute.mockImplementation(async (node, [file, command, args], options) => {
      expect(node).toBe(process.execPath);
      expect(file).toBe(join(root, 'bin/driver-host.js'));
      if (command === '--session-version') {
        expect(args).toBe('codex');
        return { stdout: JSON.stringify({ sharedHost: true }) };
      }
      expect(command).toBe('--account-status');
      expect(JSON.parse(args)).toEqual({ ...config, accountRef: account.accountRef });
      expect(options).toMatchObject({ cwd: root, timeout: 7500, signal });
      return { stdout: JSON.stringify({ state, authenticated: true, ordinaryUsageAllowed: true }) };
    });
    Object.defineProperty(process, 'platform', { value: 'linux' });
    snapshot.mockResolvedValueOnce(new Map([[nextLeader.pid, nextLeader], [nextChild.pid, nextChild]]))
      .mockResolvedValueOnce(new Map([[survivingChild.pid, survivingChild]]));
    const recover = () => probeHostAccount(root, root, new Map(), { account, tree, session, recovery: true }, signal);
    await expect(recover()).resolves.toMatchObject({ treeExited: true, resumable: true, authenticated: true, state });
    await expect(recover()).resolves.toBeUndefined();
    expect(execute.mock.calls.map(([, argv]) => argv[1])).toEqual(['--session-version', '--account-status']);
  } finally {
    Object.defineProperty(process, 'platform', platform);
    await rm(root, { recursive: true, force: true });
  }
});
