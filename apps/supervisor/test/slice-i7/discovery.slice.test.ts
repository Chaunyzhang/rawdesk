import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, unwatchFile, watchFile, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
import { hostSystemEnvironment } from '../../src/host-platform.js';
import { discoverAgents } from '../../src/agent-discovery.js';
import { startAgentInventory } from '../../src/agent-inventory.js';

const checkout = fileURLToPath(new URL('../../../../', import.meta.url));
const vendor = readFileSync(new URL('vendor.cjs', import.meta.url), 'utf8');
const instance = { deviceId: 'host', instanceId: 'dev' };

function fakeAgent(file: string, root: string) {
  mkdirSync(dirname(file), { recursive: true });
  if (process.platform !== 'win32') {
    writeFileSync(file, '#!' + process.execPath + '\n' + vendor, { mode: 0o700 });
    return;
  }
  const built = join(root, 'shim.exe');
  if (!existsSync(built)) {
    const shim = join(root, 'shim.rs');
    writeFileSync(shim, 'use std::{env,process::{Command,exit}};fn main(){let exe=env::current_exe().unwrap();' +
      'let js=exe.with_file_name(format!("{}.cjs",exe.file_name().unwrap().to_str().unwrap()));' +
      'exit(Command::new(r#"' + process.execPath + '"#).arg(js).args(env::args().skip(1)).status().unwrap().code().unwrap_or(1));}');
    execFileSync('rustc', [shim, '-o', built], { timeout: 10000 });
  }
  copyFileSync(built, file);
  writeFileSync(file + '.cjs', vendor);
}

it('discovers native fake Agents, preserves profiles and reaps an interrupted status probe', async () => {
  const platform = process.platform;
  const shutdown = new AbortController();
  let inventory: ReturnType<typeof startAgentInventory> | undefined;
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rawdesk-i7-')));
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
    mkdirSync(join(root, 'presets/default'), { recursive: true });
    copyFileSync(join(checkout, 'presets/default/agent-profiles.json'), join(root, 'presets/default/agent-profiles.json'));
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
      ['Claude Code', '2.1.316', 'loginRequired', false], ['Codex', '0.171.0', 'available', true], ['Antigravity', '1.5.22', 'exhausted', true],
    ]);
    expect(startup.agents[0]!.reason).toContain('登录');
    const profiles = JSON.parse(readFileSync(profileFile, 'utf8'));
    expect(profiles.keep).toBe('legacy');
    expect(profiles.accounts.custom).toEqual({ driverId: 'manual' });
    const codex = profiles.accounts[startup.agents[1]!.registration.configRef];
    expect(codex).toMatchObject({ driverVersion: startup.agents[1]!.driverVersion, configDir: join(root, '.codex'),
      executable: paths[1], model: 'official-default', windows: [{ windowId: 'default.primary', reservedBps: 1 }] });
    expect(profiles.accounts[startup.agents[2]!.registration.configRef].sharedRoot).toBe(join(root, '.gemini/antigravity-cli'));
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
    const pids = new Set<number>();
    for (const file of ['probe.log', 'hosts.log']) {
      const path = join(root, file);
      if (existsSync(path)) {
        for (const line of readFileSync(path, 'utf8').trim().split('\n')) {
          pids.add(file === 'hosts.log' ? Number(line) : JSON.parse(line)[0]);
        }
      }
    }
    const survivors: number[] = [];
    try {
      for (const pid of pids) {
        try { process.kill(pid, 0); }
        catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') continue; throw error; }
        survivors.push(pid);
        process.kill(pid, 'SIGKILL');
      }
      expect(survivors).toEqual([]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 30000);
