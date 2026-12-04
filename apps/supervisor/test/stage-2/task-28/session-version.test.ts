import { execFile, fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import type { StreamPosition, VendorRoundRef } from '@rawdesk/contracts/driver';
import type { TreeRef } from '@rawdesk/contracts/tree';
import { readProcessSnapshot } from '@rawdesk/process-platform/darwin/process-identity';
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

it('hands the native writer between two installed programs, verifies the live versions and only consumes the two real inputs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd28-'));
  const children = new Map<string, { peer: ChildProcess; exited: Promise<unknown>; hello: Hello | undefined }>();
  try {
    const instance = join(root, 'instances', device.instanceId);
    await mkdir(join(root, 'bin'), { recursive: true });
    const sampler = fileURLToPath(new URL('../../../../../packages/process-platform/native/macos/process-identity.c', import.meta.url));
    await execute('/usr/bin/xcrun', ['clang', '-std=c17', sampler, '-lproc', '-o', join(root, 'bin', 'process-identity')]);
    const sample = () => readProcessSnapshot(root);
    const pool = new HostPool({ instanceRoot: instance, versionRoot: root, execution: device, processes: sample, bootId: 'fixture-boot' }, {
      hostSessions: () => 2, measure: async () => ({ available: room, idleTree: room, openRound: { ...room, bytes: 0, threads: 0, processes: 0, fileDescriptors: 0 } }),
    });
    const account = { accountRef: 'original-account', version: 1, registration: { execution: device, driverId: 'claude',
      configRef: 'test-config', authMode: 'subscription' as const } };
    const source = await readFile(new URL('./vendor.cjs', import.meta.url), 'utf8');
    const version: Ports['version'] = async (path, env) => (await execute(path, ['--version'], { env })).stdout;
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
    async function launch(ref: TreeRef, v: typeof v1, vendorSessionId: string, env: NodeJS.ProcessEnv) {
      const allocation = await pool.reserve({ tree: ref, account, compatibilityVersion: v.driverVersion });
      const peer = fork(v.executable.path, ['--host', root, vendorSessionId], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], env, execArgv: [] });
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
    const runtime = { execution: device, driverId: 'claude', accountRef: account.accountRef, accountConfigVersion: '1',
      platform: 'darwin', authMode: 'subscription' as const, configurationDigest: 'config',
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
    let blocked = true;
    let starts = 0;
    const ports: Ports = {
      version, bootId: async () => 'fixture-boot',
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
        const resources = blocked ? [{ kind: 'approval' as const, requestId: 'in-flight', sourceRef: 'vendor/call', target, state: 'live' as const }] : [];
        const status = checkpointBoundary(checkpoint, old.session, target, request.positions, resources);
        return status.state === 'active' ? { state: 'sealed', status, sourceRef: 'checkpoint/14' } :
          { state: 'blocked', blockers: status.blockers, reason: 'in-flight' };
      },
      async connect(context, request) {
        expect(request.vendorSessionId).toBe(target.vendorSessionId);
        expect(request.runtime.accountRef).toBe(account.accountRef);
        expect(context.environment.DISABLE_AUTOUPDATER).toBe('1');
        expect(context.versionRoot).toBe(join(instance, versionDirectory(v2.build)));
        let hello: Hello;
        if (!request.reattach) {
          starts++;
          hello = (await launch(request.tree, v2, request.vendorSessionId!, context.environment)).hello;
        } else hello = children.get(request.tree.launchId)!.hello!;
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
    expect(await supervisor().observe(original, target)).toMatchObject({ status: { session: old.session, target, positions },
      loadedProgram: v1.executable, runtime: { actualExecutableVersion: 'vendor-1' } });
    expect(await supervisor().probe(v2, original)).toMatchObject({ compatible: true });
    expect(await supervisor().release(request)).toMatchObject({ state: 'blocked', blockers: [{ requestId: 'in-flight' }] });
    await expect(supervisor().restore({ ...request, claim })).rejects.toThrow('No confirmed release');
    expect((await sample()).has(old.agent.pid)).toBe(true);
    blocked = false;
    expect(await supervisor().release(request)).toMatchObject({ state: 'released' });
    expect((await supervisor().release(request)).state).toBe('released');
    await expect(supervisor().release({ ...request, handoffId: 'conflicting-handoff' })).rejects.toThrow('Another handoff');
    expect((await pool.read('old'))?.state).toBe('released');
    const [a, b] = await Promise.all([supervisor().restore({ ...request, claim }), supervisor().restore({ ...request, claim })]);
    expect(a).toMatchObject({ state: 'restored', connection: { version: v2, vendorSessionId: target.vendorSessionId, generation: 2,
      runtime: { actualHostBuild: 'build-2', actualDriverVersion: 'sdk-2', actualExecutableVersion: 'vendor-2' } } });
    expect(b).toEqual(a);
    expect(starts).toBe(1);
    await expect(supervisor().restore({ ...request, claim: { ...claim, tree: tree('racer') } })).rejects.toThrow('Another launch');
    expect((await readLaunch(instance, 'new'))?.agent?.pid).not.toBe(old.agent.pid);
    await send(claim.tree, 'next-letter');
    expect((await readFile(join(root, 'effects'), 'utf8')).trim().split('\n').map(s => JSON.parse(s))).toEqual([
      ['1', target.vendorSessionId, 'first'], ['2', target.vendorSessionId, 'next-letter'],
    ]);
    // The installed path is now different while the candidate is still live.
    await writeFile(v2.executable.path, await readFile(v1.executable.path));
    expect(await supervisor().probe(v2, original)).toMatchObject({ compatible: false });
    expect(await supervisor().restore({ ...request, claim })).toMatchObject({ state: 'unconfirmed' });
    expect(children.get('new')!.hello!.program.version).toBe('vendor-2');
  } finally {
    for (const { peer, exited } of children.values()) {
      if (peer.connected) peer.disconnect();
      await exited;
    }
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
