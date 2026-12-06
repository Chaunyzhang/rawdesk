import { generateKeyPairSync } from 'node:crypto';
import { checkPeerIdentity, type PeerIdentity } from '@rawdesk/contracts/devices';
import type { LanPorts } from '@rawdesk/device-transport/lan';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';

export function identity() {
  const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pub.export({ type: 'spki', format: 'der' });
  return { key, publicKey, fingerprint: spkiFingerprint(publicKey) };
}
export function trust(peer: PeerIdentity, handlers: Pick<LanPorts, 'operations'|'deliver'>): LanPorts {
  let generation = 1;
  return { ...handlers, read: () => ({ peer, paired: true, version: 1, connectionGeneration: generation }),
    reconnect(subject, company) {
      if (checkPeerIdentity(peer, subject.peer, company) || subject.connectionGeneration <= generation) throw Error('Wrong peer');
      generation = subject.connectionGeneration; return { trustVersion: 1, connectionGeneration: generation };
    },
    require(subject, company, binding) {
      if (checkPeerIdentity(peer, subject.peer, company) || subject.connectionGeneration !== generation ||
          binding.trustVersion !== 1 || binding.connectionGeneration !== generation) throw Error('Stale link');
    }, changed() {}, exchange() { throw Error('Unpaired'); }, observe() {}, disconnect() {} };
}
