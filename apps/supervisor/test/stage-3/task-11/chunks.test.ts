import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { ChunkProgress } from '@rawdesk/contracts/devices';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import type { createLanNode } from '@rawdesk/device-transport/lan';
import { deviceTls, openPairSocket } from '@rawdesk/device-transport/pair-channel';
import { deviceTrustLog } from '../../../src/device-trust-log.js';
import { startPairing } from '../../../src/pairing.js';
import { peerArtifactRoutes } from '../../../src/peer-artifacts.js';
import { installLocalIdentity } from '../../../src/start.js';
import { identity } from '../task-17/lan-fixture.js';
import { companyKeys, dial, endpoint } from './link.js';

const A = { deviceId: 'a', instanceId: 'left', companyId: 'a' }, B = { deviceId: 'b', instanceId: 'right', companyId: 'b' };
it('fences the chosen chunks link, follows writer handoff and returns correlated receiver errors over TLS', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-chunk-link-'));
  const left = companyKeys(A), right = companyKeys(B);
  const calls: string[] = [];
  const receive = async (writer: WriterIdentity, action: string, { progress }: any) => {
    if (writer !== b.writers.get(B.companyId) || action !== 'peerArtifact') throw Error('retired writer');
    calls.push(writer.engineLaunchId);
    if (progress) expect(progress.uploadId).toBe('stable');
  };
  const b = await endpoint(root, right, left.peer, receive);
  let a: typeof b | undefined;
  try {
    a = await endpoint(root, left, right.peer, async () => {}, { dial: dial(b.node) });
    await a.node.connect('wss://right.invalid', right.peer, 2);
    const bytes = Buffer.from('verified'), digest = createHash('sha256').update(bytes).digest('hex');
    const asset = { version: { holder: left.peer.address, artifactId: 'asset', version: 1, digest }, scope: { scope: 'company', companyId: A.companyId } };
    const transfer = { asset, byteLength: bytes.length, uploadId: 'stable' };
    const chunk = { digest, offset: 0, length: bytes.length }, manifest = { ...transfer, chunks: [chunk] };
    async function send(method: string, payload: unknown, generation = 2, data?: Buffer) {
      const wire = { protocolMajor: 1, method: 'artifacts.chunk.' + method, target: B, commandId: 'original-mail', params: { payload } };
      const socket = new Socket();
      const ended = vi.spyOn(socket, 'end').mockImplementation(() => socket);
      try {
        await a!.dispatch({ source: A, target: B, generation, wire, ...(data && { bytesBase64: data.toString('base64') }) }, socket, 'initial');
        return JSON.parse(String(ended.mock.calls[0]![0]));
      } finally { socket.destroy(); }
    }
    expect(await send('open', manifest, 1)).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(calls).toHaveLength(0);
    const handoff = Promise.withResolvers<WriterIdentity>(), selected = Promise.withResolvers<void>();
    b.transfers.set(B.companyId, handoff);
    vi.spyOn(b.transfers, 'get').mockImplementationOnce(() => { selected.resolve(); return handoff; });
    const opening = send('open', manifest);
    try {
      expect(await Promise.race([selected.promise.then(() => 'waiting'), opening.then(() => 'reply')])).toBe('waiting');
      expect(calls).toHaveLength(0);
      b.writers.set(B.companyId, { ...b.writer, engineLaunchId: 'replacement', writerEpoch: 2 });
    } finally { b.transfers.delete(B.companyId); handoff.resolve(b.writers.get(B.companyId)!); }
    expect(await opening).toMatchObject({ value: { ready: false, received: [] } });
    expect(calls).toEqual(['replacement', 'replacement']);
    expect(await send('write', { transfer, chunk }, 2, Buffer.from('corrupt!'))).toMatchObject({ error: {
      code: 'INVALID_ARGUMENT', correlationId: 'original-mail', retry: 'correctInput' } });
    expect(await send('open', { ...manifest, asset: { ...asset, version: { ...asset.version, digest: '1'.repeat(64) } } }))
      .toMatchObject({ error: { code: 'WRITE_CONFLICT', correlationId: 'original-mail' } });
    expect(await send('write', { transfer, chunk }, 2, bytes)).toMatchObject({ value: { received: [chunk], ready: false } });
    const { value } = await send('finish', transfer) as { value: ChunkProgress };
    expect(value).toMatchObject({ ready: true, readableAs: asset });
  } finally { try { await a?.pairing.close(); } finally { await b.pairing.close(); rmSync(root, { recursive: true, force: true }); } }
}, 4900);

