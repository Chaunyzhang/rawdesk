import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ResumeComparisonInput } from '@rawdesk/contracts/session-resume';
import type { StreamPosition } from '@rawdesk/contracts/driver';
import { nativeProgram } from '@rawdesk/process-platform/process-identity';
import { publishRecord, saveEntry } from '../../src/inventory.js';
import { inspectSessionProgram, sessionVersions } from '../../src/runtime/session-version.js';
import { prepareVersionHost } from '../../src/version-resume.js';

const vectors: [string, ResumeComparisonInput, ResumeComparisonInput, boolean][] =
  createRequire(import.meta.url)('../stage-3/task-3f-06/vectors.cjs');
const positions: StreamPosition[] = [{ stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: 8, gaps: [] }];
const tree = () => { const id = randomUUID(); return { treeId: id, launchId: id, treeGeneration: 1 }; };
const processId = (pid: number, parentPid: number) => ({ pid, parentPid, processGroupId: parentPid, startedAtUnixMicros: pid });

it.each(vectors)('prepareVersionHost and sessionVersions.restore — %s', async (_name, left, right, accepts) => {
  const root = await mkdtemp(join(tmpdir(), 'rd-f06-'));
  try {
    await mkdir(join(root, 'bin'));
    await copyFile(nativeProgram(), nativeProgram(root));
    const program = join(root, 'vendor');
    await writeFile(program, 'fixture');
    const readVersion = async () => '1';
    const executable = await inspectSessionProgram(program, readVersion, {});
    const version = { build: { buildId: 'build', artifactDigest: 'a'.repeat(64) }, driverVersion: 'sdk', executable };
    const execution = left.runtime.execution, old = tree(), next = tree(), native = 'original-thread';
    const session = { tree: old, driverLaunchId: 'host', vendorInstanceId: 'vendor' };
    const original = { ...left, version, session, generation: 1, vendorSessionId: native, bootId: 'boot', agent: processId(2, 1) };
    const target = { round: { role: { ...execution, worldId: 'world', roleId: 'pm' }, roundId: 'round', attemptId: 'attempt',
      sessionId: 'seat', occupancyGeneration: 1 }, vendorSessionId: native, vendorConnectionGeneration: 1 };
    const request = { original, positions, target, handoffId: 'boundary' };
    const claim = { version, tree: next, sessionId: 'seat', destination: 'candidate' as const };
    const proof = { ...right, positions, session: { ...session, tree: next }, vendorSessionId: native, generation: 2, sourceRef: 'resume' };
    const connected = { state: 'connected' as const, handshake: { ...proof, loadedProgram: executable } };
    const child = Object.assign(new EventEmitter(), { connected: true, send(packet: { method: string; id: string }) {
      expect(packet.method).toBe('resumeStatus');
      child.emit('message', { method: 'resumedStatus', id: packet.id, result: proof });
    } });
    await publishRecord(join(root, 'trees', next.launchId, 'resumed.json'), connected);
    // Reattach only. The recorded reply must agree with the authenticated live child.
    const preparation = { root, sockets: root, hosts: new Map([[next.launchId, { verified: true, tree: next, child }]]),
      saved: { open: { tree: old } }, ctx: { executable }, claim: { ...left, tree: next, positions, generation: 2, reattach: true } };
    const prepared = await prepareVersionHost(preparation as unknown as Parameters<typeof prepareVersionHost>[0]);
    expect(prepared.state).toBe(accepts ? 'connected' : 'unconfirmed');

    for (const [ref, pid] of [[old, 1], [next, 3]] as const) await saveEntry(root, {
      tree: ref, execution, controller: execution, controlSocket: 'test', bootId: 'boot', executableDigest: executable.digest,
      proxy: processId(pid, 0), agent: processId(pid + 1, pid),
    }, true);
    const ports: Parameters<typeof sessionVersions>[3] = { sessionEnvironment: () => ({}), verify: async () => {},
      version: readVersion, bootId: async () => 'boot', inspect: async () => { throw Error('unexpected observation'); },
      probe: async () => { throw Error('unexpected probe'); },
      seal: async () => ({ state: 'sealed', sourceRef: 'released', status: { state: 'active', positions, session, target, blockers: [] } }),
      connect: async () => connected };
    const pool: Parameters<typeof sessionVersions>[2] = {
      async read(id) { return { tree: id === old.launchId ? old : next, execution, driverId: 'codex', compatibilityVersion: 'sdk',
        accountRef: 'account', accountVersion: 1, configRef: 'cfg', authMode: 'subscription', bootId: 'boot', state: 'idle', hostLaunchId: 'host' }; },
      async release(ref) { return { ...(await this.read(ref.launchId))!, state: 'released' }; },
    };
    const service = sessionVersions(root, root, pool, ports, async () => new Map([[3, processId(3, 0)], [4, processId(4, 3)]]));
    expect((await service.release(request)).state).toBe('released');
    const restored = await service.restore({ ...request, claim });
    expect(restored.state).toBe(accepts ? 'restored' : 'unconfirmed');
    if (restored.state === 'unconfirmed') expect(restored.reason).toBe('runtimeMismatch');
  } finally { await rm(root, { recursive: true, force: true }); }
});
