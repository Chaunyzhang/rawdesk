import { existsSync } from 'node:fs';
import { copyFile, mkdir, readFile, realpath, rm, rmdir, symlink, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { delimiter, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { macOSLayout, platformLayout } from '@rawdesk/contracts/base';
import { connectLocal, connectSupervisor, listenLocal, localInstanceRoot, socketDirectory } from '@rawdesk/device-transport/local';
import { wrapperMarker } from '@rawdesk/system-integrations/git/resolve';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { allocateDevInstance, devCandidateFile, openDevInstance, requestedDevCandidate } from '../../src/dev-instance.js';
import { launchAgent } from '../../src/launchd.js';
import { RuntimeSupervisor } from '../../src/runtime/rollback.js';
import { directoryLink, installCleanupHook, instancePair, mismatch, thrownMismatch, trackCleanup } from './instance-fixture.js';

const macTest = it.runIf(process.platform === 'darwin');

installCleanupHook(() => vi.unstubAllEnvs());
const pair = () => instancePair((k, v) => vi.stubEnv(k, v));
const thrownMismatchMatcher = expect.objectContaining({ error: expect.objectContaining(thrownMismatch.error) });

it('keeps identically named objects on their instance and preserves an allocated ID on reopen', async () => {
  const { dev, prod, prodAddress, home } = await pair();
  const fresh = allocateDevInstance(home);
  const reopened = openDevInstance(fresh.instanceId, home);
  trackCleanup(reopened.sockets);
  expect(fresh).toEqual(reopened.instance);
  expect(fresh.instanceId).not.toBe(dev.instance.instanceId);
  expect(dev.instance.deviceId).toBe(fresh.deviceId);
  const insideDev = (p: string) => {
    const rel = relative(dev.instanceRoot, p);
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  };
  const instanceDirs = [dev.userData, dev.logs, dev.current, dev.backups, dev.sessionDirectory('owner/ceo')];
  expect(new Set(instanceDirs).size).toBe(instanceDirs.length);
  for (const dir of instanceDirs) expect(insideDev(dir)).toBe(true);
  expect(insideDev(dev.database('world'))).toBe(true);
  expect(dev.database('world')).not.toBe(join(prod.instanceRoot, relative(dev.instanceRoot, dev.database('world'))));
  expect(dev.database('world') + '-wal').not.toBe(join(prod.instanceRoot, relative(dev.instanceRoot, dev.database('world') + '-wal')));
  expect(dev.service).toContain(dev.instance.instanceId);
  expect(dev.ownerKeyTag('control')).not.toBe(dev.buildKeyTag);
  expect(dev.sockets).not.toBe(socketDirectory(prod));
  expect(dev.loopback).toEqual({ host: '127.0.0.1', port: 0 });
  await dev.recordSessionEndpoint(dev.instance, 'owner/ceo', 51234);
  await expect(dev.recordSessionEndpoint(prodAddress, 'owner/ceo', 51235))
    .rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  const endpoint = await readFile(join(dev.sessionDirectory('owner/ceo'), 'endpoint.json'), 'utf8');
  expect(JSON.parse(endpoint)).toEqual({ ...dev.instance, host: '127.0.0.1', port: 51234 });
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
  await dev.requestCandidate('world', 'confirmed-merge');
  expect(requestedDevCandidate(root, instanceId)).toEqual({ instanceId, worldId: 'world', reference: 'confirmed-merge' });
  expect(existsSync(join(prod.instanceRoot, devCandidateFile))).toBe(false);
  expect(() => requestedDevCandidate(root, 'prod')).toThrow(thrownMismatchMatcher);

  trackCleanup(dev.sockets);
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

it('prepares managed tools only for the supervisor and removes inherited session settings for every program', async () => {
  const { dev, prod, home } = await pair();
  const tools = join(home, 'tools');
  const foreign = join(prod.instanceRoot, 'wrappers');
  await mkdir(tools);
  await mkdir(foreign);
  await symlink(join(foreign, 'missing-marker-target'), join(foreign, wrapperMarker), directoryLink);
  const inherited = { PATH: [foreign, tools].join(delimiter), CODEX_HOME: join(home, 'codex-account'), RAWDESK_INSTANCE_ID: 'prod',
    RAWDESK_ROOT: prod.instanceRoot, RAWDESK_SESSION_TOKEN: 'foreign-token', MCP_SESSION_TOKEN: 'foreign-token',
    RAWDESK_SUPERVISOR_LOCK_FD: '99', TMPDIR: prod.instanceRoot, LANG: 'C' };
  const query = ['conversation', 'read', '--world=world', '--role=ceo'];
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
  expect(supervisor.env.CODEX_HOME).toBe(inherited.CODEX_HOME);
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
  expect(() => dev.worktreeHolder(remote.env)).toThrow(thrownMismatchMatcher);
  await expect(connectLocal({ instanceId: dev.instance.instanceId, instanceRoot: prod.instanceRoot })).rejects.toMatchObject(mismatch);
});

it('rejects missing targets, missing identities, files and aliases with the instance error', async () => {
  const { dev, prod, home } = await pair();
  await expect(dev.connect('other')).rejects.toMatchObject(mismatch);
  expect(() => openDevInstance('absent', home)).toThrow(thrownMismatchMatcher);
  expect(() => openDevInstance('DEV-FIXTURE', home)).toThrow(thrownMismatchMatcher);
  const alias = localInstanceRoot(home, 'alias');
  await symlink(dev.instanceRoot, alias, directoryLink);
  expect(() => openDevInstance('alias', home)).toThrow(thrownMismatchMatcher);
  await rm(join(prod.instanceRoot, 'local-identity.json'));
  await expect(dev.connect('prod')).rejects.toMatchObject(mismatch);
  await rm(prod.instanceRoot, { recursive: true });
  expect(() => dev.target('prod')).toThrow(thrownMismatchMatcher);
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
  const world = { ...dev.instance, worldId: 'world' };
  const build = { buildId: 'first', artifactDigest: 'a'.repeat(64) };
  const prepared: Parameters<RuntimeSupervisor['select']>[0] = {
    candidate: { buildId: 'next', artifactDigest: 'b'.repeat(64) }, initiatingRoleId: 'ceo', nextEngineLaunchId: 'next',
    previousWriter: { world, build, engineLaunchId: 'first', writerEpoch: 1 },
    ticket: { world, updateId: 'update', bindingDigest: 'c'.repeat(64),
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
    expect(() => dev.selectCandidate(other, prepared)).toThrow(thrownMismatchMatcher);
    const wrongRoot = join(home, dev.instance.instanceId);
    const misplaced = new RuntimeSupervisor(wrongRoot, dev.instance, ports);
    expect(() => dev.selectCandidate(misplaced, prepared)).toThrow(thrownMismatchMatcher);
    await writeFile(wrongRoot, 'not a directory');
    expect(() => dev.selectCandidate(misplaced, prepared)).toThrow(thrownMismatchMatcher);
    expect(select).not.toHaveBeenCalled();

    const own = new RuntimeSupervisor(join(alias, relative(home, dev.instanceRoot)), dev.instance, ports);
    await dev.selectCandidate(own, prepared);
    expect(select).toHaveBeenCalledExactlyOnceWith(prepared);
  } finally { select.mockRestore(); }
});
