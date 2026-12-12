import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, expect, it } from 'vitest';
import { getValidator } from '@rawdesk/contracts/harness/validate';

const run = promisify(execFile);
const host = fileURLToPath(new URL('../../target/src/main.js', import.meta.url));
// The SDK starts a .mjs script with node on every platform. The Codex fixture is started directly.
const claude = fileURLToPath(new URL('fake-claude.mjs', import.meta.url));
const codex = () => { const path = fileURLToPath(new URL('fake-codex.cjs', import.meta.url)); chmodSync(path, 0o700); return path; };
const agy = (dir: string) => {
  writeFileSync(join(dir, 'agy-probe'), '');
  return fileURLToPath(new URL('fake-agy.cjs', import.meta.url));
};
// What the supervisor gives a probe: the system variables Windows needs, PATH and the owner's home.
const environment = (home: string) => {
  const system = ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA'];
  return { ...Object.fromEntries(system.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]]])),
    PATH: process.env.PATH, HOME: home, USERPROFILE: home };
};
const validModel = getValidator('#/definitions/AgentModel');
const validPermissionMode = getValidator('#/definitions/AgentPermissionMode');
const roots: string[] = [];
const pids: number[] = [];

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const lines = (file: string) => existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];

// Run driver-host as the supervisor does: cwd is the instance root, HOME is the owner's home.
async function probe(driverId: string, executable: string | ((root: string) => string), configDir?: (home: string) => string, setupRoot?: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i23-probe-'));
  roots.push(root);
  const home = join(root, 'home');
  mkdirSync(home);
  const dir = configDir?.(home) ?? join(root, 'config');
  mkdirSync(dir, { recursive: true });
  setupRoot?.(root);
  const exe = typeof executable === 'function' ? executable(root) : executable;
  const result = await run(process.execPath, [host, '--models', JSON.stringify({ driverId, executable: exe, configDir: dir })],
    { cwd: root, env: environment(home), timeout: 20000 })
    .then(({ stdout }) => ({ output: JSON.parse(stdout) }), error => ({ error: error as { code?: number } }));
  const log = lines(join(root, driverId + '-log.ndjson'));
  for (const entry of log) if (entry.pid) pids.push(entry.pid);
  return { ...result, log, root, home, dir };
}

