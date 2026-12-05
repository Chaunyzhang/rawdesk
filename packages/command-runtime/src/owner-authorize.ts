import { createHash, randomBytes, randomUUID, verify, type KeyObject } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  CompanyAddress, ErrorCode, FailedReceipt, InstanceAddress, Receipt, RequestEnvelope, WireCommandEnvelope,
} from '@rawdesk/contracts/base';
import type { CompanyPairParams, CompanyUnpairParams } from '@rawdesk/contracts/devices';
import { getValidator as deviceSchema } from '@rawdesk/contracts/devices/validate';
import type {
  ChallengeRequest, ListGrantsParams, LocalOwnerControl, OwnerAudit, OwnerChallenge, OwnerChangeReceipt, OwnerDecision, SetResourceGrantParams, SignedProof,
} from '@rawdesk/contracts/owner';
import { changeCompanyTrust, trustRef, type companyPairings } from '@rawdesk/privacy/device-trust';
import { resolveGrantItems } from '@rawdesk/owner-inbox/item';
import { grantDomains, grantRef, grantTargetId, listGrants, setGrant, type GrantRowsSnapshot } from '@rawdesk/privacy/grant';
import { execute } from './execute.js';
import type { AuthenticatedCaller, DomainChanges, RowRef, TransactionPort, TransactionReader, WriteTransaction } from './ports.js';
import type { AuthenticatedOwnerControl, OwnerAuthorizationPort } from './round-ports.js';

// Supplied by the authenticated desktop connection and its installation registration.
// The command body never selects the verification key.
export interface RegisteredOwnerControl extends AuthenticatedOwnerControl {
  publicKey: KeyObject;
}

// Keep the desktop's display ID independent of the owning domain's storage key.
export interface OwnerTarget {
  targetId: string;
  row: RowRef;
}

// Wire values are JSON. Serializing sorted entries directly also orders integer-looking
// property names by UTF-16 code units, which rebuilding an ordinary JS object would undo.
export function canonicalOwnerJSON(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonicalOwnerJSON).join(',') + ']';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const object = value as Record<string, unknown>;
  const fields = Object.keys(object).sort().filter(key => object[key] !== undefined);
  return '{' + fields.map(key => JSON.stringify(key) + ':' + canonicalOwnerJSON(object[key])).join(',') + '}';
}

class OwnerDenial extends Error {
  constructor(readonly code: ErrorCode, readonly location: string) { super(location); }
}

const domainRetry = {
  NOT_FOUND: 'correctInput',
  INVALID_ARGUMENT: 'correctInput', ACCESS_DENIED: 'none', WRITE_CONFLICT: 'reconcileFirst',
  EFFECT_UNKNOWN: 'reconcileFirst', INSTANCE_MISMATCH: 'none', PEER_IDENTITY_MISMATCH: 'none', PROTOCOL_UNSUPPORTED: 'none',
  HOST_OFFLINE: 'sameCommand', ACCOUNT_LOGIN_REQUIRED: 'loginAgain', EXTERNAL_UNAVAILABLE: 'sameCommand',
} as const satisfies Record<ErrorCode, FailedReceipt['error']['retry']>;

function failed(commandId: string, code: ErrorCode, location: string): FailedReceipt {
  return { commandId, status: 'failed', error: { code, location, correlationId: commandId, retry: domainRetry[code] } };
}

export function challengeRequest(command: WireCommandEnvelope, targetId: string): ChallengeRequest {
  const { method, target, expectedVersion, params: { proof: _proof, ...params } } = command;
  if (expectedVersion === undefined || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    throw new OwnerDenial('INVALID_ARGUMENT', 'expectedVersion');
  }
  const operationDigest = createHash('sha256').update(canonicalOwnerJSON({ method, target, params, expectedVersion })).digest('hex');
  return { operation: method, operationDigest, targetId, targetVersion: expectedVersion };
}

function sameInstance(a: InstanceAddress, b: InstanceAddress) {
  return a.deviceId === b.deviceId && a.instanceId === b.instanceId;
}

function requireControl(
  company: CompanyAddress, command: WireCommandEnvelope, caller: AuthenticatedCaller, control?: RegisteredOwnerControl,
): asserts control is RegisteredOwnerControl {
  if (caller.principal !== 'owner' || !control || !sameInstance(control.address, caller.source)) {
    throw new OwnerDenial('ACCESS_DENIED', 'owner.control');
  }
  if (!sameInstance(control.address, company) || !sameInstance(command.target, company) ||
      command.target.companyId !== company.companyId) {
    throw new OwnerDenial('INSTANCE_MISMATCH', 'owner.instance');
  }
}

