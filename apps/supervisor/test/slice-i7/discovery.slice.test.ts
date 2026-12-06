import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it } from 'vitest';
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
  const shim = join(root, 'shim.rs');
  writeFileSync(shim, 'use std::{env,process::{Command,exit}};fn main(){let exe=env::current_exe().unwrap();' +
    'let js=exe.with_file_name(format!("{}.cjs",exe.file_name().unwrap().to_str().unwrap()));' +
    'exit(Command::new(r#"' + process.execPath + '"#).arg(js).args(env::args().skip(1)).status().unwrap().code().unwrap_or(1));}');
  execFileSync('rustc', [shim, '-o', file]);
  writeFileSync(file + '.cjs', vendor);
}

it.each(['darwin', 'linux', 'win32'] as const)('scans and rescans fake CLI installations using the %s layout', async platform => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'rawdesk-i7-')));
  try {
    const pathDir = join(root, 'path with spaces');
    const local = join(root, 'AppData', 'Local');
    const ext = platform === 'win32' ? '.exe' : '';
    const paths = [join(root, '.local/bin/claude' + ext), join(pathDir, 'codex' + ext),
      platform === 'win32' ? join(local, 'agy/bin/agy.exe') : join(root, '.local/bin/agy')];
    for (const file of paths) fakeAgent(file, root);
    const env = { PATH: [join(root, 'empty'), pathDir].join(platform === 'win32' ? ';' : ':'), LOCALAPPDATA: local };
    mkdirSync(join(root, 'bin'));
    // Exercise the shipped account probe and driver declaration, with only the vendor programs substituted.
    writeFileSync(join(root, 'bin/driver-host.js'), 'import ' + JSON.stringify(pathToFileURL(join(checkout, 'apps/driver-host/target/src/main.js')).href));
    mkdirSync(join(root, 'presets/default'), { recursive: true });
    copyFileSync(join(checkout, 'presets/default/agent-profiles.json'), join(root, 'presets/default/agent-profiles.json'));
    const profileFile = join(root, 'execution.json');
    writeFileSync(profileFile, JSON.stringify({ keep: 'legacy', accounts: { custom: { driverId: 'manual' } } }));
    let scans = 0;
    const inventory = startAgentInventory(root, root, instance, () => {
      scans++;
      return discoverAgents(root, root, instance, { home: root, env, platform });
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
    const updated = await inventory.rescan();
    expect(scans).toBe(2);
    expect(updated.agents[0]).toMatchObject({ state: 'available', authenticated: true, registration: startup.agents[0]!.registration });
    expect(updated.agents[2]?.state).toBe('unknown');
    expect(updated.agents[2]?.authenticated).toBeUndefined();
    const agyKey = updated.agents[2]!.registration.configRef;
    expect(JSON.parse(readFileSync(profileFile, 'utf8')).accounts[agyKey].windows).toEqual([
      { windowId: JSON.stringify(['group', 'bucket', 'week']), reservedBps: 1 },
    ]);
    expect(await inventory.list()).toEqual(updated);
    const log = readFileSync(join(root, 'probe.log'), 'utf8');
    const vendorPids = new Set<number>(log.trim().split('\n').map(line => JSON.parse(line)[0]));
    for (const pid of vendorPids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  } finally { rmSync(root, { recursive: true, force: true }); }
}, 15000);
