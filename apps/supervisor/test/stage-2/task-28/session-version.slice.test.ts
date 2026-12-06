import { cachedProgram, proxyName } from '../../stage-3/slice-7/approval-programs.js';
import { execFile, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import type { StreamPosition, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { TreeRef } from '@rawdesk/contracts/tree';
import { nativeProgram, readProcessSnapshot } from '@rawdesk/process-platform/process-identity';
import { hostSystemEnvironment } from '../../../src/host-platform.js';
import { HostPool } from '../../../src/host-pool.js';
import { readLaunch, saveEntry } from '../../../src/inventory.js';
import { versionDirectory } from '../../../src/runtime/launcher.js';
import { checkpointBoundary, inspectSessionProgram, sessionVersions } from '../../../src/runtime/session-version.js';

const execute = promisify(execFile);
type Ports = Parameters<typeof sessionVersions>[3];
type Running = Parameters<ReturnType<typeof sessionVersions>['probe']>[1];
type Claim = Parameters<ReturnType<typeof sessionVersions>['restore']>[0]['claim'];
const device = { deviceId: 'device', instanceId: 'test' };
const role = { ...device, companyId: 'company', roleId: 'role' };
const tree = (id: string): TreeRef => ({ treeId: id, launchId: id, treeGeneration: 1 });
const positions: StreamPosition[] = [{ stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: 14, gaps: [] }];
const target: VendorRoundRef = { round: { role, roundId: 'round', attemptId: 'attempt', sessionId: 'seat', occupancyGeneration: 1 },
  vendorSessionId: 'original-native', vendorConnectionGeneration: 1 };
const room = { bytes: 100, threads: 100, processes: 100, fileDescriptors: 100 };
type Hello = { pid: number; vendorSessionId: string; program: Running['version']['executable']; actualHostBuild: string;
  actualDriverVersion: string; autoUpdateDisabled: string };

type Children = Map<string, { peer: ChildProcess; exited: Promise<unknown>; hello?: Hello | undefined }>;

async function withPrograms(run: (f: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'rd28-'));
  const children: Children = new Map();
  try {
    await run(await setup(root, children));
  } finally {
    for (const { peer, exited } of children.values()) {
      if (peer.connected) peer.disconnect();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
}

async function setup(root: string, children: Children) {
  const instance = join(root, 'instances', device.instanceId);
  await mkdir(join(root, 'bin'), { recursive: true });
  await copyFile(nativeProgram(), nativeProgram(root));
  const checkout = fileURLToPath(new URL('../../../../../', import.meta.url));
  if (process.platform === 'darwin') {
    await copyFile(cachedProgram(checkout, 'process-identity'), join(root, 'bin/process-identity'));
  } else {
    await copyFile(join(checkout, 'apps/tree-proxy/target/release', proxyName), join(root, 'bin', proxyName));
  }
  const sample = () => readProcessSnapshot(root);
  const pool = new HostPool({ instanceRoot: instance, versionRoot: root, execution: device, processes: sample, bootId: 'fixture-boot' }, {
    hostSessions: () => 2, measure: async () => ({ available: room, idleTree: { bytes: 1, threads: 1, processes: 1, fileDescriptors: 1 }, openRound: { ...room, bytes: 0, threads: 0, processes: 0, fileDescriptors: 0 } }),
  });
  const account = { accountRef: 'original-account', version: 1, registration: { execution: device, driverId: 'fixture',
    configRef: 'test-config', authMode: 'subscription' as const } };
  const source = await readFile(new URL('./vendor.cjs', import.meta.url), 'utf8');
  const version: Ports['version'] = async (path, env) => (await execute(process.execPath, [path, '--version'], { env: { ...hostSystemEnvironment(), ...env }, windowsHide: true })).stdout;
  async function install(n: number) {
    const build = { buildId: 'build-' + n, artifactDigest: String(n).repeat(64) };
    const dir = join(instance, versionDirectory(build));
    await mkdir(dir, { recursive: true });
    const program = join(dir, 'vendor.cjs');
    await writeFile(program, '#!' + process.execPath + '\n' + source.replace('FIXTURE_VERSION', String(n)), { mode: 0o700 });
    return { build, driverVersion: 'sdk-' + n, executable: await inspectSessionProgram(program, version, {}) };
  }
  const v1 = await install(1);
  const v2 = await install(2);
  await writeFile(join(root, 'native-session'), target.vendorSessionId);
  async function launch(ref: TreeRef, v: typeof v1, vendorSessionId: string, env: NodeJS.ProcessEnv, hostProgram = v.executable.path) {
    const allocation = await pool.reserve({ tree: ref, account, compatibilityVersion: v.driverVersion });
    const peer = fork(hostProgram, ['--host', root, vendorSessionId, v.executable.path], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env: { ...hostSystemEnvironment(), ...env }, execArgv: [] });
    const live = { peer, exited: once(peer, 'exit'), hello: undefined as Hello | undefined };
    children.set(ref.launchId, live);
    const [hello] = await once(peer, 'message') as [Hello];
    live.hello = hello;
    const procs = await sample();
    const proxy = procs.get(peer.pid!)!;
    const agent = procs.get(hello.pid)!;
    expect(agent.parentPid).toBe(proxy.pid);
    await saveEntry(instance, { tree: ref, execution: device, controller: device, controlSocket: 'fixture', bootId: 'fixture-boot',
      executableDigest: v.executable.digest, proxy, agent }, true);
    return { session: { tree: ref, driverLaunchId: allocation.hostLaunchId!, vendorInstanceId: 'cli-' + hello.pid }, agent, hello };
  }
  const old = await launch(tree('old'), v1, target.vendorSessionId, { DISABLE_AUTOUPDATER: '1' });
  const runtime = { execution: device, driverId: 'fixture', accountRef: account.accountRef, accountConfigVersion: '1',
    platform: process.platform, authMode: 'subscription' as const, configurationDigest: 'config',
    actualHostBuild: old.hello.actualHostBuild, actualDriverVersion: old.hello.actualDriverVersion,
    actualExecutableVersion: old.hello.program.version };
  const original: Running = { session: old.session, generation: 1, version: v1, runtime, vendorSessionId: old.hello.vendorSessionId,
    bootId: 'fixture-boot', agent: old.agent };
  async function send(ref: TreeRef, letter: string) {
    const { peer } = children.get(ref.launchId)!;
    const result = once(peer, 'message');
    peer.send({ kind: 'input', letter });
    expect((await result)[0]).toMatchObject({ consumed: letter });
  }
  await send(old.session.tree, 'first');
  const checkpoint = { tree: old.session.tree, vendorSessionId: target.vendorSessionId, vendorConnectionGeneration: 1,
    contiguousThrough: 14, partialLine: '', reports: [] };
  const state = { blocked: true, starts: 0 };
  const ports: Ports = {
    version, sessionEnvironment: () => ({ DISABLE_AUTOUPDATER: '1' }), bootId: async () => 'fixture-boot',
    verify: async build => realpath(join(instance, versionDirectory(build))),
    async inspect() {
      return { checkpoint, positions, resources: [], resume: { state: 'supported', sourceRef: 'fixture/resume' },
        runtime, loadedProgram: old.hello.program };
    },
    async probe(context, v) {
      expect(context.versionRoot).toBe(join(instance, versionDirectory(v.build)));
      expect(context.executable).toEqual(v.executable);
      return { compatible: true, sourceRef: 'version/' + v.build.buildId, actualHostBuild: v.build.buildId,
        actualDriverVersion: v.driverVersion, actualExecutableVersion: context.executable.version };
    },
    async seal(request) {
      const resources = state.blocked ? [{ kind: 'approval' as const, requestId: 'in-flight', sourceRef: 'vendor/call', target, state: 'live' as const }] : [];
      const status = checkpointBoundary(checkpoint, old.session, target, request.positions, resources);
      return status.state === 'active' ? { state: 'sealed', status, sourceRef: 'checkpoint/14' } :
        { state: 'blocked', blockers: status.blockers, reason: 'in-flight' };
    },
    async connect(context, request) {
      expect(request.vendorSessionId).toBe(target.vendorSessionId);
      expect(request.runtime.accountRef).toBe(account.accountRef);
      const hostVersion = context.versionRoot === join(instance, versionDirectory(v1.build)) ? v1 : v2;
      const selected = { ...hostVersion, executable: context.executable };
      let hello: Hello;
      if (!request.reattach) {
        state.starts++;
        hello = (await launch(request.tree, selected, request.vendorSessionId!, context.environment, hostVersion.executable.path)).hello;
      } else {
        const { peer } = children.get(request.tree.launchId)!;
        const reply = once(peer, 'message');
        peer.send({ kind: 'identify' });
        [hello] = await reply as [Hello];
      }
      const allocation = await pool.read(request.tree.launchId);
      return { state: 'connected', handshake: { session: { tree: request.tree, driverLaunchId: allocation!.hostLaunchId!,
        vendorInstanceId: 'cli-' + hello.pid }, generation: request.generation, vendorSessionId: hello.vendorSessionId,
        loadedProgram: hello.program, positions: request.positions, runtime: { ...runtime, actualHostBuild: hello.actualHostBuild,
          actualDriverVersion: hello.actualDriverVersion, actualExecutableVersion: hello.program.version } } };
    },
  };
  const supervisor = () => sessionVersions(instance, root, pool, ports, sample, async (_root, entry) => {
    const { peer, exited } = children.get(entry.tree.launchId)!;
    peer.send({ kind: 'detach' });
    await exited;
  });
  const request = { handoffId: 'switch', original, target, positions };
  const claim: Claim = { tree: tree('new'), version: v2, destination: 'candidate', sessionId: target.round.sessionId };

  async function release() {
    state.blocked = false;
    expect((await supervisor().release(request)).state).toBe('released');
  }
  return { instance, root, old, original, v1, v2, account, sample, pool, ports, supervisor, send, children, request, claim, state, release };
}

it('replays an attested live writer after disk replacement and consumes the two original inputs once', async () => {
  await withPrograms(async ({ instance, root, old, original, v1, v2, sample, pool, supervisor, send, children, request, claim, state }) => {
    expect(await supervisor().observe(original, target)).toMatchObject({ status: { session: old.session, target, positions },
      loadedProgram: v1.executable, runtime: { actualExecutableVersion: 'vendor-1' } });
    expect(await supervisor().probe(v2, original)).toMatchObject({ compatible: true });
    expect(await supervisor().release(request)).toMatchObject({ state: 'blocked', blockers: [{ requestId: 'in-flight' }] });
    await expect(supervisor().restore({ ...request, claim })).rejects.toThrow('No confirmed release');
    expect((await sample()).has(old.agent.pid)).toBe(true);
    state.blocked = false;
    expect(await supervisor().release(request)).toMatchObject({ state: 'released' });
    expect((await supervisor().release(request)).state).toBe('released');
    await expect(supervisor().release({ ...request, handoffId: 'conflicting-handoff' })).rejects.toThrow('Another handoff');
    expect((await pool.read('old'))?.state).toBe('released');
    const [a, b] = await Promise.all([supervisor().restore({ ...request, claim }), supervisor().restore({ ...request, claim })]);
    expect(a).toMatchObject({ state: 'restored', connection: { version: v2, vendorSessionId: target.vendorSessionId, generation: 2,
      runtime: { actualHostBuild: 'build-2', actualDriverVersion: 'sdk-2', actualExecutableVersion: 'vendor-2' } } });
    expect(b).toEqual(a);
    expect(state.starts).toBe(1);
    await expect(supervisor().restore({ ...request, claim: { ...claim, tree: tree('racer') } })).rejects.toThrow('Another launch');
    expect((await readLaunch(instance, 'new'))?.agent?.pid).not.toBe(old.agent.pid);
    await send(claim.tree, 'next-letter');
    expect((await readFile(join(root, 'effects'), 'utf8')).trim().split('\n').map(s => JSON.parse(s))).toEqual([
      ['1', target.vendorSessionId, 'first'], ['2', target.vendorSessionId, 'next-letter'],
    ]);
    // The installed path is now different while the candidate is still live.
    await writeFile(v2.executable.path, await readFile(v1.executable.path));
    expect(await supervisor().probe(v2, original)).toMatchObject({ compatible: false });
    expect(await supervisor().restore({ ...request, claim })).toEqual(a);
    expect(state.starts).toBe(1);
    expect(children.get('new')!.hello!.program.version).toBe('vendor-2');
  });
}, 30_000);


it.each(['before-spawn', 'proxy-only', 'proxy-exited'] as const)('releases a failed %s reservation and returns the native writer to the previous version', async stage => {
  await withPrograms(async ({ instance, account, pool, sample, ports, supervisor, release, request, claim, v1, children }) => {
    await release();
    const connect = ports.connect;
    ports.connect = async (context, candidate) => {
      const allocation = await pool.reserve({ tree: candidate.tree, account, compatibilityVersion: claim.version.driverVersion });
      const base = { tree: candidate.tree, controller: device, execution: device, bootId: 'fixture-boot',
        executableDigest: context.executable.digest, controlSocket: 'fixture' };
      await saveEntry(instance, base, true);
      if (stage === 'before-spawn') return { state: 'failed', reason: 'unavailable', sourceRef: 'spawn/refused' };
      // A real proxy is alive before the CLI challenge supplies an agent identity.
      const peer = fork(context.executable.path, ['--proxy-only'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] });
      children.set(candidate.tree.launchId, { peer, exited: once(peer, 'exit') });
      await once(peer, 'message');
      const proxy = (await sample()).get(peer.pid!)!;
      await saveEntry(instance, { ...base, proxy }, false);
      if (stage === 'proxy-exited') {
        peer.send({ kind: 'detach' });
        await children.get(candidate.tree.launchId)!.exited;
        return { state: 'failed', reason: 'incompatible', sourceRef: 'proxy/exited' };
      }
      return { state: 'failed', reason: 'missingSession', sourceRef: 'vendor/missing', relinquished: {
        tree: candidate.tree, driverLaunchId: allocation.hostLaunchId!, vendorInstanceId: 'failed-start' } };
    };
    const failed = await supervisor().restore({ ...request, claim });
    expect(failed.state).toBe('vacant');
    expect((await readLaunch(instance, claim.tree.launchId))?.agent).toBeUndefined();
    expect((await pool.read(claim.tree.launchId))?.state).toBe('released');
    ports.connect = connect;
    const previous: Claim = { ...claim, tree: tree('previous'), version: v1, destination: 'previous' };
    expect(await supervisor().restore({ ...request, claim: previous })).toMatchObject({ state: 'restored',
      connection: { version: v1, vendorSessionId: target.vendorSessionId } });
    expect(await supervisor().restore({ ...request, claim })).toEqual(failed);
  });
}, 30_000);

it('holds a candidate claim when its proxy exited before the agent identity was recorded', async () => {
  await withPrograms(async ({ instance, account, pool, sample, ports, supervisor, release, request, claim, v1, v2, children }) => {
    await release();
    ports.connect = async (context, candidate) => {
      await pool.reserve({ tree: candidate.tree, account, compatibilityVersion: claim.version.driverVersion });
      const base = { tree: candidate.tree, controller: device, execution: device, bootId: 'fixture-boot',
        executableDigest: context.executable.digest, controlSocket: 'fixture' };
      await saveEntry(instance, base, true);
      const peer = fork(context.executable.path, ['--proxy-only'], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], execArgv: [] });
      children.set(candidate.tree.launchId, { peer, exited: once(peer, 'exit') });
      await once(peer, 'message');
      await saveEntry(instance, { ...base, proxy: (await sample()).get(peer.pid!)! }, false);
      peer.send({ kind: 'detach' });
      await children.get(candidate.tree.launchId)!.exited;
      return { state: 'unconfirmed', reason: 'agentIdentityMissing' };
    };
    expect((await supervisor().restore({ ...request, claim })).state).toBe('unconfirmed');
    await writeFile(v2.executable.path, await readFile(v1.executable.path));
    expect((await supervisor().restore({ ...request, claim })).state).toBe('unconfirmed');
    await expect(supervisor().restore({ ...request, claim: { ...claim, tree: tree('previous'), version: v1, destination: 'previous' } }))
      .rejects.toThrow('Another launch holds');
    expect((await pool.read(claim.tree.launchId))?.state).not.toBe('released');
  });
}, 30_000);

