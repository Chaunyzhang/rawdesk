import { subscriptionDirectory } from '../../src/cold-start.js';
import { fakeAgent, reapProbes } from './fake-agent.js';
import { copyFileSync, existsSync, unwatchFile, watchFile, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { hostSystemEnvironment } from '../../src/host-platform.js';
import { discoverAgents } from '../../src/agent-discovery.js';
import { startAgentInventory } from '../../src/agent-inventory.js';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const instance = { deviceId: 'host', instanceId: 'dev' };

it('discovers native fake Agents, preserves profiles and reaps an interrupted status probe', async () => {
  const platform = process.platform;
  const shutdown = new AbortController();
  let inventory: ReturnType<typeof startAgentInventory> | undefined;
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'rawdesk-i7-')));
  const root = join(directory, 'instances', instance.instanceId);
  mkdirSync(root, { recursive: true });
  try {
    const pathDir = join(root, 'path with spaces');
    const local = join(root, 'AppData', 'Local');
    const ext = platform === 'win32' ? '.exe' : '';
    const paths = [join(root, '.local/bin/claude' + ext), join(pathDir, 'codex' + ext),
      platform === 'win32' ? join(local, 'agy/bin/agy.exe') : join(root, '.local/bin/agy')];
    for (const file of paths) fakeAgent(file, root);
    const env = { ...hostSystemEnvironment(), PATH: [join(root, 'empty'), pathDir].join(platform === 'win32' ? ';' : ':'), LOCALAPPDATA: local };
    mkdirSync(join(root, 'bin'));
    // Exercise the shipped account probe and driver declaration, with only the vendor programs substituted.
    writeFileSync(join(root, 'bin/driver-host.js'), "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';" +
      "if (process.argv[2] === '--account-status') appendFileSync('hosts.log', process.pid + '\\n');" +
      "const held = process.argv[2] === '--account-status' && existsSync('hold-status') && JSON.parse(process.argv[3]).driverId === 'codex';" +
      "if (held) process.on('exit', () => writeFileSync('normal-status-exit', ''));" +
      'await import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
    mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
    copyFileSync(join(checkout, 'apps/supervisor/config/agent-profiles.json'), join(root, 'apps/supervisor/config/agent-profiles.json'));
    const profileFile = join(root, 'execution.json');
    writeFileSync(profileFile, JSON.stringify({ keep: 'legacy', accounts: { custom: { driverId: 'manual' } } }));
    let scans = 0;
    inventory = startAgentInventory(root, root, instance, shutdown.signal, () => {
      scans++;
      return discoverAgents(root, root, instance, shutdown.signal, { home: root, env, platform });
    });
    const [startup, concurrent] = await Promise.all([inventory.list(), inventory.rescan()]);
    expect(scans).toBe(1);
    expect(concurrent).toEqual(startup);
    expect(startup.agents.map(a => a.executable)).toEqual(paths);
    expect(startup.agents.map(a => [a.name, a.version, a.state, a.authenticated])).toEqual([
      ['Claude Code', '2.1.316', 'loginRequired', false], ['Codex', '0.171.0', 'available', true], ['Antigravity', '1.5.27', 'exhausted', true],
    ]);
    expect(startup.agents[0]!.reason).toContain('登录');
    const profiles = JSON.parse(readFileSync(profileFile, 'utf8'));
    expect(profiles.keep).toBe('legacy');
    expect(profiles.accounts.custom).toEqual({ driverId: 'manual' });
    const codex = profiles.accounts[startup.agents[1]!.registration.configRef];
    expect(codex).toMatchObject({ driverVersion: startup.agents[1]!.driverVersion, configDir: join(root, 'agent-homes/codex/.codex'),
      executable: paths[1], model: 'official-default', windows: [{ windowId: 'default.primary', reservedBps: 1 }] });
    expect(profiles.accounts[startup.agents[2]!.registration.configRef].sharedRoot).toBe(join(subscriptionDirectory(root, instance, 'agy'), 'official-data'));
    writeFileSync(join(root, 'signed-in'), '');
    writeFileSync(join(root, 'usage-unavailable'), '');
    writeFileSync(join(root, 'empty-windows'), '');
    const claudeKey = startup.agents[0]!.registration.configRef;
    const { discovered: _flag, ...manual } = profiles.accounts[claudeKey];
    delete profiles.accounts[claudeKey];
    profiles.accounts.manualClaude = { ...manual, model: 'hand-picked' };
    writeFileSync(profileFile, JSON.stringify(profiles));
    const updated = await inventory.rescan();
    expect(scans).toBe(2);
    expect(updated.agents[0]).toMatchObject({ state: 'available', authenticated: true, registration: { ...startup.agents[0]!.registration, configRef: 'manualClaude' } });
    expect(updated.agents[2]?.state).toBe('unknown');
    expect(updated.agents[2]?.authenticated).toBeUndefined();
    const agyKey = updated.agents[2]!.registration.configRef;
    expect(JSON.parse(readFileSync(profileFile, 'utf8')).accounts[agyKey].windows).toEqual([
      { windowId: JSON.stringify(['group', 'bucket', 'week']), reservedBps: 1 },
    ]);
    expect(await inventory.list()).toEqual(updated);
    const after = JSON.parse(readFileSync(profileFile, 'utf8')).accounts;
    expect(after.manualClaude).toEqual(profiles.accounts.manualClaude);
    expect(after[startup.agents[1]!.registration.configRef].windows).toEqual(codex.windows);
    writeFileSync(join(root, 'version-unavailable'), '');
    expect((await inventory.rescan()).agents[2]).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('版本') });

    // Hold an actual account/read follow-up open and cancel only after the vendor received it.
    const marker = join(root, 'status-pid');
    writeFileSync(join(root, 'hold-status'), '');
    const ready = Promise.withResolvers<void>();
    const notice = () => { if (existsSync(marker)) ready.resolve(); };
    watchFile(marker, { interval: 10, persistent: false }, notice);
    try {
      const pending = inventory.rescan();
      await Promise.race([ready.promise, pending.then(() => { throw Error('Probe exited before cancellation'); })]);
      shutdown.abort();
      await expect(pending).rejects.toBe(shutdown.signal.reason);
      expect(existsSync(join(root, 'normal-status-exit'))).toBe(false);
    } finally { shutdown.abort(); unwatchFile(marker, notice); }
  } finally {
    shutdown.abort();
    await inventory?.list().catch(() => {});
    try { expect(reapProbes(root)).toEqual([]); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  }
}, 30000);

