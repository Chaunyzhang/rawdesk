import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { WorldAddress, InstanceAddress } from '@rawdesk/contracts/base';
import type { DeviceObservation, DeviceSnapshot, PeerIdentity, StatusParams, TrustSubject } from '@rawdesk/contracts/devices';

export type RegisteredPeer = TrustSubject & { paired: boolean; version: number };
export const peerId = (peer: InstanceAddress) => JSON.stringify([peer.deviceId, peer.instanceId]);

export function unknownObservation(subject: TrustSubject, trustVersion: number, reason: string): DeviceObservation {
  return { peer: subject.peer, trustVersion, state: 'unknown', reason,
    ...(subject.connectionGeneration > 0 && { connectionGeneration: subject.connectionGeneration }) };
}

export function deviceSnapshot(target: InstanceAddress | WorldAddress, params: StatusParams,
  peers: readonly RegisteredPeer[], watermark: number, observations: readonly DeviceObservation[]): DeviceSnapshot {
  const devices = peers.filter(row => row.paired && (!params.peer || peerId(row.peer.address) === peerId(params.peer))).map(row => {
    const measured = observations.find(obs => isDeepStrictEqual(obs.peer, row.peer)
      && obs.trustVersion === row.version && obs.connectionGeneration === row.connectionGeneration);
    return measured ?? unknownObservation(row, row.version, 'connectionNotObserved');
  });
  return {
    devices, position: {
      target, filter: { ...params }, complete: true, snapshotId: randomUUID(), watermark,
      connectionGeneration: Math.max(1, ...devices.map(item => item.connectionGeneration ?? 0))
    }
  };
}

export function deviceRoutes(now = Date.now) {
  const known = new Map<string, DeviceObservation>();
  return {
    observations() { return [...known.values()].map(item => structuredClone(item)); },
    observed(peer: PeerIdentity, generation: number, trustVersion: number, state: DeviceObservation['state'],
      metrics: Pick<DeviceObservation, 'availableMemoryBytes' | 'activeSessions' | 'reason' | 'reservedBytes' | 'queuedLaunchIds' | 'logins'> = {}) {
      const id = peerId(peer.address), prior = known.get(id);
      if (prior && (prior.trustVersion > trustVersion || (prior.trustVersion === trustVersion && (prior.connectionGeneration ?? 0) > generation))) return;
      if (prior?.trustVersion === trustVersion && prior.connectionGeneration === generation && prior.state === 'offline' && state === 'online') return;
      // The name a peer reported stays across reconnects of the same peer: it is not a measurement of the link.
      const name = prior && isDeepStrictEqual(prior.peer, peer) ? prior.name : undefined;
      const item = { peer, trustVersion, connectionGeneration: generation, state, observedAtMs: now(), ...metrics,
        ...(name !== undefined && { name }) };
      known.set(id, structuredClone(item));
      return item;
    },
    // Records the name the peer reported on this link. A later link or trust version has replaced it.
    named(peer: PeerIdentity, generation: number, trustVersion: number, name: string) {
      const prior = known.get(peerId(peer.address));
      if (!prior || !isDeepStrictEqual(prior.peer, peer) || prior.trustVersion !== trustVersion || prior.connectionGeneration !== generation) return;
      if (prior.name === name) return;
      const item = { ...prior, name };
      known.set(peerId(peer.address), structuredClone(item));
      return item;
    },
  };
}
