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
import { resetDiagnosticsForTest } from '@rawdesk/diagnostics/log';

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

it('logs a failed start once and waits for the scheduled retry despite repeated reads', async () => {
  vi.useFakeTimers();
  const stop = new AbortController();
  const error = Error('test discovery failure');
  const discover = vi.fn().mockRejectedValueOnce(error).mockResolvedValueOnce([]);
  // With no log installed, a fault comes out as one allowlisted JSON line on stderr.
  // A supervisor started by another file in the same worker may have installed its log; this test reads stderr.
  resetDiagnosticsForTest();
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const faults = () => stderr.mock.calls.flatMap(([chunk]) => { try { return [JSON.parse(String(chunk))]; } catch { return []; } });
  try {
    const inventory = startAgentInventory('', '', { deviceId: 'd', instanceId: 'i' }, stop.signal, discover);
    await expect(inventory.list()).rejects.toBe(error);
    await expect(inventory.list()).rejects.toBe(error);
    const end = vi.fn();
    for (const request of ['status', 'list', 'status']) await inventory.dispatch(request, { end } as never, 'engine');
    expect(end).toHaveBeenCalledTimes(3);
    expect(discover).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    await expect(inventory.list()).resolves.toMatchObject({ agents: [] });
    expect(discover).toHaveBeenCalledTimes(2);
    expect(faults()).toEqual([expect.objectContaining({ segment: 'agent-inventory', category: 'vendor' })]);
  } finally { stop.abort(); vi.useRealTimers(); stderr.mockRestore(); }
});

it('discovers host directories independently of old agy registrations and refreshes extra subscription directories and balances separately', async () => {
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
    const discover = () => discoverAgents(root, dir, execution, signal, { platform: process.platform, home: dir,
      env: { PATH: bin, CODEX_HOME: join(dir, 'other-codex'), CLAUDE_CONFIG_DIR: join(dir, 'other-claude') } });
    installedAccountStatus.mockResolvedValue({ authenticated: true, subjectId: 'first', identitySource: 'one', ordinaryUsageAllowed: true });
    const inventory = startAgentInventory(root, dir, execution, signal, discover);
    const { agents } = await inventory.list();
    expect(agents.map(agent => agent.configDir)).toEqual([
      join(dir, '.claude'), join(dir, 'other-codex'), join(dir, '.gemini', 'antigravity-cli'),
    ]);
    const agy = agents[2]!;
    const ref = agy.registration.configRef;
    installedAccountStatus.mockResolvedValue({ authenticated: true, subjectId: 'second', identitySource: 'two', ordinaryUsageAllowed: true });
    await inventory.rescan();
    const profiles = record();
    profiles.accounts.extra = { ...profiles.accounts[agents[0]!.registration.configRef], discovered: false, configDir: original };
    writeFileSync(join(root, 'execution.json'), JSON.stringify(profiles));
    installedAccountStatus.mockResolvedValue({ authenticated: true, subjectId: 'second', identitySource: 'two', ordinaryUsageAllowed: false });
    await inventory.rescan();
    expect(record().agentBalances[ref].ordinaryUsageAllowed).toBe(false);
    expect(record().alternateAgents).toMatchObject([{ configDir: original, registration: { driverId: 'claude', configRef: 'extra' } }]);
    expect(record().agentBalances.extra.ordinaryUsageAllowed).toBe(false);
    expect(record().localAgents).toHaveLength(3);
    expect(record().accounts.manual.configDir).toBe(original);
    expect(record().accounts[ref].configDir).toBe(agy.configDir);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
