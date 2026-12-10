import { subscriptionDirectory } from '../../src/cold-start.js';
import { fakeAgent, reapProbes } from '../slice-i7/fake-agent.js';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, watch, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import { hostSystemEnvironment } from '../../src/host-platform.js';
import { discoverAgents } from '../../src/agent-discovery.js';
import { startAgentInventory } from '../../src/agent-inventory.js';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const instance = { deviceId: 'host', instanceId: 'dev' };

function createDiscoveryEnv(tag: string, driverHostPrefix = '') {
  const platform = process.platform;
  const shutdown = new AbortController();
  const directory = realpathSync(mkdtempSync(join(tmpdir(), `rawdesk-i7-${tag}-`)));
  const root = join(directory, 'instances', instance.instanceId);
  mkdirSync(root, { recursive: true });
  const pathDir = join(root, 'path with spaces');
  const local = join(root, 'AppData', 'Local');
  const ext = platform === 'win32' ? '.exe' : '';
  const paths = [
    join(root, '.local/bin/claude' + ext),
    join(pathDir, 'codex' + ext),
    platform === 'win32' ? join(local, 'agy/bin/agy.exe') : join(root, '.local/bin/agy'),
  ];
  for (const file of paths) fakeAgent(file, root);
  const env = { ...hostSystemEnvironment(), PATH: [join(root, 'empty'), pathDir].join(platform === 'win32' ? ';' : ':'), LOCALAPPDATA: local };
  mkdirSync(join(root, 'bin'));
  writeFileSync(
    join(root, 'bin/driver-host.js'),
    driverHostPrefix + 'await import(' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href) + ');',
  );
  mkdirSync(join(root, 'apps/supervisor/config'), { recursive: true });
  copyFileSync(join(checkout, 'apps/supervisor/config/agent-profiles.json'), join(root, 'apps/supervisor/config/agent-profiles.json'));
  return {
    platform,
    shutdown,
    directory,
    root,
    env,
    paths,
    profileFile: join(root, 'execution.json'),
    cleanup() {
      shutdown.abort();
      try { expect(reapProbes(root)).toEqual([]); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    },
  };
}

it('discovers all three fake Agents with login states and coalesces concurrent scans', async () => {
  const fx = createDiscoveryEnv('initial');
  let inventory: ReturnType<typeof startAgentInventory> | undefined;
  try {
    writeFileSync(fx.profileFile, JSON.stringify({ keep: 'legacy', accounts: { custom: { driverId: 'manual' } } }));
    let scans = 0;
    inventory = startAgentInventory(fx.root, fx.root, instance, fx.shutdown.signal, () => {
      scans++;
      return discoverAgents(fx.root, fx.root, instance, fx.shutdown.signal, { home: fx.root, env: fx.env, platform: fx.platform });
    });
    const [startup, concurrent] = await Promise.all([inventory.list(), inventory.rescan()]);
    expect(scans).toBe(1);
    expect(concurrent).toEqual(startup);
    expect(startup.agents.map(a => [a.name, a.version, a.state, a.authenticated])).toEqual([
      ['Claude Code', '2.1.316', 'loginRequired', false],
      ['Codex', '0.171.0', 'available', true],
      ['Antigravity', '1.5.27', 'exhausted', true],
    ]);
    expect(startup.agents[0]!.reason).toContain('登录');
    const profiles = JSON.parse(readFileSync(fx.profileFile, 'utf8'));
    expect(profiles.keep).toBe('legacy');
    expect(profiles.accounts.custom).toEqual({ driverId: 'manual' });
    const codex = profiles.accounts[startup.agents[1]!.registration.configRef];
    expect(codex).toMatchObject({
      driverVersion: startup.agents[1]!.driverVersion,
      configDir: join(fx.root, 'agent-homes/codex/.codex'),
      model: 'official-default',
      windows: [{ windowId: 'default.primary', reservedBps: 1 }],
    });
    expect(profiles.accounts[startup.agents[2]!.registration.configRef].sharedRoot).toBe(
      join(subscriptionDirectory(fx.root, instance, 'agy'), 'official-data'),
    );
  } finally {
    fx.shutdown.abort();
    await inventory?.list().catch(() => {});
    fx.cleanup();
  }
}, 10_000);

