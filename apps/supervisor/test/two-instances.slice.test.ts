import { execFile, execFileSync, fork, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, relative } from 'node:path';
import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { afterEach, expect, it, vi } from 'vitest';
import { macOSLayout, platformLayout } from '@rawdesk/contracts/base';
import { connectLocal, connectSupervisor, listenLocal, localInstanceRoot, localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { wrapperMarker } from '@rawdesk/system-integrations/git/resolve';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
import { testEnvironment } from '../../../packages/system-integrations/test/test-environment.mjs';
import { allocateDevInstance, devCandidateFile, openDevInstance, requestedDevCandidate } from '../src/dev-instance.js';
import { installationRoot, launchAgent, registerInstanceRoot } from '../src/launchd.js';
import { selectDirectory } from '../src/runtime/launcher.js';
import { saveEntry, type InventoryEntry } from '../src/inventory.js';
import { RuntimeSupervisor } from '../src/runtime/rollback.js';
import { installLocalIdentity } from '../src/start.js';

const checkout = fileURLToPath(new URL('../../../', import.meta.url));

// These Stage-1 cases exercise the macOS installer, shell launcher or xcrun process sampler.
const macTest = it.runIf(process.platform === 'darwin');
const directoryLink = process.platform === 'win32' ? 'junction' : 'dir';
const cleanup: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const path of cleanup.splice(0)) await rm(path, { recursive: true, force: true });
});

async function pair() {
  const home = await mkdtemp(join(tmpdir(), 'two-instances-'));
  cleanup.push(home);
  if (process.platform === 'win32') vi.stubEnv('LOCALAPPDATA', join(home, 'AppData', 'Local'));
  if (process.platform === 'linux') vi.stubEnv('XDG_DATA_HOME', join(home, '.local', 'share'));
  const root = (id: string) => localInstanceRoot(home, id);
  const prod = { instanceId: 'prod', instanceRoot: root('prod') };
  const prodAddress = installLocalIdentity(prod);
  const devId = 'dev-fixture';
  installLocalIdentity({ instanceId: devId, instanceRoot: root(devId) });
  const dev = openDevInstance(devId, home);
  cleanup.push(dev.sockets, socketDirectory(prod));
  return { home, prod, prodAddress, dev };
}

it('keeps identically named objects on their instance and preserves an allocated ID on reopen', async () => {
  const { dev, prod, prodAddress, home } = await pair();
  const fresh = allocateDevInstance(home);
  const reopened = openDevInstance(fresh.instanceId, home);
  cleanup.push(reopened.sockets);
  expect(fresh).toEqual(reopened.instance);
  expect(fresh.instanceId).not.toBe(dev.instance.instanceId);
  expect(dev.instance.deviceId).toBe(fresh.deviceId);
  expect(dev.database('company')).toBe(join(dev.instanceRoot, 'companies/company-company/company.sqlite'));
  expect(dev.database('company') + '-wal').not.toBe(join(prod.instanceRoot, 'companies/company-company/company.sqlite-wal'));
  expect(dev.userData).toBe(join(dev.instanceRoot, 'desktop'));
  expect(dev.logs).toBe(join(dev.instanceRoot, 'logs'));
  expect(dev.current).toBe(join(dev.instanceRoot, 'current'));
  expect(dev.backups).toBe(join(dev.instanceRoot, 'baselines'));
  expect(dev.sessionDirectory('owner/ceo')).toBe(join(dev.instanceRoot, 'sessions/session-owner%2Fceo'));
  if (process.platform === 'win32') expect(dev.service).toMatch(/^RawDesk-S-\d+(?:-\d+)+-dev-fixture$/);
  else if (process.platform === 'linux') expect(dev.service).toBe('rawdesk-dev-fixture.service');
  else expect(dev.service).toBe('com.rawdesk.supervisor.dev-fixture');
  const keyLabel = 'com.rawdesk.keyagent.c2648038c8bc1885711f85302e874c76daa39ab57e75e65293c9da18005a1c78';
  expect(dev.ownerKeyTag('control')).toBe(keyLabel + '/control');
  expect(dev.buildKeyTag).toBe(keyLabel + '/build');
  expect(dev.sockets).not.toBe(socketDirectory(prod));
  expect(dev.loopback).toEqual({ host: '127.0.0.1', port: 0 });
  await dev.recordSessionEndpoint(dev.instance, 'owner/ceo', 51234);
  await expect(dev.recordSessionEndpoint(prodAddress, 'owner/ceo', 51235))
    .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  const endpoint = await readFile(join(dev.sessionDirectory('owner/ceo'), 'endpoint.json'), 'utf8');
  expect(JSON.parse(endpoint)).toEqual({ ...dev.instance, host: '127.0.0.1', port: 51234 });
});

