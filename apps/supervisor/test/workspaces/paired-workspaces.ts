import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { devNull, tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { isDeepStrictEqual } from 'node:util';
import type { InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, type PeerIdentity, type TrustSubject } from '@rawdesk/contracts/devices';
import type { createLanNode } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { startPairing, type PairOptions } from '../../src/pairing.js';
import { workspaceFilesHost } from '../../src/workspace-files.js';

type Remote = NonNullable<PairOptions['remote']>;
export const address = (holder: InstanceAddress, relativePath = '.') => ({ holder, rootId: 'docs', relativePath });
export const wire = (target: InstanceAddress, method: string, params: Record<string, unknown>): WireCommandEnvelope =>
  ({ target, method, params, commandId: randomUUID(), protocolMajor: 1 });
export function route(inner: WireCommandEnvelope, kind: 'Read' | 'Write', worldId = 'a'): WireCommandEnvelope {
  return { ...inner, method: 'workspaces.route' + kind, params: { wire: inner, worldId,
    ...(kind === 'Write' && { occurrence: createHash('sha256').update(inner.commandId).digest('hex') }) } };
}

function identity(name: string) {
  const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pub.export({ type: 'spki', format: 'der' }), fingerprint = spkiFingerprint(publicKey);
  const peer: PeerIdentity = { address: { deviceId: name, instanceId: name }, worldId: name, mode: 'world', fingerprint };
  return { identity: { key, publicKey, fingerprint }, peer };
}

export function workspaceNetwork() {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'rawdesk-workspace-s3-13-')));
  const servers = new Map<string, ReturnType<typeof createLanNode>>();
  const cleanup: (() => Promise<void>)[] = [];
  let port = 4310;
  return {
    async start(name: string, wrap?: (remote: Remote) => Remote) {
      const here = identity(name), instanceRoot = join(directory, name), files = join(directory, name + '-files');
      mkdirSync(instanceRoot); mkdirSync(files);
      const configPath = join(instanceRoot, 'workspace-roots.json');
      writeFileSync(configPath, JSON.stringify([{ rootId: 'docs', ownerDeviceId: name, localPath: files }]));
      const endpoint = { instanceId: name, instanceRoot };
      let pairing: Awaited<ReturnType<typeof startPairing>> | undefined;
      const host = workspaceFilesHost(endpoint, directory, () => pairing, { testSkipSync: true });
      cleanup.push(async () => { await pairing?.close(); await host.close(); });
      const remote = host.remote(here.peer.address);
      const url = 'wss://127.0.0.1:' + ++port + '/';
      pairing = await startPairing(endpoint, { address: here.peer.address, kind: 'test', mode: 'world' }, {
        identity: { open: () => here.identity }, settings: { worldId: name, host: '127.0.0.1', port, loopback: true },
        remote: wrap?.(remote) ?? remote,
        bindListener: async node => { servers.set(url, node); return port; },
        dial(target) {
          const server = servers.get(target.href);
          if (!server) throw localFailure('HOST_OFFLINE');
          const [client, receive] = duplexPair();
          client.once('close', () => receive.destroy()); receive.once('close', () => client.destroy());
          server.acceptStream(receive);
          return client;
        },
      });
      const peers = new Map<string, { peer: PeerIdentity; paired: boolean; connectionGeneration: number; version: number }>();
      pairing.bind(async (_id, request: any) => {
        if (request.action === 'changed') return;
        if (request.action === 'read') {
          const found = peers.get(request.peer.deviceId);
          return found && isDeepStrictEqual(found.peer.address, request.peer) ? found : undefined;
        }
        const subject: TrustSubject = request.subject;
        const found = peers.get(subject.peer.address.deviceId);
        if (!found?.paired || checkPeerIdentity(found.peer, subject.peer, request.world)) throw localFailure('ACCESS_DENIED');
        if (request.action === 'reconnect' && subject.connectionGeneration > found.connectionGeneration) {
          found.connectionGeneration = subject.connectionGeneration;
          return { connectionGeneration: found.connectionGeneration, trustVersion: found.version };
        }
        if (request.action !== 'require' || subject.connectionGeneration !== found.connectionGeneration ||
            request.binding.connectionGeneration !== found.connectionGeneration || request.binding.trustVersion !== found.version)
          throw localFailure('WRITE_CONFLICT');
      }, () => [name]);
      return {
        peer: here.peer, files, endpoint, pairing, url, configPath,
        enroll(peer: PeerIdentity) { peers.set(peer.address.deviceId, { peer, paired: true, connectionGeneration: 1, version: 1 }); },
        revoke(peer: PeerIdentity) { peers.get(peer.address.deviceId)!.paired = false; },
        async connect(target: { url: string; peer: PeerIdentity; enroll(peer: PeerIdentity): void }, signal: AbortSignal) {
          this.enroll(target.peer);
          target.enroll(here.peer);
          for await (const _ of pairing!.local('command', wire(here.peer.address, 'pairing.connect', {
            address: target.url, peer: target.peer,
          }), here.peer.address, signal)) {}
          return pairing!.workspacePeer(target.peer.address, name);
        },
      };
    },
    async close() {
      try { await Promise.all(cleanup.map(close => close())); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    },
  };
}

export function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull } }).trim();
}

export function repository(cwd: string) {
  git(cwd, 'init', '--initial-branch=main', '--template=');
  git(cwd, 'config', 'user.email', 'fixture@example.invalid');
  git(cwd, 'config', 'user.name', 'Fixture');
}

export function incoming(instanceRoot: string) {
  const db = new DatabaseSync(join(instanceRoot, 'workspace-files', 'transfers.sqlite'), { readOnly: true });
  try { return db.prepare('SELECT receipt FROM incoming ORDER BY rowid').all().map(row => JSON.parse(String(row.receipt))); }
  finally { db.close(); }
}
