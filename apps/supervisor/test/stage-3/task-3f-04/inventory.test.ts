import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { LocalAgent } from '@rawdesk/contracts/harness';
import { startAgentInventory } from '../../../src/agent-inventory.js';

it.each([true, false])('keeps one Windows installation and its original login reference on rescan (manual=%s)', async manual => {
  const root = mkdtempSync(join(tmpdir(), 'rd-f04-inventory-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const stop = new AbortController();
  try {
    const configDir = 'C:\\Users\\Fixture\\Profile', executable = 'C:\\Programs\\Claude.exe';
    const path = join(root, 'execution.json');
    const defaults = { currency: 'USD', estimatedMicros: 1, estimateSource: 'test', reservedBps: 1, models: { claude: 'default' } };
    mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
    writeFileSync(join(root, 'apps/supervisor/config/agent-profiles.json'), JSON.stringify(defaults));
    if (manual) writeFileSync(path, JSON.stringify({ accounts: { OriginalKey: { ...defaults, configDir, executable,
      driverId: 'claude', driverVersion: 'driver', model: 'original', windows: [] } } }));
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const execution = { deviceId: 'dev', instanceId: 'test' };
    let scans = 0;
    const inventory = startAgentInventory(root, root, execution, stop.signal, async () => {
      const alternate = ++scans === 2;
      const agent: LocalAgent = { executable: alternate ? executable.toUpperCase() : executable,
        configDir: alternate ? configDir.toLowerCase() + '\\' : configDir, state: 'unknown', name: 'Claude Code',
        version: '1', driverVersion: 'driver', registration: { driverId: 'claude', authMode: 'subscription', execution, configRef: 'scan-' + scans } };
      return [{ agent, subject: undefined, loginObservation: undefined, balance: undefined, windowIds: undefined }];
    });
    const key = manual ? 'OriginalKey' : 'scan-1';
    expect((await inventory.list()).agents[0]!.registration.configRef).toBe(key);
    expect((await inventory.rescan()).agents[0]!.registration.configRef).toBe(key);
    const document = JSON.parse(readFileSync(path, 'utf8'));
    expect(Object.keys(document.accounts)).toEqual([key]);
    expect(document.accounts[key].model).toBe(manual ? 'original' : 'default');
  } finally {
    stop.abort();
    Object.defineProperty(process, 'platform', platform);
    rmSync(root, { recursive: true, force: true });
  }
});

it('reuses the Windows discovery key after an intervening empty scan', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-f04-rescan-'));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const stop = new AbortController();
  try {
    const execution = { deviceId: 'dev', instanceId: 'test' };
    const registration = { driverId: 'claude', execution, authMode: 'subscription' as const, configRef: 'first' };
    const agent: LocalAgent = { registration, name: 'Claude Code', state: 'unknown', version: '1', driverVersion: 'driver',
      configDir: 'C:\\Fixture\\Claude', executable: 'C:\\Programs\\Claude.exe' };
    const path = join(root, 'execution.json');
    mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
    writeFileSync(join(root, 'apps/supervisor/config/agent-profiles.json'), JSON.stringify({ models: { claude: 'default' } }));
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const alternate = { ...agent, configDir: agent.configDir.toUpperCase() + '\\', registration: { ...registration, configRef: 'variant' } };
    const scans = [[agent], [], [alternate]];
    const inventory = startAgentInventory(root, root, execution, stop.signal, async () => scans.shift()!.map(agent =>
      ({ agent, subject: undefined, loginObservation: undefined, balance: undefined, windowIds: undefined })));
    expect((await inventory.list()).agents[0]?.registration.configRef).toBe('first');
    expect((await inventory.rescan()).agents).toEqual([]);
    expect((await inventory.rescan()).agents[0]?.registration.configRef).toBe('first');
    expect(Object.keys(JSON.parse(readFileSync(path, 'utf8')).accounts)).toEqual(['first']);
  } finally {
    stop.abort();
    Object.defineProperty(process, 'platform', platform);
    rmSync(root, { recursive: true, force: true });
  }
});