const mismatch = { error: { code: 'INSTANCE_MISMATCH' } };
const thrownMismatch = expect.objectContaining({ error: expect.objectContaining(mismatch.error) });

macTest('runs the first-install compiler outside a Unicode instance root and removes its scratch on failure', { timeout: 30_000 }, async () => {
  const { home } = await pair();
  const root = join(home, '开发实例 自选目录');
  const { instanceId } = allocateDevInstance(home, root);
  const inherited = join(root, '临时 目录');
  const tools = join(home, 'tools');
  await mkdir(inherited);
  await mkdir(tools);
  const repository = join(home, 'source');
  execFileSync('/usr/bin/git', ['init', '--quiet', repository]);
  execFileSync('/usr/bin/git', ['-C', repository, 'remote', 'add', 'origin', 'https://github.com/fixture/rawdesk.git']);
  // The first Node version check runs inside the actual installer environment.
  // Probe Swift there and end the install before it fetches or creates keys.
  await writeFile(join(tools, 'node'), [
    '#!/bin/sh', 'set -eu', 'pwd -P > "$HOME/workdir"', 'printf "%s\\n" "$TMPDIR" > "$HOME/scratch"',
    '/usr/bin/stat -f "%Lp" "$TMPDIR" > "$HOME/mode"',
    '/usr/bin/xcrun swiftc -print-target-info > "$HOME/target-info.json"', 'echo 23', '',
  ].join('\n'), { mode: 0o700 });
  const installer = join(checkout, 'packages/system-integrations/native/macos/key-agent/install.sh');
  const result = spawnSync(installer, ['first-install', instanceId, root, 'fixture/rawdesk', '0'.repeat(40), 'simulated', '../source'], {
    cwd: root, env: { HOME: home, TMPDIR: inherited, PATH: [tools, '/usr/bin', '/bin'].join(delimiter) }, encoding: 'utf8',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain('Expected Node 24');
  const scratch = (await readFile(join(home, 'scratch'), 'utf8')).trim();
  expect(scratch).toMatch(/^\/[\x20-\x7e]+$/);
  expect(scratch.startsWith(await realpath(root) + '/')).toBe(false);
  expect((await readFile(join(home, 'workdir'), 'utf8')).trim()).toBe(scratch);
  expect((await readFile(join(home, 'mode'), 'utf8')).trim()).toBe('700');
  expect(JSON.parse(await readFile(join(home, 'target-info.json'), 'utf8')).target.triple).toContain('apple-macos');
  expect(existsSync(scratch)).toBe(false);
});

macTest('resolves a custom root by ID, handshakes on separate sockets and selects only the named development channel', async () => {
  const { home, prod, prodAddress } = await pair();
  const root = join(home, '独立的开发目录');
  await mkdir(root);
  const { instanceId } = allocateDevInstance(home, root);
  const dev = openDevInstance(instanceId, home);
  const endpoint = dev.target();
  expect(await realpath(endpoint.instanceRoot)).toBe(await realpath(root));
  expect(launchAgent(instanceId, home, root).plist).toBe(join(root, dev.service + '.plist'));
  const alias = join(home, 'formal');
  await symlink(prod.instanceRoot, alias);
  expect(() => allocateDevInstance(home, join(alias, 'nested'))).toThrow('INSTANCE_MISMATCH');
  expect(existsSync(join(alias, 'nested'))).toBe(false);
  expect(requestedDevCandidate(root, instanceId)).toBeUndefined();
  await dev.requestCandidate('company', 'confirmed-merge');
  expect(requestedDevCandidate(root, instanceId)).toEqual({ instanceId, companyId: 'company', reference: 'confirmed-merge' });
  expect(existsSync(join(prod.instanceRoot, devCandidateFile))).toBe(false);
  expect(() => requestedDevCandidate(root, 'prod')).toThrow(thrownMismatch);

  cleanup.push(dev.sockets);
  const local = await listenLocal(endpoint, 'supervisor', async function* () {});
  try {
    const formal = await listenLocal(prod, 'supervisor', async function* () {});
    try {
      expect((await connectSupervisor(endpoint)).instance).toEqual(dev.instance);
      expect((await connectSupervisor(prod)).instance).toEqual(prodAddress);
      const socket = createConnection(join(socketDirectory(prod), macOSLayout.supervisorSocket));
      try {
        const lines = createInterface({ input: socket })[Symbol.asyncIterator]();
        socket.write(JSON.stringify({ protocolMajor: 1, service: 'supervisor', instance: dev.instance, nonce: 'dev' }) + '\n');
        expect(JSON.parse((await lines.next()).value!)).toMatchObject(mismatch);
      } finally { socket.destroy(); }
    } finally { await formal.close(); }
  } finally { await local.close(); }
});

macTest('rejects a dangling installation root, ancestor or existing instance registration with the same error', async () => {
  const { home } = await pair();
  const missing = join(home, 'uninstalled');
  const alias = join(home, 'dangling');
  await symlink(missing, alias);
  expect(() => installationRoot('custom', home, alias)).toThrow('INSTANCE_MISMATCH');
  expect(() => installationRoot('custom', home, join(alias, 'nested'))).toThrow('INSTANCE_MISMATCH');
  const target = join(home, 'custom-location');
  await mkdir(target);
  await symlink(missing, macOSLayout.instanceRoot(home, 'custom'));
  expect(() => registerInstanceRoot('custom', home, target)).toThrow('INSTANCE_MISMATCH');
});

// Allow for native compilation and eight launcher invocations on a busy build host.
macTest('launches the desktop at the installed root and starts the newly selected supervisor on its next invocation', { timeout: 120_000 }, async () => {
  const { home, prod } = await pair();
  const address = allocateDevInstance(home, join(home, 'custom build'));
  const dev = openDevInstance(address.instanceId, home);
  const launcher = join(dev.instanceRoot, macOSLayout.instanceFiles.launcher);
  await mkdir(dirname(launcher));
  execFileSync('xcrun', ['clang', '-std=c17', '-Wall', '-Wextra', '-Werror', join(checkout, 'apps/supervisor/native/launcher.c'), '-o', launcher]);
  const run = (program: string, extra: string[] = []) => spawnSync(launcher, ['--instance=' + dev.instance.instanceId, program, ...extra],
    { env: { HOME: home, PATH: process.env.PATH }, encoding: 'utf8' });
  for (const id of ['first', 'next']) {
    const build = { buildId: id, artifactDigest: (id === 'first' ? 'a' : 'b').repeat(64) };
    const version = join(dev.instanceRoot, macOSLayout.versionDirectory(id, build.artifactDigest));
    await mkdir(join(version, 'runtime/bin'), { recursive: true });
    await mkdir(join(version, 'RawDesk.app/Contents/MacOS'), { recursive: true });
    await writeFile(join(version, 'runtime/bin/node'), '#!/bin/sh\npwd -P\n', { mode: 0o700 });
    await writeFile(join(version, 'RawDesk.app/Contents/MacOS/RawDesk'), '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
    await selectDirectory(dev.instanceRoot, build);
    const started = run('supervisor');
    expect(started.status, started.stderr).toBe(0);
    expect(started.stdout.trim()).toBe(await realpath(version));
    const root = await realpath(dev.instanceRoot);
    expect(run('desktop').stdout.trim().split('\n')).toEqual([
      '--instance=' + dev.instance.instanceId, '--instance-root=' + root]);
    expect(run('desktop', ['--instance-root=' + root]).stdout.trim().split('\n')).toEqual([
      '--instance=' + dev.instance.instanceId, '--instance-root=' + root]);
    expect(run('desktop', ['--instance-root=' + prod.instanceRoot]).stderr).toContain('INSTANCE_MISMATCH');
  }
});

it('prepares managed tools only for the supervisor and removes inherited session settings for every program', async () => {
  const { dev, prod, home } = await pair();
  const tools = join(home, 'tools');
  const foreign = join(prod.instanceRoot, 'wrappers');
  await mkdir(tools);
  await mkdir(foreign);
  await symlink(join(foreign, 'missing-marker-target'), join(foreign, wrapperMarker), directoryLink);
  const inherited = { PATH: [foreign, tools].join(delimiter), RAWDESK_INSTANCE_ID: 'prod',
    RAWDESK_ROOT: prod.instanceRoot, RAWDESK_SESSION_TOKEN: 'foreign-token', MCP_SESSION_TOKEN: 'foreign-token',
    RAWDESK_SUPERVISOR_LOCK_FD: '99', TMPDIR: prod.instanceRoot, LANG: 'C' };
  const query = ['conversation', 'read', '--company=company', '--role=ceo'];
  // No git or gh in PATH yet. Read-only clients must still be launchable.
  const local = await dev.launch('cli', query, undefined, inherited);
  const remote = await dev.launch('cli', query, 'prod', { ...inherited, RAWDESK_INSTANCE_ID: dev.instance.instanceId });
  const desktop = await dev.launch('desktop', [], undefined, inherited);
  for (const client of [local, remote, desktop]) {
    expect(client.env.PATH).toBe(tools);
    expect(client.env.RAWDESK_GIT).toBeUndefined();
    expect(client.env.RAWDESK_GH).toBeUndefined();
    expect(client.env.RAWDESK_SESSION_DIR).toBeUndefined();
  }
  expect(existsSync(dev.wrappers)).toBe(false);
  const toolPath = (name: string) => join(tools, process.platform === 'win32' ? name + '.exe' : name);
  for (const tool of ['git', 'gh']) {
    if (process.platform === 'win32') await copyFile(nativeProgram(), toolPath(tool));
    else await writeFile(toolPath(tool), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  const supervisor = await dev.launch('supervisor', [], undefined, inherited);
  expect(supervisor.env.PATH).toBe([dev.wrappers, tools].join(delimiter));
  expect(supervisor.env.RAWDESK_GIT).toBe(await realpath(toolPath('git')));
  expect(supervisor.env.RAWDESK_GH).toBe(await realpath(toolPath('gh')));
  expect(supervisor.env.RAWDESK_SESSION_DIR).toBe(join(dev.instanceRoot, 'sessions'));
  expect(existsSync(join(dev.wrappers, wrapperMarker))).toBe(true);
  expect(existsSync(join(dev.instanceRoot, 'tmp'))).toBe(false);
  for (const [command, selected] of [[local, dev.instance], [remote, prod], [desktop, dev.instance],
    [supervisor, dev.instance]] as const) {
    expect(command.env).toMatchObject({ HOME: home, RAWDESK_INSTANCE_ID: selected.instanceId, LANG: 'C' });
    for (const field of ['RAWDESK_ROOT', 'RAWDESK_SESSION_TOKEN', 'MCP_SESSION_TOKEN', 'RAWDESK_SUPERVISOR_LOCK_FD', 'TMPDIR']) {
      expect(command.env[field]).toBeUndefined();
    }
    expect(command.file).toBe(join(localInstanceRoot(home, selected.instanceId), platformLayout().instanceFiles.launcher));
  }
  expect(local.args).toEqual(['--instance=dev-fixture', 'cli', ...query]);
  expect(remote.args).toEqual(['--instance=prod', 'cli', ...query]);
  expect(desktop.args).toEqual(['--instance=dev-fixture', 'desktop']);
  expect(supervisor.args).toEqual(['--instance=dev-fixture', 'supervisor']);
  await expect(dev.launch('cli', ['--instance=prod'], undefined, inherited)).rejects.toMatchObject(mismatch);
  await expect(dev.launch('supervisor', [], 'prod', inherited)).rejects.toMatchObject(mismatch);
  expect(() => dev.worktreeHolder(remote.env)).toThrow(thrownMismatch);
  await expect(connectLocal({ instanceId: dev.instance.instanceId, instanceRoot: prod.instanceRoot })).rejects.toMatchObject(mismatch);
});

async function copyEntry(build: string) {
  const app = 'apps/supervisor';
  const src = join(app, 'target/src');
  await cp(join(checkout, src), join(build, src), { recursive: true });
  await cp(join(checkout, app, 'package.json'), join(build, app, 'package.json'));
  await symlink(join(checkout, app, 'node_modules'), join(build, app, 'node_modules'));
  return join(build, src, 'dev-instance.js');
}

macTest('executes the installed launcher with its own target or either explicit prod spelling', { timeout: 30_000 }, async () => {
  const { dev, prod, home } = await pair();
  const instances = dirname(dev.instanceRoot);
  const relocated = join(home, 'instance-data');
  await rename(instances, relocated);
  await symlink(relocated, instances);
  const installed = await copyEntry(join(dev.instanceRoot, 'versions/build'));
  const checkout = await copyEntry(join(dirname(relocated), 'versions/checkout'));
  for (const root of [dev.instanceRoot, prod.instanceRoot]) {
    const file = join(root, macOSLayout.instanceFiles.launcher);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '#!/bin/sh\nprintf "%s\\n" "$0" "$@" "$RAWDESK_INSTANCE_ID" "${RAWDESK_SESSION_TOKEN-unset}"\n',
      { mode: 0o700 });
  }
  const env = { HOME: home, PATH: '', RAWDESK_INSTANCE_ID: 'prod', RAWDESK_SESSION_TOKEN: 'foreign-token' };
  const query = ['conversation', 'read', '--company=company', '--role=ceo'];
  for (const [entry, prefix, id] of [
    [installed, [], dev.instance.instanceId], [installed, ['--instance=prod'], 'prod'],
    [installed, ['--instance', 'prod'], 'prod'], [checkout, [dev.instance.instanceId], dev.instance.instanceId],
  ] as const) {
    const output = execFileSync(process.execPath, [entry, ...prefix, 'cli', ...query], { env, encoding: 'utf8' });
    expect(output.trim().split('\n')).toEqual([join(macOSLayout.instanceRoot(home, id), macOSLayout.instanceFiles.launcher),
      '--instance=' + id, 'cli', ...query, id, 'unset']);
  }
  const missing = spawnSync(process.execPath, [installed, '--instance'], { env, encoding: 'utf8' });
  expect(missing.status).toBe(1);
  expect(missing.stderr).toContain('INSTANCE_MISMATCH');
});

it('rejects missing targets, missing identities, files and aliases with the instance error', async () => {
  const { dev, prod, home } = await pair();
  await expect(dev.connect('other')).rejects.toMatchObject(mismatch);
  expect(() => openDevInstance('absent', home)).toThrow(thrownMismatch);
  expect(() => openDevInstance('DEV-FIXTURE', home)).toThrow(thrownMismatch);
  const alias = localInstanceRoot(home, 'alias');
  await symlink(dev.instanceRoot, alias, directoryLink);
  expect(() => openDevInstance('alias', home)).toThrow(thrownMismatch);
  await rm(join(prod.instanceRoot, 'local-identity.json'));
  await expect(dev.connect('prod')).rejects.toMatchObject(mismatch);
  await rm(prod.instanceRoot, { recursive: true });
  expect(() => dev.target('prod')).toThrow(thrownMismatch);
  await expect(dev.connect('prod')).rejects.toMatchObject(mismatch);
  await expect(dev.launch('cli', [], 'prod')).rejects.toMatchObject(mismatch);
  await writeFile(prod.instanceRoot, 'not a directory');
  await expect(dev.connect('prod')).rejects.toMatchObject(mismatch);
  await rm(join(dev.instanceRoot, 'local-identity.json'));
  await expect(dev.connect()).rejects.toMatchObject(mismatch);
});

it('opens a client for prod without creating the development socket directory', async () => {
  const { dev, home } = await pair();
  const sockets = dev.sockets;
  await rmdir(sockets);
  const reopened = openDevInstance(dev.instance.instanceId, home);
  await reopened.launch('cli', ['runtime', 'status'], 'prod', { PATH: '' });
  expect(existsSync(sockets)).toBe(false);
  expect(reopened.sockets).toBe(sockets);
  expect(existsSync(sockets)).toBe(true);
});

it('forwards candidate selection only to the same instance and canonical directory', async () => {
  const { dev, prod, prodAddress, home } = await pair();
  const alias = join(home, 'alternate-home');
  await symlink(home, alias, directoryLink);
  const company = { ...dev.instance, companyId: 'company' };
  const build = { buildId: 'first', artifactDigest: 'a'.repeat(64) };
  const prepared: Parameters<RuntimeSupervisor['select']>[0] = {
    candidate: { buildId: 'next', artifactDigest: 'b'.repeat(64) }, initiatingRoleId: 'ceo', nextEngineLaunchId: 'next',
    previousWriter: { company, build, engineLaunchId: 'first', writerEpoch: 1 },
    ticket: { company, updateId: 'update', bindingDigest: 'c'.repeat(64),
      target: { kind: 'pullRequestMerge', pullRequest: { repository: 'sample/repo', number: 1 },
        headSha: '1'.repeat(40), targetBranch: 'main', strategy: 'merge' },
      consumption: { actionId: 'merge', approvalId: 'approval', commandId: 'command', decisionId: 'decision',
        consumptionId: 'consumption', consumedAtMs: 1, dispatchState: 'possiblySent' },
      mergeReceipt: { actionId: 'merge', consumptionId: 'consumption', state: 'confirmed',
        evidenceRef: 'remote', resultCommit: '2'.repeat(40) } },
  };
  const unused = (): never => { throw new Error('Unexpected update operation in routing test'); };
  const ports = { activation: { handoff: unused, acquire: unused, activate: unused, readExecution: unused },
    verify: unused, registerWriter: unused, recordRollback: unused, running: unused, activated: unused, prepareRollback: unused,
    probe: unused, notifyFailure: unused };
  const select = vi.spyOn(RuntimeSupervisor.prototype, 'select').mockResolvedValue({ instance: dev.instance, stage: 'healthy' });
  try {
    const other = new RuntimeSupervisor(prod.instanceRoot, prodAddress, ports);
    expect(() => dev.selectCandidate(other, prepared)).toThrow(thrownMismatch);
    const wrongRoot = join(home, dev.instance.instanceId);
    const misplaced = new RuntimeSupervisor(wrongRoot, dev.instance, ports);
    expect(() => dev.selectCandidate(misplaced, prepared)).toThrow(thrownMismatch);
    await writeFile(wrongRoot, 'not a directory');
    expect(() => dev.selectCandidate(misplaced, prepared)).toThrow(thrownMismatch);
    expect(select).not.toHaveBeenCalled();

    const own = new RuntimeSupervisor(join(alias, relative(home, dev.instanceRoot)), dev.instance, ports);
    await dev.selectCandidate(own, prepared);
    expect(select).toHaveBeenCalledExactlyOnceWith(prepared);
  } finally { select.mockRestore(); }
});

it('passes only the executing dev instance’s registered trees to the stop operation', async () => {
  const { dev, prod, prodAddress } = await pair();
  const tree = { treeId: 'worker', launchId: 'launch', treeGeneration: 1 };
  const entry: InventoryEntry = { tree, execution: dev.instance, controller: dev.instance,
    executableDigest: 'a'.repeat(64), bootId: 'boot', controlSocket: localIpcPath(join(dev.sockets, tree.launchId), 'control.sock') };
  const other = { ...entry, execution: prodAddress, controlSocket: localIpcPath(join(socketDirectory(prod), tree.launchId), 'control.sock') };
  await saveEntry(prod.instanceRoot, other, true);
  await saveEntry(dev.instanceRoot, entry, true);
  await saveEntry(dev.instanceRoot, { ...other, tree: { ...tree, launchId: 'foreign' } }, true);
  const stopped: InventoryEntry[] = [];
  const attach = (owned: InventoryEntry) => ({ execution: owned.execution, tree: owned.tree,
    async stopAndWait() { stopped.push(owned); } });
  await expect(dev.stopTrees(async () => attach(other))).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  await dev.stopTrees(async owned => attach(owned));
  expect(stopped).toEqual([entry]);
});

async function stopFixture() {
  const home = await mkdtemp(join(tmpdir(), 'development-stop-'));
  cleanup.push(home);
  const dev = openDevInstance(allocateDevInstance(home).instanceId, home);
  cleanup.push(dev.sockets);
  const candidate = join(dev.instanceRoot, 'versions', 'candidate');
  await mkdir(join(candidate, 'bin'), { recursive: true });
  execFileSync('/usr/bin/xcrun', ['clang', '-std=c17', join(checkout, 'packages/process-platform/native/macos/process-identity.c'),
    '-lproc', '-o', join(candidate, 'bin', 'process-identity')]);
  await symlink(candidate, dev.current);
  // macOS sandbox tests can sample real processes but cannot query the boot sysctls.
  const bootId = 'd74bff14-c5fa-4563-b8f3-8ebfe9e2ad70';
  const boot = join(home, 'boot.cjs');
  await writeFile(boot, `
    const cp = require('node:child_process'), exec = cp.execFileSync;
    cp.execFileSync = (file, args, ...rest) => {
      if (file === '/usr/sbin/sysctl' && args?.length === 2 && args[0] === '-n') {
        if (args[1] === 'kern.bootsessionuuid') return '${bootId}';
        if (args[1] === 'kern.boottime') return '{ sec = 1700000000, usec = 0 }';
      }
      return exec(file, args, ...rest);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const execArgv = ['--require', boot];
  const entry = join(checkout, 'apps/supervisor/target/src/dev-instance.js');
  const env = testEnvironment({ HOME: home });
  const stop = () => promisify(execFile)(process.execPath, [...execArgv, entry, dev.instance.instanceId, 'stop'],
    { env, timeout: 25_000 });
  return { dev, home, candidate, bootId, execArgv, entry, env, stop };
}

macTest('waits for the selected guardian to exit before stop returns, even with an empty tree inventory', { timeout: 15_000 }, async () => {
  const { dev, home, candidate, bootId, execArgv, entry, env, stop } = await stopFixture();
  const fixture = join(home, 'delayed-guardian.mjs');
  await writeFile(fixture, `
    import { openDevInstance } from ${JSON.stringify(entry)};
    const dev = openDevInstance(${JSON.stringify(dev.instance.instanceId)}, ${JSON.stringify(home)});
    const server = await dev.serveStop(async () => {}, () => {
      void server.close().then(() => {
        process.send('draining');
        setTimeout(() => process.exit(0), 650);
      });
    });
    process.send('ready');
  `);
  const guardian = fork(fixture, { cwd: candidate, detached: true, execArgv, env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = once(guardian, 'close');
  try {
    const ready = await Promise.race([once(guardian, 'message'), closed.then(([code]) => {
      throw new Error('Guardian exited before serving stop: ' + code);
    })]);
    expect(ready[0]).toBe('ready');
    const before = await readProcessSnapshot(dev.current);
    const identity = before.get(guardian.pid!)!;
    expect(identity.processGroupId).toBe(guardian.pid);
    const marks = join(dev.instanceRoot, 'dev-service-processes');
    const legacy = ['supervisor', identity.pid, identity.processGroupId, identity.startedAtUnixMicros].join('.');
    // Stop must still wait for a guardian registered by an earlier version on this boot.
    expect(await readFile(join(marks, legacy), 'utf8')).toBe(bootId);
    await writeFile(join(marks, legacy), '');
    const peer = before.get(process.pid)!;
    const offline = once(guardian, 'message');
    async function checkStop() {
      await stop();
      const after = await readProcessSnapshot(dev.current);
      expect(after.has(identity.pid)).toBe(false);
      expect(after.get(peer.pid)).toMatchObject({ pid: peer.pid, processGroupId: peer.processGroupId,
        startedAtUnixMicros: peer.startedAtUnixMicros });
    }
    await Promise.all([checkStop(), offline.then(([state]) => {
      expect(state).toBe('draining');
      return checkStop();
    })]);
  } finally { guardian.kill('SIGKILL'); await closed; }
});

macTest('stops successfully with reused inventory PIDs and preserves the unrelated processes', { timeout: 15_000 }, async () => {
  const { dev, bootId, stop } = await stopFixture();
  const children = [0, 1].map(() => spawn('/bin/sleep', ['60'], { detached: true, stdio: 'ignore' }));
  const closed = children.map(child => once(child, 'close'));
  try {
    const before = await readProcessSnapshot(dev.current);
    const proxy = before.get(children[0]!.pid!)!;
    const agent = before.get(children[1]!.pid!)!;
    expect(proxy.processGroupId).toBe(proxy.pid);
    expect(agent.processGroupId).toBe(agent.pid);
    const tree = { treeId: 'old', launchId: 'old', treeGeneration: 1 };
    const oldProxy = { ...proxy, startedAtUnixMicros: proxy.startedAtUnixMicros - 1 };
    await saveEntry(dev.instanceRoot, { tree, execution: dev.instance, controller: dev.instance, bootId,
      executableDigest: 'a'.repeat(64), controlSocket: join(dev.sockets, tree.launchId, 'control.sock'),
      proxy: oldProxy, agent: { ...agent, startedAtUnixMicros: agent.startedAtUnixMicros - 1 } }, true);
    const hosts = join(dev.instanceRoot, 'dev-driver-hosts');
    await mkdir(hosts);
    const file = join(hosts, oldProxy.pid + '-' + oldProxy.startedAtUnixMicros + '.json');
    const registration = JSON.stringify({ instance: dev.instance, bootId, host: oldProxy });
    await writeFile(file, registration);
    await stop();
    expect(await readdir(hosts)).toEqual([]);

    const marks = join(dev.instanceRoot, 'dev-service-processes');
    await mkdir(marks);
    // Even an exact live identity on a different boot must be discarded without waiting.
    const mark = [proxy.pid, proxy.processGroupId, proxy.startedAtUnixMicros].join('.');
    for (const service of ['supervisor', 'keyagent']) await writeFile(join(marks, service + '.' + mark), 'other-boot');
    await writeFile(file, registration);
    await writeFile(join(hosts, 'invalid.json'), JSON.stringify({ instance: dev.instance, bootId, host: { ...oldProxy, pid: 0 } }));
    await expect(stop()).rejects.toThrow(/INSTANCE_MISMATCH/);
    expect(await readdir(marks)).toEqual([]);
    expect(await readdir(hosts)).toEqual(['invalid.json']);
    const after = await readProcessSnapshot(dev.current);
    for (const child of [proxy, agent]) expect(after.get(child.pid)).toEqual(child);
  } finally {
    for (const child of children) child.kill('SIGKILL');
    await Promise.all(closed);
  }
});

it('finishes independent tree stops and returns each failed launch', async () => {
  const { dev } = await pair();
  for (const launchId of ['bad-a', 'bad-b', 'live']) {
    await saveEntry(dev.instanceRoot, { tree: { treeId: launchId, launchId, treeGeneration: 1 }, execution: dev.instance,
      controller: dev.instance, bootId: 'boot', executableDigest: 'a'.repeat(64),
      controlSocket: localIpcPath(join(dev.sockets, launchId), 'control.sock') }, true);
  }
  const finished: string[] = [];
  const stopping = dev.stopTrees(async entry => ({ execution: dev.instance, tree: entry.tree,
    async stopAndWait() {
      if (entry.tree.launchId !== 'live') throw new Error(entry.tree.launchId);
      finished.push(entry.tree.launchId);
    } }));
  await expect(stopping).rejects.toSatisfy((err: AggregateError) =>
    err instanceof AggregateError && err.errors.map(e => e.message).sort().join(',') === 'bad-a,bad-b');
  expect(finished).toEqual(['live']);
});