function insert(domain: string, id: string, value: Record<string, unknown>) {
  return { ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } };
}

function auditRow(
  command: WireCommandEnvelope, caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined,
  targetRef: string, authorizationVersion: number, decision?: OwnerDecision,
) {
  const audit: OwnerAudit = {
    auditId: randomUUID(), commandId: command.commandId, identityKind: caller.principal, subjectId: caller.subjectId,
    operation: command.method, targetRef, authorizationVersion, result: decision ? 'applied' : 'denied',
    ...(control && { controlId: control.controlId }), ...(decision && { decisionId: decision.decisionId }),
  };
  return insert('owner.audit', audit.auditId, audit);
}

// Check the control before even returning a cached owner receipt. execute() still owns
// idempotency and row conflicts. A denial commits only its audit in the same company writer.
function ownerWriter(
  writer: TransactionPort, control: RegisteredOwnerControl | undefined,
  auditTarget: () => { targetId: string; row?: RowRef }, validate?: () => void,
): TransactionPort {
  return {
    commit<Result extends Record<string, unknown>>(
      command: WireCommandEnvelope, caller: AuthenticatedCaller, run: (tx: WriteTransaction) => Receipt<Result>,
    ): Receipt<Result> {
      const { proof, ...params } = command.params ?? {};
      // The normal company receipt retains the semantic command. Its digest was calculated
      // over the actual wire command by execute(); the signature stays out of storage.
      const record = proof === undefined ? command : { ...command, params };
      return writer.commit<Result>(record, caller, tx => {
        let receipt: Receipt<Result>;
        try {
          requireControl(tx.company, command, caller, control);
          validate?.();
          if (proof && (proof as SignedProof).challenge?.controlId !== control.controlId) {
            throw new OwnerDenial('ACCESS_DENIED', 'owner.challenge.binding');
          }
          receipt = run(tx);
          // A second registered control on the same device can share the ordinary
          // owner identity, even when asking for an already-issued challenge.
          if (command.method === 'owner.challenge' && 'result' in receipt && receipt.result.controlId !== control.controlId) {
            throw new OwnerDenial('ACCESS_DENIED', 'owner.control');
          }
        } catch (error) {
          if (!(error instanceof OwnerDenial)) throw error;
          receipt = failed(command.commandId, error.code, error.location);
        }
        if ('error' in receipt) {
          const { targetId, row } = auditTarget();
          const version = row ? tx.readRow(row)?.version ?? 0 : 0;
          tx.apply({ rows: [auditRow(command, caller, control, targetId, version)] });
        }
        return receipt;
      });
    },
  };
}

type ChallengeCommand = RequestEnvelope<'owner.challenge', CompanyAddress, ChallengeRequest>;

export function issueOwnerChallenge(
  writer: TransactionPort, command: ChallengeCommand, caller: AuthenticatedCaller,
  control: RegisteredOwnerControl | undefined, now = Date.now,
): Receipt<OwnerChallenge> {
  const { operation, operationDigest, targetId, targetVersion } = command.params ?? {};
  const auditTarget = typeof targetId === 'string' && targetId.length > 0 ? targetId : 'owner.challenge';
  return execute<OwnerChallenge>(ownerWriter(writer, control, () => ({ targetId: auditTarget })), command, caller, {
    decide(tx) {
      if (typeof operation !== 'string' || !operation || typeof targetId !== 'string' || !targetId ||
          typeof operationDigest !== 'string' || !/^[0-9a-f]{64}$/.test(operationDigest) ||
          !Number.isSafeInteger(targetVersion) || targetVersion < 0) {
        throw new OwnerDenial('INVALID_ARGUMENT', 'owner.challenge.request');
      }
      const challenge: OwnerChallenge = {
        challengeId: randomBytes(32).toString('base64url'), controlId: control!.controlId, company: tx.company,
        request: { operation, operationDigest, targetId, targetVersion }, expiresAtMs: now() + 60_000,
      };
      return {
        status: 'applied', result: challenge, changes: { rows: [insert('owner.challenge', challenge.challengeId, challenge)] },
      };
    },
  });
}