it.runIf(process.platform === 'darwin')('isolates an unreplaceable agy Keychains directory to agy unknown without failing discovery of other Agents', async () => {
  const shutdown = new AbortController();
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'rawdesk-i7-keychains-')));
  const root = join(directory, 'instances', instance.instanceId);
  mkdirSync(root, { recursive: true });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const pathDir = join(root, 'path with spaces');
    const paths = [join(root, '.local/bin/claude'), join(pathDir, 'codex'), join(root, '.local/bin/agy')];
    for (const file of paths) fakeAgent(file, root);
    const env = { ...hostSystemEnvironment(), PATH: pathDir };
    mkdirSync(join(root, 'bin'));
    writeFileSync(join(root, 'bin/driver-host.js'), 'await import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');');
    const keychains = join(root, 'agent-homes', 'agy', 'Library', 'Keychains');
    mkdirSync(keychains, { recursive: true });
    writeFileSync(join(keychains, 'keep.txt'), 'keep');

    const found = await discoverAgents(root, root, instance, shutdown.signal, { home: root, env, platform: 'darwin' });
    expect(found.map(entry => [entry.agent.name, entry.agent.state])).toEqual([
      ['Claude Code', 'loginRequired'],
      ['Codex', 'available'],
      ['Antigravity', 'unknown'],
    ]);
    expect(found[2]!.agent.reason).toBe('找到程序了，但还无法确认这个 Agent 的登录状态。');
    expect(readFileSync(join(keychains, 'keep.txt'), 'utf8')).toBe('keep');
    expect(log.mock.calls.some(([tag, driver, error]) =>
      tag === 'Agent environment' && driver === 'agy' && String(error).includes(keychains))).toBe(true);
  } finally {
    log.mockRestore();
    shutdown.abort();
    try { expect(reapProbes(root)).toEqual([]); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  }
}, 15000);
