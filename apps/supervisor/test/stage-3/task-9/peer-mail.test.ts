import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, it, vi } from 'vitest';
import type { CompanyAddress, InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, sameInstance, type PeerHello, type PeerIdentity } from '@rawdesk/contracts/devices';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { createLanNode } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { deviceTls, openPairSocket, spkiFingerprint, type DialStream } from '@rawdesk/device-transport/pair-channel';
import { deviceTrustLog } from '../../../src/device-trust-log.js';
import type { DispatchHandler } from '../../../src/host-dispatch.js';
import { startPairing } from '../../../src/pairing.js';
import { peerMailRoutes } from '../../../src/peer-mail.js';
import { installLocalIdentity } from '../../../src/start.js';

function identity(address: InstanceAddress) {
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = spkiFingerprint(spki);
  return { address, fingerprint, identity: { key, publicKey: spki, fingerprint } };
}
const A = { deviceId: 'a', instanceId: 'a', companyId: 'a-company' };
const B = { deviceId: 'b', instanceId: 'b', companyId: 'b-company' };

function companyIdentity({ companyId, ...address }: CompanyAddress) {
  const keys = identity(address);
  return { keys, peer: { address, companyId, mode: 'company', fingerprint: keys.fingerprint } satisfies PeerIdentity };
}

function dialTo(node: ReturnType<typeof createLanNode>): DialStream {
  return () => {
    const [local, remote] = duplexPair();
    local.once('close', () => remote.destroy());
    remote.once('close', () => local.destroy());
    node.acceptStream(remote);
    return local;
  };
}

async function companyPair(local: ReturnType<typeof companyIdentity>, company: CompanyAddress,
  trusted: PeerIdentity, remoteCompany: CompanyAddress, dial?: DialStream) {
  const routes = peerMailRoutes();
  let node!: ReturnType<typeof createLanNode>;
  let generation = 1;
  const pairing = await startPairing({ instanceId: company.instanceId, instanceRoot: 'unused' },
    { address: local.peer.address, mode: 'company', kind: 'test' }, {
      identity: { open: () => local.keys.identity }, settings: { host: '127.0.0.1', port: 0, loopback: true, companyId: company.companyId },
      companyRemote: routes.remote, ...(dial && { dial }), bindListener: async instance => { node = instance; return 0; },
    });
  pairing.bind(async (_id, value) => {
    const { action, peer, subject, company, binding } = value as any;
    if (action === 'read') return peer && sameInstance(trusted.address, peer)
      ? { peer: trusted, paired: true, version: 1, connectionGeneration: generation } : undefined;
    if (action === 'changed') return;
    if (!subject || checkPeerIdentity(trusted, subject.peer, company)) throw localFailure('ACCESS_DENIED');
    if (action === 'require') {
      if (binding.trustVersion !== 1 || binding.connectionGeneration !== generation || subject.connectionGeneration !== generation)
        throw localFailure('WRITE_CONFLICT');
      return 1;
    }
    if (action === 'reconnect' && subject.connectionGeneration > generation) {
      generation = subject.connectionGeneration;
      return { trustVersion: 1, connectionGeneration: generation };
    }
    throw localFailure('WRITE_CONFLICT');
  }, () => [company.companyId]);
  const writer: WriterIdentity = { company, build: { buildId: 'initial', artifactDigest: 'a'.repeat(64) }, engineLaunchId: 'first', writerEpoch: 1 };
  const writers = new Map([[company.companyId, writer]]);
  const transfers = new Map<string, PromiseWithResolvers<WriterIdentity>>();
  const received = vi.fn(async (destination: WriterIdentity, action: string, value: unknown) => {
    if (destination !== writers.get(company.companyId) || action !== 'peerMail') throw localFailure('HOST_OFFLINE');
    const { method, hello } = value as { method: string; hello: PeerHello };
    if (checkPeerIdentity(trusted, hello.source, remoteCompany) || hello.connectionGeneration !== generation)
      throw localFailure('WRITE_CONFLICT');
    return { method, generation, writer: destination.engineLaunchId };
  });
  const dispatch = routes.bind(pairing, writers, transfers, received, id => writers.get(id));
  return { pairing, node, writer, writers, transfers, received, dispatch };
}

async function dispatch(dispatcher: DispatchHandler, value: object, launch = 'first') {
  const socket = new Socket();
  const output = vi.spyOn(socket, 'end').mockImplementation(() => socket);
  try {
    await dispatcher(value, socket, launch);
    expect(output).toHaveBeenCalledOnce();
    return JSON.parse(String(output.mock.calls[0]![0]));
  } finally { socket.destroy(); }
}

function command(method: string, target: WireCommandEnvelope['target']): WireCommandEnvelope {
  return { protocolMajor: 1, method, commandId: randomUUID(), target, params: { payload: {} } };
}