export function ownerAuthorization(
  command: WireCommandEnvelope, caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined,
  target: OwnerTarget, now = Date.now,
): OwnerAuthorizationPort {
  return {
    consume(tx, peer, expected, proof) {
      requireControl(tx.company, command, caller, control);
      if (peer.controlId !== control.controlId || !sameInstance(peer.address, control.address)) {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.control');
      }
      const challenge = proof?.challenge;
      if (typeof challenge?.challengeId !== 'string' || typeof proof.signature !== 'string') {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.proof');
      }
      const stored = tx.readRow({ domain: 'owner.challenge', id: challenge.challengeId });
      if (!isDeepStrictEqual(stored?.value, challenge) || challenge.controlId !== control.controlId ||
          !isDeepStrictEqual(challenge.company, tx.company)) {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.challenge.binding');
      }
      const decisionId = createHash('sha256').update('owner.decision/' + challenge.challengeId).digest('hex');
      if (tx.readRow({ domain: 'owner.decision', id: decisionId })) {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.challenge.consumed');
      }
      const decidedAtMs = now();
      if (challenge.expiresAtMs <= decidedAtMs) throw new OwnerDenial('ACCESS_DENIED', 'owner.challenge.expired');
      if (!isDeepStrictEqual(expected, challenge.request) || !isDeepStrictEqual(expected, challengeRequest(command, target.targetId))) {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.challenge.operation');
      }
      if ((tx.readRow(target.row)?.version ?? 0) !== expected.targetVersion) {
        throw new OwnerDenial('WRITE_CONFLICT', 'expectedVersion');
      }
      const signature = Buffer.from(proof.signature, 'base64');
      if (signature.toString('base64') !== proof.signature ||
          !verify('sha256', Buffer.from(canonicalOwnerJSON(challenge)), control.publicKey, signature)) {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.proof.signature');
      }
      const decision: OwnerDecision = {
        ...expected, decisionId, challengeId: challenge.challengeId, commandId: command.commandId,
        controlId: control.controlId, decidedAtMs,
      };
      return { decision, changes: { rows: [
        insert('owner.decision', decisionId, decision),
        auditRow(command, caller, control, target.targetId, expected.targetVersion, decision),
      ] } };
    },
  };
}

// The owning domain supplies the actual target row and its conditional changes.
// Budget and approvals can use the same transaction boundary as privacy.
type OwnerChange = (tx: TransactionReader, decision: OwnerDecision) => DomainChanges | FailedReceipt;

export function executeOwnerChange(
  writer: TransactionPort, command: WireCommandEnvelope, caller: AuthenticatedCaller,
  control: RegisteredOwnerControl | undefined, target: OwnerTarget,
  change: OwnerChange, now = Date.now,
): Receipt<OwnerChangeReceipt> {
  return applyOwnerChange(ownerWriter(writer, control, () => target), command, caller, control, () => target, change, now);
}

function applyOwnerChange(writer: TransactionPort, command: WireCommandEnvelope, caller: AuthenticatedCaller,
  control: RegisteredOwnerControl | undefined, getTarget: () => OwnerTarget, change: OwnerChange, now: () => number) {
  return execute<OwnerChangeReceipt>(writer, command, caller, {
    versionedRow: () => getTarget().row,
    decide(tx) {
      const target = getTarget();
      const expected = challengeRequest(command, target.targetId);
      const { decision, changes } = ownerAuthorization(command, caller, control, target, now)
        .consume(tx, control!, expected, command.params.proof as SignedProof);
      let business: DomainChanges | FailedReceipt;
      try {
        business = change(tx, decision);
      } catch (error) {
        // Domain ports that return only changes may throw a wire error code. Keep
        // database and programming errors on the transaction's rollback path.
        if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' ||
            !Object.hasOwn(domainRetry, error.code)) throw error;
        const location = 'location' in error && typeof error.location === 'string' ? error.location : command.method;
        return failed(command.commandId, error.code as ErrorCode, location);
      }
      if ('error' in business) return business;
      return {
        status: 'applied', result: { decisionId: decision.decisionId, version: expected.targetVersion + 1 },
        changes: { ...business, rows: [...changes.rows!, ...(business.rows ?? [])] },
      };
    },
  });
}

