import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson, type CompanyAddress, type ErrorCode, type InstanceAddress, type RequestEnvelope } from '@rawdesk/contracts/base';
import { checkPeerIdentity, trustChallengeRequest, type DevicePairParams, type DeviceUnpairParams,
  type TrustSubject } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { isChallengeControl, ownerChallengeBytes, type DeviceChallengeRequest, type DeviceOwnerChallenge,
  type LocalOwnerControl, type OwnerAudit, type OwnerChangeReceipt, type OwnerDecision } from '@rawdesk/contracts/owner';
import { readLocalIdentity, type LocalEndpoint } from '@rawdesk/device-transport/local';
import { deviceTrustLog, peerKey, type AppliedEntry } from './device-trust-log.js';
import { pairingCodes } from './pairing-code.js';

type Target = InstanceAddress & { companyId?: never };
type Issue = RequestEnvelope<'owner.challenge', Target, DeviceChallengeRequest>;
type Change = (RequestEnvelope<'devices.pair', Target, DevicePairParams> |
  RequestEnvelope<'devices.unpair', Target, DeviceUnpairParams>) & { expectedVersion: number };
type Caller = Omit<LocalOwnerControl, 'principal'> & { principal: 'owner' | 'role' | 'device' };

const valid = getValidator();
const digest = (bytes: string) => createHash('sha256').update(bytes).digest('hex');