it('accepts a new vendor program with the same pooled driver host and a new verified agent', async () => {
  await withPrograms(async ({ account, pool, supervisor, release, request, claim, old, v1 }) => {
    const peer = await pool.reserve({ tree: tree('other-session'), account, compatibilityVersion: v1.driverVersion });
    expect(peer.hostLaunchId).toBe(old.session.driverLaunchId);
    await release();
    const sameHost = { ...v1, executable: claim.version.executable };
    const result = await supervisor().restore({ ...request, claim: { ...claim, version: sameHost } });
    expect(result).toMatchObject({ state: 'restored', connection: { session: { driverLaunchId: old.session.driverLaunchId },
      version: sameHost, runtime: { actualHostBuild: 'build-1', actualDriverVersion: 'sdk-1', actualExecutableVersion: 'vendor-2' } } });
    if (result.state === 'restored') expect(result.connection.agent.pid).not.toBe(old.agent.pid);
  });
}, 30_000);

it('rejects a binary replaced during startup before any serving receipt has been saved', async () => {
  await withPrograms(async ({ ports, supervisor, release, request, claim, v1, v2, state }) => {
    await release();
    const connect = ports.connect;
    ports.connect = async (...args) => {
      const result = await connect(...args);
      await writeFile(v2.executable.path, await readFile(v1.executable.path));
      return result;
    };
    expect(await supervisor().restore({ ...request, claim })).toMatchObject({ state: 'unconfirmed', reason: 'runtimeMismatch' });
    expect((await supervisor().restore({ ...request, claim })).state).toBe('unconfirmed');
    expect(state.starts).toBe(1);
  });
}, 30_000);