export function executeSetGrant(
  writer: TransactionPort, command: RequestEnvelope<'privacy.setGrant', CompanyAddress, SetResourceGrantParams>,
  caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined, now = Date.now,
) {
  const grant = command.params?.grant;
  const validGrant = deviceSchema('owner.json#/definitions/ScopeGrant');
  const target = () => ({ targetId: grantTargetId(grant), row: grantRef(grant) });
  const audited = ownerWriter(writer, control,
    () => validGrant(grant) ? target() : { targetId: 'privacy.setGrant' },
    () => {
      if (!validGrant(grant)) throw new OwnerDenial('INVALID_ARGUMENT', 'params.grant');
    });
  return applyOwnerChange(audited, command, caller, control, target, (tx, decision) => ({
    rows: [...setGrant(tx, grant, decision).rows, ...resolveGrantItems(tx, grant, tx.readRow(grantRef(grant))?.value.granted === true)],
  }), now);
}

type CompanyTrustCommand = (
  RequestEnvelope<'devices.pair', CompanyAddress, CompanyPairParams> |
  RequestEnvelope<'devices.unpair', CompanyAddress, CompanyUnpairParams>
) & { expectedVersion: number };
const validTrustCommand = deviceSchema();

export function executeCompanyTrustChange(writer: TransactionPort, command: CompanyTrustCommand, caller: AuthenticatedCaller,
  control: RegisteredOwnerControl | undefined, pairings: ReturnType<typeof companyPairings>, now = Date.now): Receipt<OwnerChangeReceipt> {
  function target() {
    const row = trustRef(command.params.subject.peer.address);
    return { row, targetId: row.domain + ':' + row.id };
  }
  const audited = ownerWriter(writer, control,
    () => deviceSchema('#/definitions/TrustSubject')(command.params?.subject) ? target() : { targetId: 'devices.trust' },
    () => {
      if ((command.method !== 'devices.pair' && command.method !== 'devices.unpair') || !validTrustCommand(command))
        throw new OwnerDenial('INVALID_ARGUMENT', 'devices.trust');
    });
  const receipt = applyOwnerChange(audited, command, caller, control, target, (tx, decision) =>
    changeCompanyTrust(tx, command.params.subject, command.method === 'devices.pair' ? command.params.pairingId : undefined, decision, pairings), now);
  if (receipt.status === 'applied' && command.method === 'devices.pair')
    pairings.disconnect(command.params.subject.peer.address, command.params.pairingId);
  return receipt;
}

// Bind the port to an authenticated connection and the key from its local
// registration. Neither a submitted control ID nor a peer's TLS key selects it.
export function companyTrustPort(writer: TransactionPort, caller: AuthenticatedCaller,
  registered: RegisteredOwnerControl | undefined, pairings: ReturnType<typeof companyPairings>, now = Date.now) {
  function controlFor(control: LocalOwnerControl) {
    if (control.principal === 'owner' && registered?.controlId === control.controlId &&
        sameInstance(registered.address, control.address)) return registered;
  }
  function result<T extends Record<string, unknown>>(receipt: Receipt<T>) {
    if ('error' in receipt) throw { error: receipt.error };
    return receipt.result;
  }
  return {
    async issue(control: LocalOwnerControl, command: ChallengeCommand) {
      return result(issueOwnerChallenge(writer, command, caller, controlFor(control), now));
    },
    async consume(control: LocalOwnerControl, command: CompanyTrustCommand) {
      return result(executeCompanyTrustChange(writer, command, caller, controlFor(control), pairings, now));
    },
  };
}

export async function readOwnerGrants(
  company: CompanyAddress, command: RequestEnvelope<'privacy.listGrants', CompanyAddress, ListGrantsParams>,
  caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined, connectionGeneration: number,
  read: (query: { domains: string[] }) => Promise<GrantRowsSnapshot>,
) {
  if (caller.principal !== 'owner') throw failed(command.commandId, 'ACCESS_DENIED', 'owner.control');
  if (!sameInstance(caller.source, company) || !sameInstance(command.target, company) || command.target.companyId !== company.companyId)
    throw failed(command.commandId, 'INSTANCE_MISMATCH', 'owner.instance');
  if (command.params.cursor !== undefined) throw failed(command.commandId, 'INVALID_ARGUMENT', 'privacy.listGrants.cursor');
  return listGrants(await read({ domains: [...grantDomains] }), company, command.params.businessId, connectionGeneration);
}
