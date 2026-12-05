import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import type { CompanyAddress, InstanceAddress } from '@rawdesk/contracts/base';
import type { DeviceObservation, DeviceSnapshot, PeerIdentity, StatusParams, TrustSubject } from '@rawdesk/contracts/devices';

export type RegisteredPeer = TrustSubject & { paired: boolean; version: number };
export const peerId = (peer: InstanceAddress) => JSON.stringify([peer.deviceId, peer.instanceId]);

export function deviceSnapshot(target: InstanceAddress | CompanyAddress, params: StatusParams,
  peers: readonly RegisteredPeer[], watermark: number, observations: readonly DeviceObservation[]): DeviceSnapshot {
  const devices = peers.filter(row => row.paired && (!params.peer || peerId(row.peer.address) === peerId(params.peer))).map(row => {
    const measured = observations.find(obs => isDeepStrictEqual(obs.peer, row.peer)
      && obs.trustVersion === row.version && obs.connectionGeneration === row.connectionGeneration);
    return measured ?? {
      peer: row.peer, trustVersion: row.version, connectionGeneration: row.connectionGeneration,
      state: 'unknown' as const, reason: 'connectionNotObserved'
    };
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
      metrics: Pick<DeviceObservation, 'availableMemoryBytes' | 'activeSessions' | 'reason'> = {}) {
      const id = peerId(peer.address), prior = known.get(id);
      if (prior && (prior.trustVersion > trustVersion || (prior.trustVersion === trustVersion && (prior.connectionGeneration ?? 0) > generation))) return;
      const item = { peer, trustVersion, connectionGeneration: generation, state, observedAtMs: now(), ...metrics };
      known.set(id, structuredClone(item));
      return item;
    },
  };
}
