import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { checkPeerIdentity, sameInstance, type PeerIdentity } from '@rawdesk/contracts/devices';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { createLanNode } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import type { DialStream } from '@rawdesk/device-transport/pair-channel';
import { peerArtifactRoutes, withArtifactRoutes } from '../../../src/peer-artifacts.js';
import { peerMailRoutes } from '../../../src/peer-mail.js';
import { startPairing } from '../../../src/pairing.js';
import type { WriterCall } from '../../../src/runtime/engine-control.js';
import { identity } from '../task-17/lan-fixture.js';

export function companyKeys({ companyId, ...address }: CompanyAddress) {
  const keys = identity();
  const peer: PeerIdentity = { mode: 'company', companyId, address, fingerprint: keys.fingerprint };
  return { keys, peer };
}
export function dial(node: ReturnType<typeof createLanNode>): DialStream {
  return () => {
    const [local, remote] = duplexPair();
    local.once('close', () => remote.destroy());
    remote.once('close', () => local.destroy());
    node.acceptStream(remote);
    return local;
  };
}
export async function endpoint(root: string, local: ReturnType<typeof companyKeys>, trusted: PeerIdentity,
  receive: WriterCall, options: { dial?: DialStream; old?: boolean; reconnect?(gen: number): Promise<unknown> } = {}) {
  const { address, companyId } = local.peer;
  const company = { ...address, companyId: companyId! };
  const instanceRoot = join(root, address.instanceId);
  const mail = peerMailRoutes(), chunks = peerArtifactRoutes(instanceRoot);
  let node!: ReturnType<typeof createLanNode>;
  let generation = 1;
  const pairing = await startPairing({ instanceId: address.instanceId, instanceRoot }, { address, mode: 'company', kind: 'test' },
    { identity: { open: () => local.keys }, settings: { host: '127.0.0.1', port: 0, loopback: true, companyId: company.companyId },
      companyRemote: options.old ? mail.remote : withArtifactRoutes(mail.remote, chunks.remote),
      ...(options.dial && { dial: options.dial }), bindListener: async n => { node = n; return 0; } });
  pairing.bind(async (_id, request) => {
    const { action, subject, binding, company, peer } = request as any;
    if (action === 'read') return peer && sameInstance(trusted.address, peer)
      ? { peer: trusted, paired: true, version: 1, connectionGeneration: generation } : undefined;
    if (action === 'changed') return;
    if (!subject || checkPeerIdentity(trusted, subject.peer, company)) throw localFailure('PEER_IDENTITY_MISMATCH');
    if (action === 'require' && binding.trustVersion === 1 && binding.connectionGeneration === generation &&
        subject.connectionGeneration === generation) return 1;
    if (action === 'reconnect' && subject.connectionGeneration > generation) {
      generation = subject.connectionGeneration;
      await options.reconnect?.(generation);
      return { connectionGeneration: generation, trustVersion: 1 };
    }
    throw localFailure('WRITE_CONFLICT');
  }, () => [company.companyId]);
  const writer = { company, engineLaunchId: 'initial', writerEpoch: 1, build: { buildId: 'proof', artifactDigest: 'a'.repeat(64) } };
  const writers = new Map([[company.companyId, writer]]);
  const transfers = new Map<string, PromiseWithResolvers<WriterIdentity>>();
  mail.bind(pairing, writers, transfers, receive, id => writers.get(id));
  const dispatch = chunks.bind(pairing, writers, transfers, receive, id => writers.get(id));
  return { node, pairing, dispatch, writers, transfers, writer };
}
