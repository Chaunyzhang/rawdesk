import { randomUUID, sign } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import { ownerChallengeBytes, type OwnerChallenge, type DeviceOwnerChallenge } from '@rawdesk/contracts/owner';
import { connectLocal, connectSupervisor } from '@rawdesk/device-transport/local';
import { readProcessSnapshot } from '@rawdesk/process-platform/process-identity';
import { expect, it } from 'vitest';
import { withCleanup } from '../slice-5/processes.js';
import { installation, repo, start } from '../slice-5/instances.js';

const { runOwnerCli } = createRequire(join(repo, 'apps/cli/package.json'))('./target/src/owner.js');

it('pairs real world writers and an empty executor through owner CLI, reads, subscribes and revokes', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-s3-')));
  const resources = new AsyncDisposableStack();
  resources.defer(() => rmSync(root, { recursive: true, force: true }));
  const cleanup: Array<() => Promise<void>> = [];
  const exits = Promise.withResolvers<never>();
  void exits.promise.catch(() => {});
  const deadline = setTimeout(() => exits.reject(Error('No Slice-1 progress before deadline')), 16_000);
  await withCleanup(async () => {
    const a = installation(root, 'host-a', 'world'), b = installation(root, 'host-b', 'world'), c = installation(root, 'exec-c', 'executor');
    const setup = async (site: typeof a) => {
      const local = await start(site, a, resources, cleanup, exits.promise);
      const control = (method: string, params: Record<string, unknown> = {}) =>
        local.call({ method: 'pairing.' + method, target: local.address, params, commandId: randomUUID(), protocolMajor: 1 });
      return { ...local, ownerKey: local.control.privateKey, control, info: await control('info') };
    };
    const starts = [setup(a), setup(b), setup(c)] as const;
    const [A, B, C] = await Promise.all(starts).catch(async error => {
      exits.reject(error);
      await Promise.allSettled(starts);
      throw error;
    });
    async function owner(local: typeof A, operation: string, params: unknown, expected: number) {
      return runOwnerCli(['owner', operation, '--instance', local.id, ...(local.mode === 'world' ? ['--world', local.id] : []),
        '--params', JSON.stringify(params), '--expected-version', String(expected)], (id: string) => expect(id).toBe(local.id), {
        connectLocal: () => connectLocal(local.endpoint), connectSupervisor: () => connectSupervisor(local.endpoint),
        ensureOwnerRegistration: async () => { }, signOwnerChallenge: async (_ep: unknown, challenge: OwnerChallenge | DeviceOwnerChallenge) =>
          ({ challenge, signature: sign('sha256', ownerChallengeBytes(challenge), local.ownerKey).toString('base64') }),
      });
    }
    async function scenario(remote: typeof B) {
      const url = 'wss://127.0.0.1:' + remote.info.port, peer = remote.info.self;
      const { code } = await remote.cli(['devices', 'offer', '--instance', remote.id]);
      expect(await A.control('discover', { addresses: [url] })).toEqual([{ address: url, peer }]);
      const engine = await connectLocal(A.endpoint);
      const command = engine.command as (wire: WireCommandEnvelope) => Promise<any>;
      const located = await command({ method: 'devices.attachVm', target: A.world, params: { address: url }, protocolMajor: 1, commandId: randomUUID() });
      expect(located.result).toEqual(peer);
      await expect(A.control('exchange', { address: url, peer: { ...peer, fingerprint: '0'.repeat(64) }, code, generation: 1 }))
        .rejects.toMatchObject({ error: { code: 'PEER_IDENTITY_MISMATCH' } });
      const exchange = await A.control('exchange', { address: url, peer, code, generation: 1 });
      const inbound = (await remote.control('info')).pending.find((x: any) => x.pairingId === exchange.pairingId);
      expect(inbound.subject.peer).toEqual(A.info.self);
      expect((await owner(A, 'pair', exchange, 0)).result.version).toBe(1);
      expect((await owner(remote, 'pair', inbound, 0)).result.version).toBe(1);
      const query = engine.query as (wire: WireCommandEnvelope) => Promise<any>;
      const queryStatus = () => query({ method: 'devices.status', target: A.world, params: { peer: remote.address }, commandId: randomUUID(), protocolMajor: 1 });
      const before = await queryStatus();
      expect(before.devices).toMatchObject([{ state: 'unknown', reason: 'connectionNotObserved' }]);
      await A.control('connect', { address: url, peer });
      const changes = engine.subscribe({
        method: 'activity.subscribe', target: A.world, params: { after: { commitSequence: before.position.watermark, atCommitEnd: true } },
        protocolMajor: 1, commandId: randomUUID()
      })[Symbol.asyncIterator]();
      try {
        for (; ;) {
          const change = await changes.next();
          expect(change.done).toBeFalsy();
          const devEvent = (change.value.events ?? []).find((ev: any) => ev.kind === 'devices.changed');
          if (!devEvent) continue;
          expect(devEvent.data).toMatchObject({ peer, state: 'online', connectionGeneration: 2 });
          const after = await queryStatus();
          expect(after.position.watermark).toBeGreaterThanOrEqual(devEvent.commitSequence);
          expect(after.devices[0].observedAtMs).toBe(devEvent.data.observedAtMs);
          break;
        }
      } finally { await changes.return?.(); }
      const subscription = A.client.subscribe as (wire: WireCommandEnvelope) => AsyncIterable<any>;
      const iterator = subscription({ method: 'pairing.watchStatus', target: A.address, params: { peer }, commandId: randomUUID(), protocolMajor: 1 })[Symbol.asyncIterator]();
      try {
        expect((await iterator.next()).value.devices).toMatchObject([{ peer: A.info.self, state: 'online', connectionGeneration: 2 }]);
        const args = ['devices', 'capabilities', '--instance', A.id, '--target', JSON.stringify(remote.address)];
        const result = await A.cli(args);
        expect(result).toMatchObject({ address: remote.address, nativeVmEmbedding: false });
        const wrong = { ...remote.address, worldId: remote.mode === 'executor' ? A.world.worldId : 'wrong' };
        const read = A.client.query as (wire: WireCommandEnvelope) => Promise<any>;
        await expect(read({ method: 'devices.status', target: wrong, params: {}, commandId: randomUUID(), protocolMajor: 1 })).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
        const observation = await A.control('probe', { peer });
        expect(observation.availableMemoryBytes).toBeGreaterThan(0);
        expect((await owner(remote, 'unpair', { subject: { ...inbound.subject, connectionGeneration: 2 } }, 1)).result.version).toBe(2);
        await expect(read({ method: 'devices.capabilities', target: remote.address, params: {}, commandId: randomUUID(), protocolMajor: 1 })).rejects.toMatchObject({ error: { code: expect.stringMatching(/^(HOST_OFFLINE|ACCESS_DENIED)$/) } });
      } finally { await iterator.return?.(); }
    }
    await Promise.race([(async () => {
      await scenario(B); await scenario(C);
      await expect(connectLocal(C.endpoint)).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
      const processes = [...(await readProcessSnapshot(A.versionRoot)).values()];
      expect(processes.filter(p => p.parentPid === C.pid)).toHaveLength(0);
      for (const host of [A,B]) {
        const running = processes.filter(p => p.parentPid === host.pid);
        expect(running).toHaveLength(1);
      }
      expect(readdirSync(C.endpoint.instanceRoot, { recursive: true }).some(file => String(file).endsWith('world.sqlite'))).toBe(false);
      expect(existsSync(join(C.endpoint.instanceRoot, 'worlds'))).toBe(false);
    })(), exits.promise]);
  }, async () => {
    clearTimeout(deadline);
    await withCleanup(async () => {
      const results = await Promise.allSettled(cleanup.map(close => close()));
      for (const result of results) if (result.status === 'rejected') throw result.reason;
    }, () => resources.disposeAsync());
  });
}, 20_000);