it('preserves manual profiles and updates windows, auth state and version loss across rescans', async () => {
  const fx = createDiscoveryEnv('rescan');
  let inventory: ReturnType<typeof startAgentInventory> | undefined;
  try {
    inventory = startAgentInventory(fx.root, fx.root, instance, fx.shutdown.signal,
      () => discoverAgents(fx.root, fx.root, instance, fx.shutdown.signal, { home: fx.root, env: fx.env, platform: fx.platform }));
    const startup = await inventory.list();
    const profiles = JSON.parse(readFileSync(fx.profileFile, 'utf8'));
    const codexRef = startup.agents[1]!.registration.configRef;
    const codexWindows = profiles.accounts[codexRef].windows;
    const claudeKey = startup.agents[0]!.registration.configRef;
    const { discovered: _flag, ...manual } = profiles.accounts[claudeKey];
    delete profiles.accounts[claudeKey];
    profiles.accounts.manualClaude = { ...manual, model: 'hand-picked' };
    writeFileSync(fx.profileFile, JSON.stringify(profiles));

    writeFileSync(join(fx.root, 'signed-in'), '');
    writeFileSync(join(fx.root, 'usage-unavailable'), '');
    writeFileSync(join(fx.root, 'empty-windows'), '');
    const updated = await inventory.rescan();
    expect(updated.agents[0]).toMatchObject({
      state: 'available', authenticated: true,
      registration: { ...startup.agents[0]!.registration, configRef: 'manualClaude' },
    });
    expect(updated.agents[2]?.state).toBe('unknown');
    expect(updated.agents[2]?.authenticated).toBeUndefined();
    const agyKey = updated.agents[2]!.registration.configRef;
    expect(JSON.parse(readFileSync(fx.profileFile, 'utf8')).accounts[agyKey].windows).toEqual([
      { windowId: JSON.stringify(['group', 'bucket', 'week']), reservedBps: 1 },
    ]);
    expect(await inventory.list()).toEqual(updated);
    const after = JSON.parse(readFileSync(fx.profileFile, 'utf8')).accounts;
    expect(after.manualClaude).toEqual(profiles.accounts.manualClaude);
    expect(after[codexRef].windows).toEqual(codexWindows);

    writeFileSync(join(fx.root, 'version-unavailable'), '');
    expect((await inventory.rescan()).agents[2]).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('版本') });
  } finally {
    fx.shutdown.abort();
    await inventory?.list().catch(() => {});
    fx.cleanup();
  }
}, 10_000);

it('cancels an interrupted in-flight status probe on shutdown and leaves no child processes', async () => {
  const prefix =
    "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';" +
    "if (process.argv[2] === '--account-status') appendFileSync('hosts.log', process.pid + '\\n');" +
    "const held = process.argv[2] === '--account-status' && existsSync('hold-status') && JSON.parse(process.argv[3]).driverId === 'codex';" +
    "if (held) process.on('exit', () => writeFileSync('normal-status-exit', ''));";
  const fx = createDiscoveryEnv('abort', prefix);
  let inventory: ReturnType<typeof startAgentInventory> | undefined;
  try {
    inventory = startAgentInventory(fx.root, fx.root, instance, fx.shutdown.signal,
      () => discoverAgents(fx.root, fx.root, instance, fx.shutdown.signal, { home: fx.root, env: fx.env, platform: fx.platform }));
    const marker = join(fx.root, 'status-pid');
    writeFileSync(join(fx.root, 'hold-status'), '');
    const ready = Promise.withResolvers<void>();
    const watcher = watch(fx.root, { persistent: false }, () => { if (existsSync(marker)) ready.resolve(); });
    if (existsSync(marker)) ready.resolve();
    try {
      const pending = inventory.rescan();
      await Promise.race([ready.promise, pending.then(() => { throw Error('Probe exited before cancellation'); })]);
      fx.shutdown.abort();
      await expect(pending).rejects.toBe(fx.shutdown.signal.reason);
      expect(existsSync(join(fx.root, 'normal-status-exit'))).toBe(false);
    } finally {
      watcher.close();
    }
  } finally {
    fx.shutdown.abort();
    await inventory?.list().catch(() => {});
    fx.cleanup();
  }
}, 10_000);

it.runIf(process.platform === 'darwin')('isolates an unreplaceable agy Keychains directory to agy unknown without failing discovery of other Agents', async () => {
  const fx = createDiscoveryEnv('keychains');
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    const keychains = join(fx.root, 'agent-homes', 'agy', 'Library', 'Keychains');
    mkdirSync(keychains, { recursive: true });
    writeFileSync(join(keychains, 'keep.txt'), 'keep');

    const found = await discoverAgents(fx.root, fx.root, instance, fx.shutdown.signal, { home: fx.root, env: fx.env, platform: 'darwin' });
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
    fx.cleanup();
  }
}, 10_000);