it.each([true, false])('passes only the optional environment declared for the selected version (declared=%s)', async declared => {
  await withPrograms(async ({ ports, supervisor, release, request, claim, v2, children }) => {
    if (declared) ports.sessionEnvironment = (runtime, version) => {
      expect(runtime.driverId).toBe('fixture');
      expect(version).toEqual(v2);
      return { DISABLE_AUTOUPDATER: 'from-driver' };
    };
    else delete ports.sessionEnvironment;
    await release();
    expect((await supervisor().restore({ ...request, claim })).state).toBe('restored');
    expect(children.get('new')?.hello?.autoUpdateDisabled).toBe(declared ? 'from-driver' : undefined);
  });
}, 30_000);


it('accepts a native round ID learned at detach and fences a conflicting release or resume', async () => {
  await withPrograms(async ({ ports, supervisor, request, claim, state }) => {
    state.blocked = false;
    const seal = ports.seal;
    const target = { ...request.target, vendorRoundId: 'at-detach' };
    ports.seal = async r => {
      const sealed = await seal(r);
      return sealed.state === 'sealed' ? { ...sealed, status: { ...sealed.status, target } } : sealed;
    };
    expect((await supervisor().release(request)).state).toBe('released');
    const conflicting = { ...request, target: { ...target, vendorRoundId: 'other' } };
    await expect(supervisor().release(conflicting)).rejects.toThrow();
    await expect(supervisor().restore({ ...conflicting, claim })).rejects.toThrow();
    expect((await supervisor().restore({ ...request, target, claim })).state).toBe('restored');
  });
}, 30_000);