afterEach(() => {
  for (const pid of pids.splice(0)) if (alive(pid)) process.kill(pid, 'SIGKILL');
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it('asks Claude through initialize only, without a session file, MCP or personal settings, and reaps the CLI', async () => {
  const custom = await probe('claude', claude);
  expect('output' in custom, JSON.stringify(custom)).toBe(true);
  const { output } = custom as { output: { models: unknown[]; permissionModes?: unknown[]; observedAtMs: number; sourceRef: string } };
  for (const model of output.models) expect(validModel(model)).toBe(true);
  for (const mode of output.permissionModes ?? []) expect(validPermissionMode(mode)).toBe(true);
  expect(output.models).toEqual([
    { model: 'claude-fixture-sonnet', efforts: ['low', 'medium', 'high'], aliases: ['sonnet'], displayName: 'Fixture Sonnet',
      description: 'balanced', isDefault: true },
    { model: 'claude-fixture-haiku', efforts: [], displayName: 'Fixture Haiku', description: 'fast' },
  ]);
  expect(output.permissionModes).toEqual([
    { mode: 'default', displayName: 'Default', description: 'Ask before edits and commands.', asks: true, isDefault: true },
    { mode: 'acceptEdits', displayName: 'Accept edits', description: 'Make file edits without asking; ask before commands.', asks: true },
    { mode: 'plan', displayName: 'Plan mode', description: 'Read and plan without changing anything; ask before carrying out the plan.', asks: true },
    { mode: 'auto', displayName: 'Auto', description: 'Use a classifier to approve safe calls; ask when uncertain.', asks: true },
    { mode: 'dontAsk', displayName: "Don't ask", description: 'Run allowed tools without asking; refuse calls not already allowed.', asks: false },
    { mode: 'bypassPermissions', displayName: 'Bypass permissions', description: 'Run every tool without asking.', asks: false },
  ]);
  expect(output.sourceRef).toMatch(/^claude\/initialize\//);
  const [start, ...received] = custom.log;
  expect(received).toEqual([{ received: 'control_request', subtype: 'initialize' }]);
  expect(start.argv).toEqual(expect.arrayContaining(['--no-session-persistence', '--strict-mcp-config']));
  expect(start.argv.join(' ')).toContain('--setting-sources');
  expect(start).toMatchObject({ configDir: custom.dir, autoUpdater: '1' });
  expect(alive(start.pid)).toBe(false);

  // The owner's default directory is left to Claude, which finds its login there.
  const personal = await probe('claude', claude, home => join(home, '.claude'));
  expect(personal.log[0]).toMatchObject({ configDir: null });
  expect(personal.log.filter(entry => entry.violation)).toEqual([]);
});

// The Codex fixture is a script started directly, which Windows cannot execute without its native wrapper.
it.skipIf(process.platform === 'win32')('asks Codex only for initialize and model/list in its own home, ignores diagnostic stdout lines, pages to the end, and reaps the app-server', async () => {
  const result = await probe('codex', codex(), undefined, root => writeFileSync(join(root, 'codex-banner'), ''));
  expect('output' in result, JSON.stringify(result)).toBe(true);
  const { output } = result as { output: { models: { model: string }[]; permissionModes?: unknown[]; sourceRef: string } };
  for (const mode of output.permissionModes ?? []) expect(validPermissionMode(mode)).toBe(true);
  expect(output.permissionModes).toEqual([
    { mode: 'read-only', displayName: 'Read Only', description: 'Read files and run safe commands; ask before editing or going further.', asks: true },
    { mode: 'auto', displayName: 'Auto', description: 'Edit and run commands in the working directory; ask before going beyond it.', asks: true },
    { mode: 'full-access', displayName: 'Full Access', description: 'Edit files and run commands anywhere without asking.', asks: false, isDefault: true },
  ]);
  expect(output.models).toEqual([
    { model: 'gpt-fixture-a', aliases: ['fixture-a'], efforts: ['low', 'medium'], defaultEffort: 'medium', isDefault: true,
      displayName: 'Fixture A', description: 'a' },
    { model: 'gpt-fixture-b', efforts: ['high'], defaultEffort: 'high', isDefault: false, displayName: 'Fixture B', description: 'b' },
  ]);
  expect(output.sourceRef).toMatch(/^codex\/model\/list\//);
  const personal = await probe('codex', codex(), home => join(home, '.codex'), root =>
    writeFileSync(join(root, 'home', '.codex', 'config.toml'), '[mcp_servers.personal]\ncommand = "fixture"'));
  expect(personal.log[0]).toMatchObject({ home: personal.home, codexHome: null, argv: ['app-server', '--stdio'] });
  const [start, ...received] = result.log;
  expect(received.map(entry => entry.received)).toEqual(['initialize', 'initialized', 'model/list', 'model/list']);
  expect(start).toMatchObject({ argv: ['app-server', '--stdio'], codexHome: result.dir });
  expect(alive(start.pid)).toBe(false);
});

it('fails within its deadline when Claude never answers, leaving no CLI behind', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-i23-hang-'));
  roots.push(root);
  writeFileSync(join(root, 'claude-hang'), '');
  const config = { driverId: 'claude', executable: claude, configDir: join(root, 'config'), timeoutMs: 100 };
  mkdirSync(config.configDir);
  const outcome = await run(process.execPath, [host, '--models', JSON.stringify(config)],
    { cwd: root, env: environment(root), timeout: 2000 }).then(
    () => ({ ok: true as const }),
    (error: NodeJS.ErrnoException & { killed?: boolean; stderr?: string }) => ({ ok: false as const, killed: Boolean(error.killed), stderr: error.stderr ?? '' }),
  );
  expect(outcome).toMatchObject({ ok: false, killed: false, stderr: expect.stringContaining('Claude model list timed out') });
  const [start] = lines(join(root, 'claude-log.ndjson'));
  pids.push(start.pid);
  expect(alive(start.pid)).toBe(false);
}, 5000);

it.skipIf(process.platform === 'win32')('opens a bare ACP session for agy with initialize and session/new only, sends no prompt, and reaps the process', async () => {
  const result = await probe('agy', agy, home => join(home, '.gemini', 'antigravity-cli'));
  expect('output' in result, JSON.stringify(result)).toBe(true);
  const { output } = result as { output: { models: unknown[]; permissionModes?: unknown[]; sourceRef: string } };
  for (const model of output.models) expect(validModel(model)).toBe(true);
  expect(output.models).toEqual([
    { model: 'gemini-4-hydrogen-high', efforts: [], displayName: 'Gemini 4 Hydrogen (High)', description: 'reasoning', isDefault: true },
    { model: 'gemini-4-carbon-medium', efforts: [], displayName: 'Gemini 4 Carbon (Medium)' },
  ]);
  for (const mode of output.permissionModes ?? []) expect(validPermissionMode(mode)).toBe(true);
  expect(output.permissionModes).toEqual([
    { mode: 'default', asks: true, displayName: 'Default', description: 'Ask before irreversible actions', isDefault: true },
    { mode: 'plan', asks: true, displayName: 'Plan', description: 'Read-only planning' },
    { mode: 'auto', asks: true, displayName: 'Auto', description: 'Unverified mode' },
    { mode: 'full-access', asks: false, displayName: 'Full Access',
      description: '这一档下 Antigravity 自己执行的命令不经审批' },
  ]);
  expect(output.sourceRef).toMatch(/^agy\/session\/new\//);
  const canonicalRoot = realpathSync(result.root);
  const [start, ...received] = result.log;
  expect(start).toMatchObject({
    cwd: canonicalRoot,
    home: result.home,
    argv: ['acp', '--stdio', '--disable-telemetry', '--include-default-customizations=false'],
  });
  expect(received).toEqual([
    { received: 'initialize', id: 1, params: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'RawDesk', version: '1' } } },
    { received: 'session/new', id: 2, params: { cwd: canonicalRoot, mcpServers: [] } },
  ]);
  expect(result.log.filter(entry => entry.violation)).toEqual([]);
  expect(alive(start.pid)).toBe(false);
});

it.skipIf(process.platform === 'win32')('fails within its deadline when agy never answers session/new, leaving no agy process behind', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-agy-hang-'));
  roots.push(root);
  writeFileSync(join(root, 'agy-hang'), '');
  const config = { driverId: 'agy', executable: agy(root), configDir: join(root, 'config'), timeoutMs: 500 };
  mkdirSync(config.configDir);
  const outcome = await run(process.execPath, [host, '--models', JSON.stringify(config)],
    { cwd: root, env: environment(root), timeout: 5000 }).then(
    () => ({ ok: true as const }),
    (error: NodeJS.ErrnoException & { killed?: boolean; stderr?: string }) => ({ ok: false as const, killed: Boolean(error.killed), stderr: error.stderr ?? '' }),
  );
  expect(outcome).toMatchObject({ ok: false, killed: false, stderr: expect.stringContaining('agy closed') });
  const [start, ...received] = lines(join(root, 'agy-log.ndjson'));
  pids.push(start.pid);
  expect(received.map(entry => entry.received)).toEqual(['initialize', 'session/new']);
  expect(alive(start.pid)).toBe(false);
}, 10_000);
