import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { probeHostAccount } from '../../../src/account-probe.js';
import { publishRecord, saveEntry } from '../../../src/inventory.js';

vi.mock('../../../src/driver-declaration.js', () => ({ driverDeclaration: async () => ({ legacyConfig: true }) }));
vi.mock('@rawdesk/process-platform/process-identity', async original => ({
  ...await original<object>(), readProcessSnapshot: async () => new Map(),
}));
vi.mock('../../../src/probe-process.js', () => ({
  probeOutput: async () => JSON.stringify({ state: { accountRef: 'original', state: 'unknown' }, authenticated: true }),
}));

it('checks the frozen revision of a root handwritten profile and the registration version of a named profile', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-f04-probe-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const configDir = join(root, 'profile'), execution = { instanceId: 'engine', deviceId: 'dev' };
  const account = { accountRef: 'original', version: 1,
    registration: { driverId: 'claude', authMode: 'subscription' as const, execution, configRef: configDir } };
  const tree = { launchId: '45d1a5c1-52d8-4724-9781-a002e14d802f', treeId: 'tree', treeGeneration: 1 };
  const round = { role: { ...execution, worldId: 'world', roleId: 'role' }, attemptId: 'attempt', roundId: 'round',
    sessionId: 'session', occupancyGeneration: 1 };
  const session = { round, vendorSessionId: 'original-session', vendorConnectionGeneration: 1 };
  const proxy = { pid: 10, parentPid: 5, processGroupId: 10, startedAtUnixMicros: 1000 };
  await saveEntry(root, { tree, execution, controller: execution, proxy, agent: { ...proxy, pid: 11, parentPid: 10 },
    bootId: 'boot', executableDigest: 'a'.repeat(64), controlSocket: join(root, 'proxy.sock') }, true);
  const profile = { executable: 'fixture', configDir, accountRef: 'original', accountConfigVersion: 'rev-A', driverId: 'claude' };
  const config = join(root, 'execution.json');
  const check = async (accountConfigVersion: string) => {
    await publishRecord(join(root, 'trees', tree.launchId, 'driver.json'), { tree, ...session,
      admission: { permit: { binding: { round, execution, accountRef: account.accountRef, accountConfigVersion } } } });
    return probeHostAccount(root, root, new Map(), { account, tree, session, recovery: true }, new AbortController().signal);
  };
  await publishRecord(config, profile);
  expect(await check('rev-A')).toMatchObject({ treeExited: true, authenticated: true });
  expect(await check('rev-B')).toBeUndefined();
  await publishRecord(config, { ...profile, accounts: { [configDir]: profile } });
  expect(await check('rev-A')).toBeUndefined();
  expect(await check('1')).toMatchObject({ treeExited: true, authenticated: true });
});