function registration(root: string) {
  let record;
  try { record = JSON.parse(readFileSync(join(root, 'owner-control.json'), 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  if (typeof record?.controlId !== 'string' || !/^[\x00-\x7f]{1,128}$/.test(record.controlId) || typeof record.publicKey !== 'string') return;
  const point = Buffer.from(record.publicKey, 'base64');
  if (point.length !== 65 || point[0] !== 4 || point.toString('base64') !== record.publicKey) return;
  const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
    x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
  return { controlId: record.controlId as string, publicKey };
}

function failure(code: ErrorCode, location: string, correlationId: string) {
  const retry = code === 'WRITE_CONFLICT' ? 'reconcileFirst' : code === 'INVALID_ARGUMENT' ? 'correctInput' : 'none';
  return { error: { code, location, correlationId, retry } };
}

function resultOf(entry: AppliedEntry) {
  return entry.kind === 'challenge' ? structuredClone(entry.challenge) :
    { decisionId: entry.decision.decisionId, version: entry.decision.targetVersion + 1 };
}

// Owned by the one local supervisor. The listener supplies the authenticated
// caller separately from the wire request. No engine or company store is opened.
export function openDeviceTrust(endpoint: LocalEndpoint, now = Date.now) {
  const { instance } = readLocalIdentity(endpoint);
  const log = deviceTrustLog(endpoint.instanceRoot, instance);
  const codes = pairingCodes(now);
  const exchanges = new Map<string, { pairingId: string; expiresAtMs: number; subject: TrustSubject; trustVersion: number }>();

  function observe(accepted: ReturnType<typeof codes.exchange>) {
    log.requireOpen();
    const { subject } = accepted;
    if (!getValidator('#/definitions/TrustSubject')(subject)) throw failure('PEER_IDENTITY_MISMATCH', 'devices.pairing.subject', randomUUID());
    const id = peerKey(subject.peer.address);
    const retained = log.peers.get(id);
    const previous = exchanges.get(id);
    if (subject.connectionGeneration <= (retained?.subject.connectionGeneration ?? -1) ||
        subject.connectionGeneration < (previous?.subject.connectionGeneration ?? -1))
      throw failure('WRITE_CONFLICT', 'devices.connectionGeneration', randomUUID());
    if (previous?.pairingId === accepted.pairingId) {
      if (!isDeepStrictEqual(previous.subject, subject)) throw failure('PEER_IDENTITY_MISMATCH', 'devices.pairing.subject', randomUUID());
      return;
    }
    exchanges.set(id, { ...structuredClone(accepted), trustVersion: retained?.version ?? 0, expiresAtMs: now() + 60_000 });
  }

  function command(control: Caller, wire: Issue | Change) {
    log.requireOpen();
    const { commandId, method, target } = wire;
    const at = now();
    const approvedKey = registration(endpoint.instanceRoot);
    const checked = control.principal === 'owner' && approvedKey?.controlId === control.controlId &&
      isDeepStrictEqual(control.address, instance);
    const peer = method === 'owner.challenge' ? undefined : wire.params?.subject?.peer?.address;
    const targetRef = method === 'owner.challenge' ? wire.params?.targetId : peer && 'devices.trust:' + peerKey(peer);
    const audit = (version: number, decisionId?: string): OwnerAudit => ({
      auditId: randomUUID(), commandId, identityKind: control.principal === 'role' ? 'role' : 'owner',
      subjectId: control.controlId, operation: method, targetRef: targetRef || 'devices.trust', authorizationVersion: version,
      result: decisionId ? 'applied' : 'denied', ...(checked && { controlId: control.controlId }), ...(decisionId && { decisionId }),
    });
    function deny(code: ErrorCode, location: string): never {
      // A paired device has no owner audit identity. Its TLS key is never a control.
      if (control.principal !== 'device') log.append({ kind: 'denied', audit: audit(
        peer ? log.peers.get(peerKey(peer))?.version ?? 0 : 0) });
      throw failure(code, location, commandId);
    }
    if (!checked || !approvedKey) deny('ACCESS_DENIED', 'owner.control');
    if (!isDeepStrictEqual(target, instance)) deny('INSTANCE_MISMATCH', 'owner.instance');
    if (!valid(wire) || !['owner.challenge', 'devices.pair', 'devices.unpair'].includes(method)) deny('INVALID_ARGUMENT', 'devices.trust');
    const binding = { controlId: control.controlId, commandId, digest: digest(canonicalJson(wire)) };
    const cached = log.requests.get(commandId);
    if (cached) {
      if (cached.entry.controlId !== control.controlId) deny('ACCESS_DENIED', 'owner.control');
      if (cached.entry.digest !== binding.digest) deny('WRITE_CONFLICT', 'commandId');
      return { status: 'applied' as const, commandId, commitSequence: cached.sequence, result: resultOf(cached.entry) };
    }
    let entry: AppliedEntry;
    if (wire.method === 'owner.challenge') {
      const challenge: DeviceOwnerChallenge = { kind: 'device', device: { ...instance }, controlId: control.controlId,
        challengeId: randomBytes(32).toString('base64url'), request: structuredClone(wire.params), expiresAtMs: at + 60_000 };
      entry = { kind: 'challenge', ...binding, challenge };
    } else {
      const { subject, proof: { challenge, signature } } = wire.params;
      const expected = trustChallengeRequest(wire);
      if (!isChallengeControl(control, target, challenge) || !isDeepStrictEqual(log.challenges.get(challenge.challengeId), challenge) ||
          challenge.expiresAtMs <= at || !isDeepStrictEqual(challenge.request, expected)) deny('ACCESS_DENIED', 'owner.challenge.binding');
      const bytes = Buffer.from(signature, 'base64');
      if (bytes.toString('base64') !== signature || !verify('sha256', ownerChallengeBytes(challenge), approvedKey.publicKey, bytes))
        deny('ACCESS_DENIED', 'owner.proof.signature');
      const id = peerKey(subject.peer.address);
      const retained = log.peers.get(id);
      if (wire.expectedVersion !== (retained?.version ?? 0)) deny('WRITE_CONFLICT', 'expectedVersion');
      if (wire.method === 'devices.pair') {
        if (retained && subject.connectionGeneration <= retained.subject.connectionGeneration) deny('WRITE_CONFLICT', 'devices.connectionGeneration');
        const pending = exchanges.get(id);
        if (!pending || pending.pairingId !== wire.params.pairingId || pending.trustVersion !== wire.expectedVersion ||
            pending.expiresAtMs <= at) deny('ACCESS_DENIED', 'devices.pairing');
        if (!isDeepStrictEqual(pending.subject, subject)) deny('PEER_IDENTITY_MISMATCH', 'devices.pairing.subject');
      } else {
        if (!retained?.paired) deny('ACCESS_DENIED', 'devices.trust');
        if (subject.connectionGeneration !== retained.subject.connectionGeneration) deny('WRITE_CONFLICT', 'devices.connectionGeneration');
        if (!isDeepStrictEqual(subject.peer, retained.subject.peer)) deny('PEER_IDENTITY_MISMATCH', 'devices.trust.peer');
      }
      const decision: OwnerDecision = { ...expected, challengeId: challenge.challengeId, decisionId: randomUUID(),
        controlId: control.controlId, commandId, decidedAtMs: at };
      entry = { kind: 'decision', ...binding, decision, subject: structuredClone(subject), paired: wire.method === 'devices.pair',
        audit: audit(wire.expectedVersion, decision.decisionId) };
    }
    const commitSequence = log.append(entry);
    if (entry.kind === 'decision') exchanges.delete(peerKey(entry.subject.peer.address));
    return { status: 'applied' as const, commandId, commitSequence, result: resultOf(entry) };
  }

  function trustedPeer(subject: TrustSubject, company: CompanyAddress) {
    log.requireOpen();
    const record = log.peers.get(peerKey(subject.peer.address));
    if (!record?.paired) throw failure('ACCESS_DENIED', 'devices.trust', randomUUID());
    if (checkPeerIdentity(record.subject.peer, subject.peer, company)) throw failure('PEER_IDENTITY_MISMATCH', 'devices.trust.peer', randomUUID());
    return record;
  }

  return {
    issueCode: codes.issue, observe, command, close: log.close,
    exchange(code: string, subject: TrustSubject) {
      const accepted = codes.exchange(code, subject);
      observe(accepted);
      return accepted;
    },
    disconnect(peer: InstanceAddress, pairingId: string) {
      const id = peerKey(peer);
      if (exchanges.get(id)?.pairingId === pairingId) exchanges.delete(id);
    },
    localControl(caller: { principal: Caller['principal']; source: InstanceAddress }): LocalOwnerControl {
      log.requireOpen();
      const registered = registration(endpoint.instanceRoot);
      if (caller.principal !== 'owner' || !registered || !isDeepStrictEqual(caller.source, instance)) throw failure('ACCESS_DENIED', 'owner.control', randomUUID());
      return { principal: 'owner', controlId: registered.controlId, address: caller.source };
    },
    async issue(control: LocalOwnerControl, wire: Issue) { return command(control, wire).result as DeviceOwnerChallenge; },
    async consume(control: LocalOwnerControl, wire: Change) { return command(control, wire).result as OwnerChangeReceipt; },
    read(peer: InstanceAddress) { log.requireOpen(); return structuredClone(log.peers.get(peerKey(peer))); },
    reconnect(subject: TrustSubject, company: CompanyAddress) {
      const record = trustedPeer(subject, company);
      if (!Number.isSafeInteger(subject.connectionGeneration) || subject.connectionGeneration <= record.subject.connectionGeneration)
        throw failure('WRITE_CONFLICT', 'devices.connectionGeneration', randomUUID());
      log.append({ kind: 'connection', peer: subject.peer.address, connectionGeneration: subject.connectionGeneration });
      return { trustVersion: record.version, connectionGeneration: subject.connectionGeneration };
    },
    requirePeer(subject: TrustSubject, company: CompanyAddress, link: { connectionGeneration: number; trustVersion: number }) {
      const record = trustedPeer(subject, company);
      if (record.version !== link.trustVersion) throw failure('WRITE_CONFLICT', 'devices.trust.version', randomUUID());
      if (subject.connectionGeneration !== link.connectionGeneration || link.connectionGeneration !== record.subject.connectionGeneration)
        throw failure('WRITE_CONFLICT', 'devices.connectionGeneration', randomUUID());
      return record.version;
    },
  };
}
