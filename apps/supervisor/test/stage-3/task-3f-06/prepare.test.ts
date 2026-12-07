import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { ResumeComparisonInput } from '@rawdesk/contracts/session-resume';
import { driverDeclaration } from '../../../src/driver-declaration.js';
import { prepareVersionHost } from '../../../src/version-resume.js';

vi.mock('../../../src/driver-declaration.js', () => ({ driverDeclaration: vi.fn() }));
const vectors: [string, ResumeComparisonInput, ResumeComparisonInput, boolean][] = createRequire(import.meta.url)('./vectors.cjs');
const original = vectors[1]![1];
const { runtime } = original;
const tree = () => ({ launchId: randomUUID(), treeId: randomUUID(), treeGeneration: 1 });

it.each([
  ['v2 omitted its evidence', 2, { runtime }],
  ['legacy candidate sent evidence', undefined, original],
  ['v2 changed authorization', 2, vectors[10]![2]],
] as const)('holds a newly allocated candidate when %s', async (_case, declared, proof) => {
  const root = await mkdtemp(join(tmpdir(), 'rd-f06-new-'));
  try {
    const local = runtime.execution, candidate = tree(), originalTree = tree();
    const workspace = { ownerDeviceId: local.deviceId, rootId: 'work', relativePath: '.' };
    await writeFile(join(root, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath: root }]));
    vi.mocked(driverDeclaration).mockResolvedValueOnce(declared ? { resumeEvidenceVersion: declared } : {});
    const positions = [{ stream: 'rawOutput', consumer: 'driverHost', contiguousThrough: 8, gaps: [] }];
    const handshake = { ...proof, session: { tree: candidate, driverLaunchId: 'candidate', vendorInstanceId: 'cli' },
      vendorSessionId: 'native', generation: 2, positions, sourceRef: 'native/resume' };
    const send = vi.fn((packet: { method: string; id: string }) => {
      peer.emit('message', { id: packet.id, method: 'preparedResume', result: handshake });
    });
    const peer = Object.assign(new EventEmitter(), { connected: true, send });
    const hosts = new Map();
    const args = { root, sockets: root, local, hosts, ctx: { versionRoot: root }, environment: {},
      saved: { open: { tree: originalTree, workspace }, config: { executable: '/vendor' }, credentialNames: {} },
      target: { round: { role: { ...local, worldId: 'world', roleId: 'pm' }, occupancyGeneration: 1 } },
      registration: { ...local, engineLaunchId: 'engine' }, version: { driverVersion: 'sdk' }, enginePid: process.pid,
      claim: { ...original, tree: candidate, reattach: false, positions, sessionId: 'seat', vendorSessionId: 'native', generation: 2 },
      allocate: async () => ({ peer }), registerWakeHost: vi.fn() };
    const result = await prepareVersionHost(args as unknown as Parameters<typeof prepareVersionHost>[0]);
    expect(args.registerWakeHost).toHaveBeenCalledWith(hosts.get(candidate.launchId));
    expect(send).toHaveBeenCalledTimes(1);
    const packet = send.mock.calls[0]![0];
    expect(packet.method).toBe('prepareResume');
    expect(packet).toHaveProperty('boundary.sessionId', 'seat');
    if (declared) expect(packet).toHaveProperty('boundary.resumeEvidenceVersion', declared);
    else expect(packet).not.toHaveProperty('boundary.resumeEvidenceVersion');
    expect(result).toEqual({ state: 'unconfirmed', reason: 'runtimeMismatch' });
    expect(existsSync(join(root, 'trees', candidate.launchId, 'resumed.json'))).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
