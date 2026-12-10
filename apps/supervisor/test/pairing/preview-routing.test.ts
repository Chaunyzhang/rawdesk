import { createHash, generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request, type IncomingMessage } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { platformLayout, type InstanceAddress, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { trustChallengeRequest, type PeerIdentity, type TrustSubject } from '@rawdesk/contracts/devices';
import { ownerChallengeBytes, type DeviceOwnerChallenge, type OwnerChallenge } from '@rawdesk/contracts/owner';
import { connectPortPreview, socketDirectory, type PortPreviewSession } from '@rawdesk/device-transport/local';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import type { createLanNode, Exchange } from '@rawdesk/device-transport/lan';
import * as portPreviewMod from '@rawdesk/device-transport/port-preview';
import type { ListenerReader } from '@rawdesk/device-transport/port-preview';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import * as listeners from '@rawdesk/system-integrations/ports/listeners';
import { installLocalIdentity, runWithTestSupervisorEnv, startSupervisor } from '../../src/start.js';
import type { PairOptions } from '../../src/pairing.js';

const realPortPreviewHost = portPreviewMod.portPreviewHost;
const native = {
  read: vi.fn<ListenerReader>(),
  dial: vi.fn<(address: string, port: number, signal: AbortSignal) => Promise<Duplex>>(),
};

beforeEach(() => {
  vi.spyOn(listeners, 'listenerReader').mockImplementation(() => native.read);
  vi.spyOn(portPreviewMod, 'portPreviewHost').mockImplementation((holder: InstanceAddress, read: ListenerReader) =>
    realPortPreviewHost(holder, read, native.dial));
});

afterEach(() => { vi.restoreAllMocks(); });

const engine = createRequire(new URL('../../../engine/package.json', import.meta.url));
const { deviceWriter } = engine('./target/src/runtime/device-routes.js');
const { worldCommit } = engine('./target/src/runtime/writer-commands.js');
const { issueOwnerChallenge } = engine('@rawdesk/command-runtime/owner-authorize');
const listener = { address: '127.0.0.1', port: 49157 };
const origin = 'http://localhost:49157';
const lanUrl = 'wss://127.0.0.1:49158';
type Supervisor = Awaited<ReturnType<typeof startSupervisor>>;

function instance(root: string, mode: 'world' | 'executor') {
  const endpoint = { instanceId: mode, instanceRoot: join(root, mode, 'instances', mode) };
  const address = installLocalIdentity(endpoint);
  writeFileSync(join(endpoint.instanceRoot, 'instance-config.json'), JSON.stringify({ kind: 'test', mode, address }));
  const { privateKey: key, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
  const controlId = 'control-' + createHash('sha256').update(point).digest('hex');
  writeFileSync(join(endpoint.instanceRoot, 'owner-control.json'), JSON.stringify({ publicKey: point.toString('base64'), controlId }));
  return { endpoint, address, identity: { key, publicKey: spki, fingerprint: spkiFingerprint(spki) },
    control: { address, publicKey, controlId } };
}

function wire(method: string, target: InstanceAddress, params: Record<string, unknown> = {}): WireCommandEnvelope {
  return { method, target, params, commandId: randomUUID(), protocolMajor: 1 };
}

function proof(challenge: OwnerChallenge | DeviceOwnerChallenge, key: ReturnType<typeof instance>['identity']['key']) {
  return { challenge, signature: sign('sha256', ownerChallengeBytes(challenge), key).toString('base64') };
}

async function body(session: PortPreviewSession) {
  const url = origin + '/proof', stream = await session.connect(url);
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    request(url, { method: 'POST', headers: { connection: 'close', 'content-length': '5' }, createConnection: () => stream }, resolve)
      .once('error', reject).end('owner');
  });
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString();
}

