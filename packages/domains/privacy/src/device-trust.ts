import { isDeepStrictEqual } from 'node:util';
import type { CompanyAddress, InstanceAddress } from '@rawdesk/contracts/base';
import { checkPeerIdentity, type TrustSubject } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import type { OwnerDecision } from '@rawdesk/contracts/owner';
import type { PrivacyReader } from './grant.js';

export const trustRef = ({ deviceId, instanceId }: InstanceAddress) =>
  ({ domain: 'devices.trust', id: JSON.stringify([deviceId, instanceId]) });

type PairingExchange = { pairingId: string; subject: TrustSubject };

export type TrustRecord = TrustSubject & { paired: boolean; decisionId: string };

function connectionRef(peer: InstanceAddress) {
  return { ...trustRef(peer), domain: 'devices.connection' };
}

export function readCompanyTrust(tx: PrivacyReader, peer: InstanceAddress) {
  const row = tx.readRow(trustRef(peer));
  if (!row) return;
  const record = row.value as TrustRecord;
  const link = tx.readRow(connectionRef(peer))?.value;
  const connectionGeneration = link?.trustVersion === row.version ? Number(link.connectionGeneration) : record.connectionGeneration;
  return { ...record, version: row.version, connectionGeneration };
}

function deny(code: 'ACCESS_DENIED' | 'PEER_IDENTITY_MISMATCH' | 'WRITE_CONFLICT', location: string): never {
  throw Object.assign(new Error(location), { code, location });
}

function requireExecutorScope(subject: TrustSubject, company: CompanyAddress) {
  const { peer } = subject;
  if (peer.mode === 'executor' && checkPeerIdentity(peer, peer, company))
    deny('PEER_IDENTITY_MISMATCH', 'devices.pairing.subject');
}

// Scoped to one company's active writer. The authenticated channel installs
// its observed exchange and releases it on disconnect. Restart drops pending
// exchanges; committed trust and its revocation stay in the company database.
export function companyPairings(company: CompanyAddress, now = Date.now) {
  const exchanges = new Map<string, PairingExchange & { trustVersion: number; expiresAtMs: number }>();
  return {
    observe(tx: PrivacyReader, exchange: PairingExchange) {
      if (!isDeepStrictEqual(tx.company, company) || !getValidator('#/definitions/TrustSubject')(exchange.subject))
        deny('PEER_IDENTITY_MISMATCH', 'devices.pairing.subject');
      requireExecutorScope(exchange.subject, tx.company);
      const ref = trustRef(exchange.subject.peer.address);
      const current = readCompanyTrust(tx, exchange.subject.peer.address);
      const previous = exchanges.get(ref.id);
      const generation = exchange.subject.connectionGeneration;
      const at = now();
      if (generation <= (current?.connectionGeneration ?? -1) || (previous && previous.expiresAtMs > at && generation < previous.subject.connectionGeneration))
        deny('WRITE_CONFLICT', 'devices.connectionGeneration');
      if (previous?.pairingId === exchange.pairingId) {
        if (previous.expiresAtMs <= at) deny('ACCESS_DENIED', 'devices.pairing');
        if (!isDeepStrictEqual(previous.subject, exchange.subject)) deny('PEER_IDENTITY_MISMATCH', 'devices.pairing.subject');
        return;
      }
      exchanges.set(ref.id, { pairingId: exchange.pairingId, subject: structuredClone(exchange.subject),
        trustVersion: current?.version ?? 0, expiresAtMs: at + 60_000 });
    },
    disconnect(peer: InstanceAddress, pairingId: string) {
      const { id } = trustRef(peer);
      if (exchanges.get(id)?.pairingId === pairingId) exchanges.delete(id);
    },
    current(target: CompanyAddress, peer: InstanceAddress) {
      if (isDeepStrictEqual(target, company)) return structuredClone(exchanges.get(trustRef(peer).id));
    },
  };
}

export function changeCompanyTrust(tx: PrivacyReader, subject: TrustSubject, pairingId: string | undefined,
  decision: OwnerDecision, pairings: ReturnType<typeof companyPairings>) {
  const ref = trustRef(subject.peer.address);
  const current = readCompanyTrust(tx, subject.peer.address);
  const version = current?.version ?? 0;
  const paired = decision.operation === 'devices.pair';
  if ((!paired && decision.operation !== 'devices.unpair') || decision.targetId !== ref.domain + ':' + ref.id)
    deny('ACCESS_DENIED', 'owner.proof.target');
  if (decision.targetVersion !== version) deny('WRITE_CONFLICT', 'expectedVersion');
  if (paired) {
    requireExecutorScope(subject, tx.company);
    if (current && subject.connectionGeneration <= current.connectionGeneration) deny('WRITE_CONFLICT', 'devices.connectionGeneration');
    const exchange = pairings.current(tx.company, subject.peer.address);
    if (!pairingId || !exchange || exchange.pairingId !== pairingId || exchange.trustVersion !== version ||
        exchange.expiresAtMs <= decision.decidedAtMs) deny('ACCESS_DENIED', 'devices.pairing');
    if (!isDeepStrictEqual(exchange.subject, subject)) deny('PEER_IDENTITY_MISMATCH', 'devices.pairing.subject');
  } else {
    if (!current?.paired) deny('ACCESS_DENIED', 'devices.trust');
    if (current.connectionGeneration !== subject.connectionGeneration) deny('WRITE_CONFLICT', 'devices.connectionGeneration');
    if (!isDeepStrictEqual(current.peer, subject.peer)) deny('PEER_IDENTITY_MISMATCH', 'devices.trust.peer');
  }
  return { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: {
    ...subject, paired, decisionId: decision.decisionId,
  } satisfies TrustRecord } }] };
}

function trustedPeer(tx: PrivacyReader, subject: TrustSubject, company: CompanyAddress) {
  const record = readCompanyTrust(tx, subject.peer.address);
  if (!record?.paired) deny('ACCESS_DENIED', 'devices.trust');
  if ((record.peer.mode === 'executor' && !isDeepStrictEqual(tx.company, company)) ||
      checkPeerIdentity(record.peer, subject.peer, company)) deny('PEER_IDENTITY_MISMATCH', 'devices.trust.peer');
  return record;
}

// The company writer applies this change after authenticating a new connection.
// Its generation survives disconnect without changing the owner's grant version.
export function reconnectCompanyPeer(tx: PrivacyReader, subject: TrustSubject, company: CompanyAddress) {
  const record = trustedPeer(tx, subject, company);
  if (!Number.isSafeInteger(subject.connectionGeneration) || subject.connectionGeneration <= record.connectionGeneration)
    deny('WRITE_CONFLICT', 'devices.connectionGeneration');
  const ref = connectionRef(subject.peer.address);
  const version = tx.readRow(ref)?.version ?? 0;
  return { rows: [{ ref, expectedVersion: version, next: { version: version + 1, value: {
    connectionGeneration: subject.connectionGeneration, trustVersion: record.version,
  } } }] };
}

export function requireCompanyPeer(tx: PrivacyReader, subject: TrustSubject, company: CompanyAddress,
  link: { connectionGeneration: number; trustVersion: number }) {
  const record = trustedPeer(tx, subject, company);
  if (record.version !== link.trustVersion) deny('WRITE_CONFLICT', 'devices.trust.version');
  if (subject.connectionGeneration !== link.connectionGeneration || link.connectionGeneration !== record.connectionGeneration)
    deny('WRITE_CONFLICT', 'devices.connectionGeneration');
  return record.version;
}