it('negotiates mail with an older company that has no chunk operations', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-old-company-')), left = companyKeys(A), right = companyKeys(B);
  const b = await endpoint(root, right, left.peer, async () => ({ accepted: true }), { old: true });
  let a: typeof b | undefined;
  try {
    a = await endpoint(root, left, right.peer, async () => {}, { dial: dial(b.node) });
    await a.node.connect('wss://old.invalid', right.peer, 2);
    const link = await a.pairing.companyControl(A, B);
    expect(link.commandVersions).not.toHaveProperty('artifacts.chunk.open');
    const wire = { protocolMajor: 1, target: B, commandId: 'plain', method: 'devices.receiveMail', params: { payload: {} } };
    await expect(a.pairing.requestOnChunks(right.peer, 2, { ...wire, method: 'artifacts.chunk.open' }, Buffer.alloc(0), new AbortController().signal))
      .rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    expect(await a.pairing.requestOnControl(right.peer, 2, 'command', wire, new AbortController().signal)).toEqual({ accepted: true });
  } finally { try { await a?.pairing.close(); } finally { await b.pairing.close(); rmSync(root, { recursive: true, force: true }); } }
}, 4900);

it('an executor neither advertises nor accepts company artifact operations after authenticating a company', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-chunk-executor-'));
  const left = companyKeys(A);
  let pairing: Awaited<ReturnType<typeof startPairing>> | undefined;
  try {
    const endpoint = { instanceId: 'executor', instanceRoot: join(root, 'instances', 'executor') };
    const address = installLocalIdentity(endpoint, 'executor');
    const keys = identity();
    const executor: PeerIdentity = { address, mode: 'executor', fingerprint: keys.fingerprint, allowedCompanies: [A] };
    const trust = deviceTrustLog(endpoint.instanceRoot, address);
    try {
      const decisionId = randomUUID(), challengeId = randomUUID(), commandId = randomUUID();
      trust.append({ kind: 'decision', commandId, controlId: 'fixture-control', digest: 'a'.repeat(64), paired: true,
        subject: { peer: left.peer, connectionGeneration: 1 }, decision: { challengeId, commandId, decisionId, controlId: 'fixture-control',
          operation: 'devices.pair', operationDigest: 'a'.repeat(64), targetId: 'device-a', targetVersion: 0, decidedAtMs: 1 },
        audit: { auditId: 'fixture-audit', authorizationVersion: 1, commandId, decisionId, identityKind: 'owner', operation: 'devices.pair',
          result: 'applied', subjectId: 'owner', targetRef: 'device-a' } });
    } finally { trust.close(); }
    const routes = peerArtifactRoutes(endpoint.instanceRoot);
    const delivered = vi.spyOn(routes.remote, 'deliver');
    let node!: ReturnType<typeof createLanNode>;
    pairing = await startPairing(endpoint, { address, mode: 'executor', kind: 'test' }, {
      identity: { open: () => keys }, settings: { host: '127.0.0.1', port: 0, loopback: true, allowedCompanies: [A] },
      companyRemote: routes.remote, bindListener: async instance => { node = instance; return 0; },
    });
    const wire = { protocolMajor: 1, target: address, commandId: 'forced-command', method: 'artifacts.chunk.open', params: {} };
    const caps = await pairing.engine({ ...wire, method: 'devices.capabilities' });
    expect(caps).toMatchObject({ commandVersions: { 'devices.capabilities': 1 } });
    expect(caps).not.toHaveProperty(['commandVersions', 'artifacts.chunk.open']);
    const socket = await openPairSocket('wss://127.0.0.1', deviceTls(left.keys), AbortSignal.timeout(2000), dial(node));
    try {
      expect((await socket.read()).frame.peer).toEqual(executor);
      await socket.send({ type: 'link', hello: { source: left.peer, target: executor, protocolMajors: [1], channel: 'control',
        sourceGeneration: 1, connectionGeneration: 2 } });
      const negotiated = (await socket.read()).frame.hello;
      expect(negotiated.connectionGeneration).toBe(2);
      expect(negotiated).not.toHaveProperty(['commandVersions', 'artifacts.chunk.finish']);
      await socket.send({ type: 'call', id: 'forced', kind: 'chunk', version: 1, wire });
      expect((await socket.read()).frame).toMatchObject({ type: 'failure', id: 'forced', problem: { code: 'PROTOCOL_UNSUPPORTED' } });
      expect(delivered).not.toHaveBeenCalled();
    } finally { socket.close(); }
  } finally { try { await pairing?.close(); } finally { rmSync(root, { recursive: true, force: true }); } }
}, 4900);