async function setup(run: (root: string, start: (local: ReturnType<typeof instance>, options?: PairOptions) => Promise<Supervisor>,
  lastTargetClose: () => Promise<void>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), 'rd-preview-routing-'));
  const guards: Array<{ supervisor: Supervisor; directory: string }> = [];
  const sockets = new Set<Duplex>();
  let closed = Promise.resolve();
  const app = createServer(async (incoming, reply) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk as Buffer);
    reply.end('target:' + Buffer.concat(chunks).toString());
  });
  native.read.mockImplementation(async (holder, generation) => ({
    holder, listeners: [listener], observedAtMs: 123, position: {
      connectionGeneration: generation, target: holder, filter: {}, complete: true, watermark: 0, snapshotId: randomUUID(),
    },
  }));
  native.dial.mockImplementation(async (address, port, signal) => {
    signal.throwIfAborted();
    expect({ address, port }).toEqual(listener);
    const [preview, target] = duplexPair();
    preview.once('close', () => target.destroy());
    sockets.add(target);
    closed = new Promise<void>(resolve => target.once('close', () => { sockets.delete(target); preview.destroy(); resolve(); }));
    app.emit('connection', target);
    return preview;
  });
  const unexpected = async () => { throw new Error('Unexpected update runtime call'); };
  try {
    await runWithTestSupervisorEnv({
      RAWDESK_NOFILE: '65536',
      RAWDESK_HANDLE_CAPACITY: '65536',
      RAWDESK_SUPERVISOR_LOCK_FD: undefined,
      RAWDESK_INSTANCE_MODE: undefined,
    }, () => run(root, async (local, options) => {
      const directory = socketDirectory(local.endpoint);
      const supervisor = await startSupervisor(local.endpoint, root, Promise.resolve({
        handle: unexpected, status: unexpected, restartDesktop: unexpected,
      }), 'preview-test', undefined, options);
      guards.push({ supervisor, directory });
      return supervisor;
    }, () => closed));
  } finally {
    try {
      for (const socket of sockets) socket.destroy();
      await Promise.all(guards.map(({ supervisor }) => supervisor.close()));
    } finally {
      for (const { directory } of guards) rmSync(directory, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
      native.dial.mockReset();
      native.read.mockReset();
    }
  }
}

it('serves the local executor ports through its real guardian with no pairing or world database', () => setup(async (root, start) => {
  const local = instance(root, 'executor'), supervisor = await start(local);
  const client = await connectPortPreview(local.endpoint);
  expect(await client.listPorts(local.address)).toMatchObject({ holder: local.address, listeners: [listener],
    position: { connectionGeneration: 1 } });
  const session = await client.openPortPreview(local.address, { clientSessionId: 'owner-local', connectionGeneration: 1, listener });
  try { expect(await body(session)).toBe('target:owner'); }
  finally { expect(await session.close()).toMatchObject({ state: 'closed' }); }
  await expect(client.listPorts({ deviceId: 'unpaired', instanceId: 'unpaired' }))
    .rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(supervisor.children.size).toBe(0);
  expect(existsSync(join(local.endpoint.instanceRoot, 'pairing.json'))).toBe(false);
  expect(existsSync(platformLayout().worldDatabase(local.endpoint.instanceRoot, 'studio'))).toBe(false);
}));

