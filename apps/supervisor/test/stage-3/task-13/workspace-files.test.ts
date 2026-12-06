import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, checkWorkspaceTransferReceipt, type PeerIdentity, type TrustSubject,
  type WorkspaceTransferReceipt } from '@rawdesk/contracts/devices';
import type { TransferWorkspaceParams, WorkspaceFileContents, WorkspaceListing } from '@rawdesk/contracts/work';
import type { createLanNode } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { expect, it } from 'vitest';
import { startPairing } from '../../../src/pairing.js';
import { workspaceFilesHost } from '../../../src/workspace-files.js';

function identity(name: string) {
  const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pub.export({ type: 'spki', format: 'der' }), fingerprint = spkiFingerprint(publicKey);
  const peer: PeerIdentity = { address: { deviceId: name, instanceId: name }, companyId: name, mode: 'company', fingerprint };
  return { identity: { key, publicKey, fingerprint }, peer };
}

function trust(expected: PeerIdentity) {
  let generation = 1, paired = true;
  return {
    async writer(_id: string, request: any) {
      if (request.action === 'changed') return;
      if (request.action === 'read') {
        return isDeepStrictEqual(expected.address, request.peer) ?
          { peer: expected, paired, version: 1, connectionGeneration: generation } : undefined;
      }
      const subject: TrustSubject = request.subject;
      if (!paired || checkPeerIdentity(expected, subject.peer, request.company)) throw localFailure('ACCESS_DENIED');
      if (request.action === 'reconnect' && subject.connectionGeneration > generation) {
        generation = subject.connectionGeneration;
        return { connectionGeneration: generation, trustVersion: 1 };
      }
      if (request.action !== 'require' || subject.connectionGeneration !== generation ||
          request.binding.connectionGeneration !== generation || request.binding.trustVersion !== 1) throw localFailure('WRITE_CONFLICT');
    },
    revoke() { paired = false; },
  };
}

