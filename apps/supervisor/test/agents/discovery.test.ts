import { afterEach, expect, it, vi } from 'vitest';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { directoryIdentity, subscriptionDirectory } from '../../src/cold-start.js';
import * as accountProbe from '../../src/account-probe.js';
import * as driverDeclarationMod from '../../src/driver-declaration.js';
import * as probeProcess from '../../src/probe-process.js';
import { agentPaths, discoverAgents } from '../../src/agent-discovery.js';
import { startAgentInventory } from '../../src/agent-inventory.js';

afterEach(() => vi.restoreAllMocks());

it('keeps drive letters, quoted Path entries and the official Windows native payloads', () => {
  const { candidates, configDir } = agentPaths('codex', { platform: 'win32', home: 'C:\\Users\\Agent',
    env: { Path: 'relative; "D:\\CLI Tools" ;D:\\npm', LOCALAPPDATA: 'D:\\Local' }, arch: 'arm64' });
  expect([...candidates][0]).toBe('D:\\CLI Tools\\codex.exe');
  expect(candidates).toContain('D:\\npm\\node_modules\\@openai\\codex-win32-arm64\\vendor\\aarch64-pc-windows-msvc\\codex\\codex.exe');
  expect(candidates).toContain('D:\\Local\\Programs\\OpenAI\\Codex\\bin\\codex.exe');
  expect(configDir).toBe('C:\\Users\\Agent\\.codex');
});

it.each(['darwin', 'linux'] as const)('uses POSIX paths for %s', platform => {
  const { candidates, configDir } = agentPaths('codex', { platform, home: '/home/a',
    env: { PATH: 'relative: /custom/bin :/next', CODEX_HOME: '/custom/config' } });
  expect([...candidates][0]).toBe('/custom/bin/codex');
  expect(candidates).toContain('/home/a/.local/bin/codex');
  expect(candidates).toContain('/home/a/.npm-global/bin/codex');
  expect(candidates.has('/opt/homebrew/bin/codex')).toBe(platform === 'darwin');
  expect(candidates.has('/Applications/Codex.app/Contents/Resources/codex')).toBe(platform === 'darwin');
  expect(configDir).toBe('/custom/config');
});

it('retries an unsuccessful initial scan on the next list and logs its original cause', async () => {
  const error = Error('test discovery failure');
  const discover = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce([]);
  // With no log installed, a fault comes out as one allowlisted JSON line on stderr.
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const faults = () => stderr.mock.calls.flatMap(([chunk]) => { try { return [JSON.parse(String(chunk))]; } catch { return []; } });
  try {
    const inventory = startAgentInventory('', '', { deviceId: 'd', instanceId: 'i' }, new AbortController().signal, discover);
    await expect(inventory.list()).rejects.toBe(error);
    await expect(inventory.list()).resolves.toMatchObject({ agents: [] });
    expect(faults()).toEqual([expect.objectContaining({ segment: 'agent-inventory', category: 'vendor' })]);
  } finally { stderr.mockRestore(); }
});

it('retains the pinned agy directory, publishes subject and balance changes, and reports a lost pin', async () => {
  vi.spyOn(probeProcess, 'probeOutput').mockResolvedValue('1.5.22');
  vi.spyOn(driverDeclarationMod, 'driverDeclaration').mockResolvedValue({ actualDriverVersion: '1' } as never);
  const installedAccountStatus = vi.spyOn(accountProbe, 'installedAccountStatus');
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-i17-pin-'));
  const root = join(dir, 'instances', 'main');
  const execution = { deviceId: 'device', instanceId: 'main' };
  const bin = join(dir, 'bin'), original = join(dir, 'old-data');
  const signal = new AbortController().signal;
  const record = () => JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8'));
  try {
    for (const path of [root, bin, original, join(dir, 'apps/supervisor/config')]) mkdirSync(path, { recursive: true });
    copyFileSync(new URL('../../config/agent-profiles.json', import.meta.url), join(dir, 'apps/supervisor/config/agent-profiles.json'));
    for (const driver of ['claude', 'codex', 'agy']) {
      const file = join(bin, driver + (process.platform === 'win32' ? '.exe' : ''));
      writeFileSync(file, ''); chmodSync(file, 0o700);
    }
    const pin = subscriptionDirectory(root, execution, 'agy');
    mkdirSync(pin, { recursive: true });
    writeFileSync(join(pin, 'source.json'), JSON.stringify(await directoryIdentity(original)));
    writeFileSync(join(root, 'execution.json'), JSON.stringify({ accounts: { manual: { driverId: 'agy', configDir: original } } }));
    const discover = () => discoverAgents(root, dir, execution, signal, { platform: process.platform, home: dir, env: { PATH: bin } });
    installedAccountStatus.mockResolvedValue({ authenticated: true, subjectId: 'first', identitySource: 'one', ordinaryUsageAllowed: true });
    const inventory = startAgentInventory(root, dir, execution, signal, discover);
    const agy = (await inventory.list()).agents.find(a => a.registration.driverId === 'agy')!;
    expect(agy.configDir).toBe(original);
    const ref = agy.registration.configRef;
    installedAccountStatus.mockResolvedValue({ authenticated: true, subjectId: 'second', identitySource: 'two', ordinaryUsageAllowed: true });
    await inventory.rescan();
    expect(record().agentSubjects[ref].subjectId).toBe('second');
    installedAccountStatus.mockResolvedValue({ authenticated: true, subjectId: 'second', identitySource: 'two', ordinaryUsageAllowed: false });
    await inventory.rescan();
    expect(record().agentBalances[ref].ordinaryUsageAllowed).toBe(false);
    rmSync(original, { recursive: true });
    const missing = (await inventory.rescan()).agents.find(a => a.registration.driverId === 'agy')!;
    expect(missing).toMatchObject({ state: 'unavailable', version: '1.5.22', driverVersion: '1' });
    expect(record().accounts[missing.registration.configRef]).toBeUndefined();
    expect(record().accounts[ref].configDir).toBe(original);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