it('uses production company routing, fences old generations and waits only for the current writer', async () => {
  const left = companyIdentity(A), right = companyIdentity(B);
  const b = await companyPair(right, B, left.peer, A);
  let a: Awaited<ReturnType<typeof companyPair>> | undefined;
  try {
    a = await companyPair(left, A, right.peer, B, dialTo(b.node));
    await a.node.connect('wss://127.0.0.1', right.peer, 2);
    expect(await dispatch(a.dispatch, { source: A, target: B })).toMatchObject({ value: { peer: right.peer,
      connectionGeneration: 2, trustVersion: 1, sourceGeneration: 1, commandVersions: { 'devices.receiveMail': 1 } } });
    const wire = command('devices.receiveMail', B);
    expect(await dispatch(a.dispatch, { source: A, target: B, generation: 1, wire })).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    expect(await dispatch(a.dispatch, { source: A, target: B, generation: 2, wire }, 'retired')).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    expect(b.received).not.toHaveBeenCalled();
    const handoff = Promise.withResolvers<WriterIdentity>();
    const selection = Promise.withResolvers<void>();
    b.transfers.set(B.companyId, handoff);
    const get = vi.spyOn(b.transfers, 'get').mockImplementationOnce(() => { selection.resolve(); return handoff; });
    const pending = dispatch(a.dispatch, { source: A, target: B, generation: 2, wire });
    try {
      expect(await Promise.race([selection.promise.then(() => 'waiting'), pending.then(() => 'replied')])).toBe('waiting');
      expect(b.received).not.toHaveBeenCalled();
      const writer = { ...b.writer, engineLaunchId: 'second', writerEpoch: 2 };
      b.writers.set(B.companyId, writer);
      b.transfers.delete(B.companyId);
      handoff.resolve(writer);
      expect(await pending).toEqual({ value: { method: 'devices.receiveMail', generation: 2, writer: 'second' } });
      expect(b.received).toHaveBeenCalledOnce();
    } finally { handoff.resolve(b.writers.get(B.companyId)!); get.mockRestore(); }

    const unselected = Promise.withResolvers<WriterIdentity>();
    const waiting = Promise.withResolvers<void>();
    b.transfers.set(B.companyId, unselected);
    const getUnselected = vi.spyOn(b.transfers, 'get').mockImplementationOnce(() => { waiting.resolve(); return unselected; });
    const stop = new AbortController();
    const cancelled = a.pairing.requestOnControl(right.peer, 2, 'command', command('devices.acknowledgeMail', B), stop.signal);
    try {
      const rejected = expect(cancelled).rejects.toMatchObject({ error: { code: 'EFFECT_UNKNOWN' } });
      await waiting.promise;
      stop.abort();
      await rejected;
      // A response on the same ordered control socket proves the remote processed cancellation.
      await a.node.request(right.peer, 'query', { ...command('devices.capabilities', right.peer.address), params: {} });
      b.transfers.delete(B.companyId);
      unselected.resolve(b.writers.get(B.companyId)!);
      expect(await dispatch(b.dispatch, { source: B, target: A, generation: 2, wire: command('devices.acknowledgeMail', A) }, 'second'))
        .toMatchObject({ value: { method: 'devices.acknowledgeMail', writer: 'first' } });
      expect(b.received).toHaveBeenCalledOnce();
    } finally { stop.abort(); unselected.resolve(b.writers.get(B.companyId)!); getUnselected.mockRestore(); }
  } finally { try { await a?.pairing.close(); } finally { await b.pairing.close(); } }
}, 4900);

it('an executor neither advertises nor accepts company mail on a verified control link', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-9-executor-'));
  const left = companyIdentity(A);
  let pairing: Awaited<ReturnType<typeof startPairing>> | undefined;
  try {
    const endpoint = { instanceId: 'executor', instanceRoot: join(root, 'instances', 'executor') };
    const address = installLocalIdentity(endpoint, 'executor');
    const keys = identity(address);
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
    const routes = peerMailRoutes();
    const delivered = vi.spyOn(routes.remote, 'deliver');
    let node!: ReturnType<typeof createLanNode>;
    pairing = await startPairing(endpoint, { address, mode: 'executor', kind: 'test' }, {
      identity: { open: () => keys.identity }, settings: { host: '127.0.0.1', port: 0, loopback: true, allowedCompanies: [A] },
      companyRemote: routes.remote, bindListener: async instance => { node = instance; return 0; },
    });
    const caps = await pairing.engine({ ...command('devices.capabilities', address), params: {} });
    expect(caps).toMatchObject({ commandVersions: { 'devices.capabilities': 1 } });
    expect(caps).not.toHaveProperty(['commandVersions', 'devices.receiveMail']);
    const socket = await openPairSocket('wss://127.0.0.1', deviceTls(left.keys.identity), AbortSignal.timeout(2000), dialTo(node));
    try {
      expect((await socket.read()).frame.peer).toEqual(executor);
      await socket.send({ type: 'link', hello: { source: left.peer, target: executor, protocolMajors: [1], channel: 'control',
        sourceGeneration: 1, connectionGeneration: 2 } });
      const negotiated = (await socket.read()).frame.hello;
      expect(negotiated.connectionGeneration).toBe(2);
      expect(negotiated).not.toHaveProperty(['commandVersions', 'devices.acknowledgeMail']);
      await socket.send({ type: 'call', id: 'forced', kind: 'command', version: 1, wire: command('devices.receiveMail', address) });
      expect((await socket.read()).frame).toMatchObject({ type: 'failure', id: 'forced', problem: { code: 'PROTOCOL_UNSUPPORTED' } });
      expect(delivered).not.toHaveBeenCalled();
    } finally { socket.close(); }
  } finally { try { await pairing?.close(); } finally { rmSync(root, { recursive: true, force: true }); } }
}, 4900);