it.each(['revocation', 'supervisor shutdown'] as const)(
  'routes through both real guardians and destroys the target stream on %s', action => setup(async (root, start, targetClose) => {
    const host = instance(root, 'world'), exec = instance(root, 'executor');
    const world = { ...host.address, worldId: 'studio' };
    const fromHost: PeerIdentity = { address: host.address, mode: 'world', worldId: world.worldId, fingerprint: host.identity.fingerprint };
    const fromExec: PeerIdentity = { address: exec.address, mode: 'executor', allowedWorlds: [world], fingerprint: exec.identity.fingerprint };
    let accept!: ReturnType<typeof createLanNode>['acceptStream'];
    const right = await start(exec, {
      identity: { open: () => exec.identity }, settings: { host: '127.0.0.1', port: 0, loopback: true, allowedWorlds: [world] },
      async bindListener(node) { accept = node.acceptStream; return 49158; },
    });
    const left = await start(host, {
      identity: { open: () => host.identity }, settings: { host: '127.0.0.1', port: 0, loopback: true, worldId: world.worldId },
      async bindListener() { return 49159; },
      dial() {
        const [source, target] = duplexPair();
        target.once('close', () => source.destroy());
        source.once('close', () => target.destroy());
        accept(target);
        return source;
      },
    });
    const db = openWorldDatabase({ path: join(host.endpoint.instanceRoot, 'world.sqlite'), world, testSkipFullfsync: true });
    try {
      const caller = { principal: 'owner' as const, source: host.address, sourceGeneration: 1, subjectId: 'owner' };
      const writer = worldTransactions(db, world);
      const routes = deviceWriter({ endpoint: host.endpoint, launch: 'fixture' }, world, db, writer, worldCommit(writer, world, caller),
        snapshotReader(db), { postMessage() {} });
      left.pairing.bind(async (id, value) => {
        expect(id).toBe(world.worldId);
        return routes.trust(value);
      }, () => [world.worldId]);
      async function control(supervisor: Supervisor, method: string, params: Record<string, unknown> = {}) {
        for await (const value of supervisor.pairing.local('query', wire('pairing.' + method, supervisor.instance, params),
          supervisor.instance, new AbortController().signal)) return value;
        throw new Error('Missing pairing response');
      }
      const { code } = await control(right, 'offer') as { code: string };
      const exchange = await control(left, 'exchange', { code, address: lanUrl, peer: fromExec, generation: 1 }) as Exchange;
      const { pending } = await control(right, 'info') as { pending: Exchange[] };
      const inbound = pending.find(value => value.pairingId === exchange.pairingId)!;
      expect(inbound.subject.peer).toEqual(fromHost);
      async function worldTrust(method: 'devices.pair' | 'devices.unpair', subject: TrustSubject, expectedVersion: number) {
        const params = { subject, ...(method === 'devices.pair' && { pairingId: exchange.pairingId }) };
        const binding = method === 'devices.pair'
          ? trustChallengeRequest({ method, target: world, params: { subject, pairingId: exchange.pairingId }, expectedVersion })
          : trustChallengeRequest({ method, target: world, params: { subject }, expectedVersion });
        const issue = issueOwnerChallenge(writer, wire('owner.challenge', world, binding), caller, host.control);
        expect(issue.status).toBe('applied');
        const signed = { ...wire(method, world, { ...params, proof: proof(issue.result, host.identity.key) }), expectedVersion };
        expect(await routes.change(signed, caller, host.control)).toMatchObject({ status: 'applied' });
      }
      await worldTrust('devices.pair', exchange.subject, 0);
      const execChange = { method: 'devices.pair' as const, target: exec.address, params: { ...inbound }, expectedVersion: 0 };
      const command = (input: WireCommandEnvelope) =>
        right.pairing.local('command', input, exec.address, new AbortController().signal).next();
      const issued = (await command(wire('owner.challenge', exec.address, trustChallengeRequest(execChange)))).value as {
        status: string; result: DeviceOwnerChallenge;
      };
      expect(issued.status).toBe('applied');
      expect((await command({ ...wire(execChange.method, exec.address, { ...execChange.params,
        proof: proof(issued.result, exec.identity.key) }), expectedVersion: 0 })).value).toMatchObject({ status: 'applied' });

      const client = await connectPortPreview(host.endpoint);
      const requested = { clientSessionId: 'owner-remote', listener, connectionGeneration: 2 };
      await expect(client.listPorts(exec.address)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
      await expect(client.openPortPreview(exec.address, requested)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
      expect(await control(left, 'connect', { address: lanUrl, peer: fromExec, generation: 2 })).toEqual({ connected: true });
      expect(await client.listPorts(exec.address)).toMatchObject({ holder: exec.address, observedAtMs: 123, listeners: [listener],
        position: { connectionGeneration: 2 } });
      await expect(client.openPortPreview(exec.address, { ...requested, connectionGeneration: 1 }))
        .rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT', retry: 'reconcileFirst' } });

      const session = await client.openPortPreview(exec.address, requested);
      expect(await body(session)).toBe('target:owner');
      const stream = await session.connect(origin);
      const originClosed = new Promise<void>(resolve => stream.once('close', resolve));
      const targetClosed = targetClose();
      if (action === 'revocation') {
        await worldTrust('devices.unpair', { ...exchange.subject, connectionGeneration: 2 }, 1);
        await left.pairing.revoke(fromExec, world.worldId);
        await expect(client.listPorts(exec.address)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
      } else {
        await right.close();
      }
      expect(await session.completion).toMatchObject({ state: 'failed', error: { code: 'HOST_OFFLINE' } });
      await Promise.all([originClosed, targetClosed]);
      expect(right.children.size).toBe(0);
      expect(existsSync(platformLayout().worldDatabase(exec.endpoint.instanceRoot, world.worldId))).toBe(false);
    } finally {
      await Promise.all([left.close(), right.close()]);
      db.close();
    }
  }),
);