it('uses the live paired control and binary block channels to copy a selected directory file and replay the original receipt', async () => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'rawdesk-workspace-s3-13-')));
  function store(name: string) {
    const root = join(directory, name), files = join(directory, name + '-files');
    mkdirSync(root); mkdirSync(files);
    writeFileSync(join(root, 'workspace-roots.json'), JSON.stringify([{ rootId: 'docs', ownerDeviceId: name, localPath: files }]));
    return { endpoint: { instanceId: name, instanceRoot: root }, files };
  }
  const a = identity('a'), b = identity('b'), left = store('a'), right = store('b');
  const leftTrust = trust(b.peer), rightTrust = trust(a.peer);
  let leftPair: Awaited<ReturnType<typeof startPairing>> | undefined;
  let rightPair: Awaited<ReturnType<typeof startPairing>> | undefined;
  let server: ReturnType<typeof createLanNode>;
  const leftHost = workspaceFilesHost(left.endpoint, directory, () => leftPair);
  const rightHost = workspaceFilesHost(right.endpoint, directory, () => rightPair);
  const leftReceive = leftHost.remote(a.peer.address);
  const offsets: number[] = [];
  let interrupt = true;
  const settings = (companyId: string) => ({ companyId, host: '127.0.0.1', port: 0, loopback: true });
  const address = (holder: InstanceAddress, relativePath = '.') => ({ holder, rootId: 'docs', relativePath });
  const wire = (target: InstanceAddress, method: string, params: Record<string, unknown>): WireCommandEnvelope =>
    ({ target, method, params, commandId: randomUUID(), protocolMajor: 1 });
  const signal = AbortSignal.timeout(4500);
  try {
    rightPair = await startPairing(right.endpoint, { address: b.peer.address, kind: 'test', mode: 'company' }, {
      identity: { open: () => b.identity }, settings: settings('b'), remote: rightHost.remote(b.peer.address),
      bindListener: async node => { server = node; return 0; },
    });
    rightPair.bind(rightTrust.writer, () => ['b']);
    leftPair = await startPairing(left.endpoint, { address: a.peer.address, kind: 'test', mode: 'company' }, {
      identity: { open: () => a.identity }, settings: settings('a'), remote: {
        operations: leftReceive.operations,
        deliver(kind, request, hello, signal, bytes) {
          if (request.method === 'workspaces.copyBlock') {
            const offset = (request.params.header as { chunk: { offset: number } }).chunk.offset;
            offsets.push(offset);
            if (offset > 0 && interrupt) {
              interrupt = false;
              throw localFailure('HOST_OFFLINE', request.commandId);
            }
          }
          return leftReceive.deliver(kind, request, hello, signal, bytes);
        },
      },
      bindListener: async () => 0,
      dial() {
        const [client, receive] = duplexPair();
        client.once('close', () => receive.destroy()); receive.once('close', () => client.destroy());
        server.acceptStream(receive);
        return client;
      },
    });
    leftPair.bind(leftTrust.writer, () => ['a']);
    const connect = wire(a.peer.address, 'pairing.connect', { address: 'wss://127.0.0.1:4310', peer: b.peer });
    await expect(leftPair.local('command', connect, a.peer.address, signal)[Symbol.asyncIterator]().next())
      .resolves.toMatchObject({ value: { connected: true } });
    const peer = await leftPair.workspacePeer(b.peer.address, 'a');
    expect(peer.connectionGeneration).toBe(2);
    const route = (inner: WireCommandEnvelope, kind: 'Read' | 'Write') => ({
      ...inner, method: 'workspaces.route' + kind, params: { wire: inner, companyId: 'a', ...(kind === 'Write' && { occurrence: '2'.repeat(64) }) },
    });

    const selected = Buffer.concat([Buffer.alloc(270_000, 65), Buffer.from('selected end')]);
    writeFileSync(join(right.files, 'selected.txt'), selected);
    writeFileSync(join(right.files, 'unselected.txt'), 'keep on source');
    const list = wire(b.peer.address, 'workspaces.list', address(b.peer.address));
    const page = await peer.client.query(route(list, 'Read'), signal) as WorkspaceListing;
    expect(page.position.connectionGeneration).toBe(2);
    const read = wire(b.peer.address, 'workspaces.read', { location: address(b.peer.address, 'selected.txt') });
    const file = await peer.client.query(route(read, 'Read'), signal) as WorkspaceFileContents;
    const params: TransferWorkspaceParams = { source: page.revision!, files: [file.revision], destination: address(a.peer.address) };
    const transfer = wire(b.peer.address, 'workspaces.transfer', params);
    expect(await peer.client.command(route(transfer, 'Write'), signal)).toMatchObject({ state: 'transferring' });
    const receipt = await peer.client.command(route(transfer, 'Write'), signal) as WorkspaceTransferReceipt;
    expect(checkWorkspaceTransferReceipt({ commandId: transfer.commandId, params }, receipt)).toBeUndefined();
    expect(receipt.state).toBe('received');
    expect(receipt.chunks[0]?.received).toHaveLength(2);
    expect(offsets).toEqual([0, 262_144, 262_144]);
    expect(receipt.chunks[0]?.readableAs?.version.holder).toEqual(a.peer.address);
    expect(readFileSync(join(left.files, 'selected.txt'))).toEqual(selected);
    expect(readFileSync(join(right.files, 'selected.txt'))).toEqual(selected);
    expect(() => readFileSync(join(left.files, 'unselected.txt'))).toThrow(/ENOENT/);
    expect(await peer.client.command(route(transfer, 'Write'), signal)).toEqual(receipt);
    rightTrust.revoke();
    await expect(peer.client.query(route(list, 'Read'), signal)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  } finally {
    await Promise.all([leftPair?.close(), rightPair?.close()]);
    await Promise.all([leftHost.close(), rightHost.close()]);
    rmSync(directory, { recursive: true, force: true });
  }
});
