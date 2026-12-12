import { createHash, randomBytes, randomUUID, verify, type KeyObject } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  WorldAddress, ErrorCode, FailedReceipt, InstanceAddress, Receipt, RequestEnvelope, WireCommandEnvelope,
} from '@rawdesk/contracts/base';
import type { WorldPairParams, WorldUnpairParams } from '@rawdesk/contracts/devices';
import { canonicalJson } from '@rawdesk/contracts/base';
import { desktopEnrollmentBytes, ownerOperationBytes, sameSettingsTarget, settingsChallengeRequest, type DesktopBudgetAuth } from '@rawdesk/contracts/owner';
import { getValidator as ownerSchema } from '@rawdesk/contracts/owner/validate';
import { getValidator as deviceSchema } from '@rawdesk/contracts/devices/validate';
import type {
  ChallengeRequest, ListGrantsParams, LocalOwnerControl, OwnerAudit, OwnerChallenge, OwnerChangeReceipt, OwnerDecision, SettingDecision, SettingsChange, SetResourceGrantParams, SignedProof,
} from '@rawdesk/contracts/owner';
import { changeWorldTrust, trustRef, type worldPairings } from '@rawdesk/privacy/device-trust';
import { resolveGrantItems } from '@rawdesk/owner-inbox/item';
import { organizationName } from '@rawdesk/owner-inbox/system-messages';
import { canCarryCredentialGrant, readNodeScopeCapabilities } from '@rawdesk/organization/world';
import { listCredentials } from '@rawdesk/privacy/credential';
import { grantDomains, grantRef, grantTargetId, listGrants, setGrant, type GrantRowsSnapshot } from '@rawdesk/privacy/grant';
import { execute } from './execute.js';
import type { AuthenticatedCaller, DomainChanges, RowRef, TransactionPort, TransactionReader, WriteTransaction } from './ports.js';
import type { AuthenticatedOwnerControl, OwnerAuthorizationPort } from './round-ports.js';
import { recordAudit } from '@rawdesk/diagnostics/audit';
import { fault } from '@rawdesk/diagnostics/log';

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

export const canonicalOwnerJSON = canonicalJson;

export class OwnerDenial extends Error {
  constructor(readonly code: ErrorCode, readonly location: string) { super(location); }
}

const domainRetry = {
  NOT_FOUND: 'correctInput',
  INVALID_ARGUMENT: 'correctInput', ACCESS_DENIED: 'none', WRITE_CONFLICT: 'reconcileFirst',
  EFFECT_UNKNOWN: 'reconcileFirst', INSTANCE_MISMATCH: 'none', PEER_IDENTITY_MISMATCH: 'none', PROTOCOL_UNSUPPORTED: 'none',
  HOST_OFFLINE: 'sameCommand', ACCOUNT_LOGIN_REQUIRED: 'loginAgain', EXTERNAL_UNAVAILABLE: 'sameCommand',
  CONSTRAINT_REJECTED: 'correctInput', CONSTRAINT_UNAVAILABLE: 'sameCommand', CONFIG_CORRUPT: 'none',
} as const satisfies Record<ErrorCode, FailedReceipt['error']['retry']>;

function failed(commandId: string, code: ErrorCode, location: string): FailedReceipt {
  return { commandId, status: 'failed', error: { code, location, correlationId: commandId, retry: domainRetry[code] } };
}

export function challengeRequest(command: WireCommandEnvelope, targetId: string): ChallengeRequest {
  const { method, target, expectedVersion } = command;
  const bytes = ownerOperationBytes(command);
  const operationDigest = createHash('sha256').update(bytes).digest('hex');
  if (method === 'owner.applySettings' && target.worldId && expectedVersion === undefined)
    return settingsChallengeRequest({ ...target, worldId: target.worldId }, bytes, operationDigest);
  if (expectedVersion === undefined || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0) {
    throw new OwnerDenial('INVALID_ARGUMENT', 'expectedVersion');
  }
  return { operation: method, operationDigest, targetId, targetVersion: expectedVersion };
}

function sameInstance(a: InstanceAddress, b: InstanceAddress) {
  return a.deviceId === b.deviceId && a.instanceId === b.instanceId;
}

function requireControl(
  world: WorldAddress, command: WireCommandEnvelope, caller: AuthenticatedCaller, control?: RegisteredOwnerControl,
): asserts control is RegisteredOwnerControl {
  if (caller.principal !== 'owner' || !control || !sameInstance(control.address, caller.source)) {
    throw new OwnerDenial('ACCESS_DENIED', 'owner.control');
  }
  if (!sameInstance(control.address, world) || !sameInstance(command.target, world) ||
      command.target.worldId !== world.worldId) {
    throw new OwnerDenial('INSTANCE_MISMATCH', 'owner.instance');
  }
}

function insert(domain: string, id: string, value: Record<string, unknown>) {
  return { ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } };
}

function auditRow(
  command: WireCommandEnvelope, caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined,
  targetRef: string, authorizationVersion: number, decision?: Pick<OwnerDecision, 'decisionId'>,
) {
  const ruleVersion = Number.isSafeInteger(command.expectedVersion) ? command.expectedVersion : undefined;
  const audit: OwnerAudit = {
    auditId: randomUUID(), commandId: command.commandId, identityKind: caller.principal, subjectId: caller.subjectId,
    operation: command.method, targetRef, authorizationVersion, result: decision ? 'applied' : 'denied', atMs: Date.now(),
    ...(ruleVersion !== undefined && { ruleVersion }),
    ...(control && { controlId: control.controlId }), ...(decision && { decisionId: decision.decisionId }),
  };
  // The protected local record keeps the same decision outside the world database.
  recordAudit({ auditId: audit.auditId, atMs: audit.atMs!, kind: 'owner', actorKind: caller.principal, actorRef: caller.subjectId,
    targetRef, operation: command.method, authorization: control?.controlId, result: audit.result, ruleVersion,
    commandId: command.commandId }, error => fault(error, { segment: 'owner-audit', commandId: command.commandId, category: 'disk' }));
  return insert('owner.audit', audit.auditId, audit);
}

// Check the control before even returning a cached owner receipt. execute() still owns
// idempotency and row conflicts. A denial commits only its audit in the same world writer.
function ownerWriter(
  writer: TransactionPort, control: RegisteredOwnerControl | undefined,
  auditTarget: () => { targetId: string; row?: RowRef }, validate?: () => void, localOnly = false,
): TransactionPort {
  return {
    commit<Result extends Record<string, unknown>>(
      command: WireCommandEnvelope, caller: AuthenticatedCaller, run: (tx: WriteTransaction) => Receipt<Result>,
    ): Receipt<Result> {
      const { proof, desktop, ...params } = command.params ?? {};
      // The normal world receipt retains the semantic command. Its digest was calculated
      // over the actual wire command by execute(); presence proofs and private credentials stay out of storage.
      const record = proof === undefined && desktop === undefined ? command : { ...command, params };
      return writer.commit<Result>(record, caller, tx => {
        let receipt: Receipt<Result>;
        try {
          if (localOnly) {
            if (caller.principal !== 'owner' || !sameInstance(caller.source, tx.world) ||
                !isDeepStrictEqual(command.target, tx.world)) throw new OwnerDenial('ACCESS_DENIED', 'owner.control');
          } else requireControl(tx.world, command, caller, control);
          validate?.();
          if (proof && (proof as SignedProof).challenge?.controlId !== control?.controlId) {
            throw new OwnerDenial('ACCESS_DENIED', 'owner.challenge.binding');
          }
          receipt = run(tx);
          // A second registered control on the same device can share the ordinary
          // owner identity, even when asking for an already-issued challenge.
          if (command.method === 'owner.challenge' && 'result' in receipt && receipt.result.controlId !== control?.controlId) {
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

type ChallengeCommand = RequestEnvelope<'owner.challenge', WorldAddress, ChallengeRequest>;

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
      const { settingsBytes } = command.params;
      const batch = operation === 'owner.applySettings';
      let roleNames: Record<string, string> | undefined;
      if (batch) {
        if (typeof settingsBytes !== 'string' || createHash('sha256').update(settingsBytes).digest('hex') !== operationDigest ||
            targetId !== 'owner.settings:' + tx.world.worldId || targetVersion !== 0)
          throw new OwnerDenial('INVALID_ARGUMENT', 'owner.challenge.settings');
        let details;
        try { details = JSON.parse(settingsBytes); } catch { throw new OwnerDenial('INVALID_ARGUMENT', 'owner.challenge.settings'); }
        if (Array.isArray(details?.params?.changes)) {
          const invalidItem = (item: unknown) => {
            if (!ownerSchema('#/definitions/SettingsChange')(item) || !sameSettingsTarget(item as SettingsChange, tx.world.worldId)) return true;
            const change = item as SettingsChange;
            return change.method === 'notifications.configure' &&
              ((change.params.events !== undefined && change.before.events === undefined) ||
               (change.params.mutedRoles !== undefined && change.before.mutedRoles === undefined));
          };
          const index = details.params.changes.findIndex(invalidItem);
          if (index >= 0) throw new OwnerDenial('INVALID_ARGUMENT', 'params.changes[' + index + ']');
        }
        if (!details || details.method !== operation || !isDeepStrictEqual(details.target, tx.world) ||
            !details.params || Object.keys(details.params).length !== 1 || !ownerSchema('#/definitions/ApplySettingsParams')(details.params) ||
            ownerOperationBytes({ method: operation, target: tx.world, params: details.params }) !== settingsBytes)
          throw new OwnerDenial('INVALID_ARGUMENT', 'owner.challenge.settings');
        const names = new Map<string, string>();
        for (const item of details.params.changes as SettingsChange[]) {
          if (item.method !== 'notifications.configure') continue;
          for (const list of [item.before.mutedRoles, item.params.mutedRoles]) {
            for (const roleId of list ?? []) {
              if (names.has(roleId)) continue;
              const displayName = organizationName(tx, 'role', roleId);
              if (displayName) names.set(roleId, displayName);
            }
          }
        }
        if (names.size > 0) roleNames = Object.fromEntries(names);
      } else if (settingsBytes !== undefined) throw new OwnerDenial('INVALID_ARGUMENT', 'owner.challenge.settings');
      const challenge: OwnerChallenge = {
        ...(batch && { kind: 'settings' as const }),
        ...(roleNames && { roleNames }),
        challengeId: randomBytes(32).toString('base64url'), controlId: control!.controlId, world: tx.world,
        request: { operation, operationDigest, targetId, targetVersion, ...(batch && { settingsBytes }) }, expiresAtMs: now() + 60_000,
      };
      return {
        status: 'applied', result: challenge, changes: { rows: [insert('owner.challenge', challenge.challengeId, challenge)] },
      };
    },
  });
}

export function ownerAuthorization(
  command: WireCommandEnvelope, caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined,
  target: { targetId: string; row?: RowRef }, now = Date.now,
): OwnerAuthorizationPort {
  return {
    consume(tx, peer, expected, proof) {
      requireControl(tx.world, command, caller, control);
      if (peer.controlId !== control.controlId || !sameInstance(peer.address, control.address)) {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.control');
      }
      const challenge = proof?.challenge;
      if (typeof challenge?.challengeId !== 'string' || typeof proof.signature !== 'string') {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.proof');
      }
      const stored = tx.readRow({ domain: 'owner.challenge', id: challenge.challengeId });
      if (!isDeepStrictEqual(stored?.value, challenge) || challenge.controlId !== control.controlId ||
          !isDeepStrictEqual(challenge.world, tx.world)) {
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
      if (target.row && (tx.readRow(target.row)?.version ?? 0) !== expected.targetVersion) {
        throw new OwnerDenial('WRITE_CONFLICT', 'expectedVersion');
      }
      const signature = Buffer.from(proof.signature, 'base64');
      if (signature.toString('base64') !== proof.signature ||
          !verify('sha256', Buffer.from(canonicalOwnerJSON(challenge)), control.publicKey, signature)) {
        throw new OwnerDenial('ACCESS_DENIED', 'owner.proof.signature');
      }
      const decision: OwnerDecision = {
        operation: expected.operation, operationDigest: expected.operationDigest, targetId: expected.targetId,
        targetVersion: expected.targetVersion, decisionId, challengeId: challenge.challengeId, commandId: command.commandId,
        controlId: control.controlId, decidedAtMs,
      };
      return { decision, changes: { rows: [
        insert('owner.decision', decisionId, decision),
        auditRow(command, caller, control, target.targetId, expected.targetVersion, decision),
      ] } };
    },
  };
}

function verifyDesktop(command: WireCommandEnvelope, control: RegisteredOwnerControl | undefined) {
  const auth = command.params.desktop as DesktopBudgetAuth | undefined;
  if (!control || !ownerSchema('#/definitions/DesktopBudgetAuth')(auth)) throw new OwnerDenial('ACCESS_DENIED', 'owner.desktop');
  const { credential, endorsement } = auth!;
  const digest = createHash('sha256').update(Buffer.from(credential, 'hex')).digest('hex');
  const signature = Buffer.from(endorsement, 'base64');
  if (signature.toString('base64') !== endorsement ||
      !verify('sha256', Buffer.from(desktopEnrollmentBytes(control.controlId, digest)), control.publicKey, signature))
    throw new OwnerDenial('ACCESS_DENIED', 'owner.desktop');
}

export type SettingsAuthority = 'presence' | 'desktop' | 'local';
export type { SettingDecision } from '@rawdesk/contracts/owner';

export function settingsWrite<Result extends Record<string, unknown>>(
  writer: TransactionPort, command: WireCommandEnvelope, caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined,
  target: { targetId: string; row?: RowRef }, authority: SettingsAuthority,
  apply: (tx: TransactionReader, decisionId: string) => { result: Result; changes: DomainChanges }, now = Date.now, missingProof?: string,
) {
  const audited = ownerWriter(writer, control, () => target, () => {
    if (missingProof && authority === 'presence' && !command.params.proof) throw new OwnerDenial('ACCESS_DENIED', missingProof);
    if (authority === 'desktop') verifyDesktop(command, control);
  }, authority === 'local');
  return execute<Result>(audited, command, caller, {
    ...(target.row && { versionedRow: () => target.row! }),
    decide(tx) {
      let decisionId: string;
      let rows: NonNullable<DomainChanges['rows']> = [];
      if (authority === 'presence') {
        const expected = challengeRequest(command, target.targetId);
        const authorized = ownerAuthorization(command, caller, control, target, now)
          .consume(tx, control!, expected, command.params.proof as SignedProof);
        decisionId = authorized.decision.decisionId;
        rows = authorized.changes.rows!;
      } else {
        decisionId = randomUUID();
        if (authority === 'desktop') {
          rows = [insert('owner.desktopAuthorization', decisionId, { decisionId, controlId: control!.controlId,
            commandId: command.commandId, operation: command.method, targetId: target.targetId }),
            auditRow(command, caller, control, target.targetId, command.expectedVersion ?? 0, { decisionId })];
        }
      }
      try {
        const outcome = apply(tx, decisionId);
        return { status: 'applied', result: outcome.result, changes: {
          ...outcome.changes, rows: [...rows, ...outcome.changes.rows ?? []],
        } };
      } catch (error) {
        if (error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(domainRetry, error.code))
          return failed(command.commandId, error.code as ErrorCode,
            'location' in error && typeof error.location === 'string' ? error.location : command.method);
        throw error;
      }
    },
  });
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
      let outcome: DomainChanges | FailedReceipt;
      try {
        outcome = change(tx, decision);
      } catch (error) {
        // Domain ports that return only changes may throw a wire error code. Keep
        // database and programming errors on the transaction's rollback path.
        if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string' ||
            !Object.hasOwn(domainRetry, error.code)) throw error;
        const location = 'location' in error && typeof error.location === 'string' ? error.location : command.method;
        return failed(command.commandId, error.code as ErrorCode, location);
      }
      if ('error' in outcome) return outcome;
      return {
        status: 'applied', result: { decisionId: decision.decisionId, version: expected.targetVersion + 1 },
        changes: { ...outcome, rows: [...changes.rows!, ...(outcome.rows ?? [])] },
      };
    },
  });
}

export function grantChanges(tx: TransactionReader, grant: SetResourceGrantParams['grant'], decision: SettingDecision) {
  if (grant.worldId !== tx.world.worldId) {
    throw new OwnerDenial('INVALID_ARGUMENT', 'grant.worldId');
  }
  if (grant.scope === 'world') {
    if (!canCarryCredentialGrant({ kind: 'world' })) {
      throw new OwnerDenial('INVALID_ARGUMENT', 'grant.scope');
    }
  } else {
    const scopeId = typeof grant.scopeId === 'string' ? grant.scopeId : '';
    const caps = scopeId ? readNodeScopeCapabilities(tx, scopeId) : undefined;
    if (!caps || caps.archived || !caps.carriesCredentials) {
      throw new OwnerDenial('INVALID_ARGUMENT', 'grant.scopeId');
    }
  }
  return { rows: [...setGrant(tx, grant, decision).rows,
    ...resolveGrantItems(tx, grant, tx.readRow(grantRef(grant))?.value.granted === true)] };
}

export function executeSetGrant(
  writer: TransactionPort, command: RequestEnvelope<'privacy.setGrant', WorldAddress, SetResourceGrantParams>,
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
  return applyOwnerChange(audited, command, caller, control, target, (tx, decision) => grantChanges(tx, grant, decision), now);
}

type WorldTrustCommand = (
  RequestEnvelope<'devices.pair', WorldAddress, WorldPairParams> |
  RequestEnvelope<'devices.unpair', WorldAddress, WorldUnpairParams>
) & { expectedVersion: number };
const validTrustCommand = deviceSchema();

export function executeWorldTrustChange(writer: TransactionPort, command: WorldTrustCommand, caller: AuthenticatedCaller,
  control: RegisteredOwnerControl | undefined, pairings: ReturnType<typeof worldPairings>, now = Date.now): Receipt<OwnerChangeReceipt> {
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
    changeWorldTrust(tx, command.params.subject, command.method === 'devices.pair' ? command.params.pairingId : undefined, decision, pairings), now);
  if (receipt.status === 'applied' && command.method === 'devices.pair')
    pairings.disconnect(command.params.subject.peer.address, command.params.pairingId);
  return receipt;
}

// Bind the port to an authenticated connection and the key from its local
// registration. Neither a submitted control ID nor a peer's TLS key selects it.
export function worldTrustPort(writer: TransactionPort, caller: AuthenticatedCaller,
  registered: RegisteredOwnerControl | undefined, pairings: ReturnType<typeof worldPairings>, now = Date.now) {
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
    async consume(control: LocalOwnerControl, command: WorldTrustCommand) {
      return result(executeWorldTrustChange(writer, command, caller, controlFor(control), pairings, now));
    },
  };
}

export async function readOwnerGrants(
  world: WorldAddress, command: RequestEnvelope<'privacy.listGrants', WorldAddress, ListGrantsParams>,
  caller: AuthenticatedCaller, control: RegisteredOwnerControl | undefined, connectionGeneration: number,
  read: (query: { domains: string[] }) => Promise<GrantRowsSnapshot>,
) {
  if (caller.principal !== 'owner') throw failed(command.commandId, 'ACCESS_DENIED', 'owner.control');
  if (!sameInstance(caller.source, world) || !sameInstance(command.target, world) || command.target.worldId !== world.worldId)
    throw failed(command.commandId, 'INSTANCE_MISMATCH', 'owner.instance');
  if (command.params.cursor !== undefined) throw failed(command.commandId, 'INVALID_ARGUMENT', 'privacy.listGrants.cursor');
  if (command.params.worldId !== undefined && command.params.worldId !== world.worldId)
    throw failed(command.commandId, 'INVALID_ARGUMENT', 'privacy.listGrants.worldId');
  return listGrants(await read({ domains: [...grantDomains] }), world, command.params, connectionGeneration);
}

export async function readOwnerCredentials(
  world: WorldAddress, command: RequestEnvelope<'privacy.listCredentials', WorldAddress, Record<string, never>>,
  caller: AuthenticatedCaller, read: (query: { domains: string[] }) => Promise<GrantRowsSnapshot>,
) {
  if (caller.principal !== 'owner') throw failed(command.commandId, 'ACCESS_DENIED', 'owner.control');
  if (!sameInstance(caller.source, world) || !sameInstance(command.target, world) || command.target.worldId !== world.worldId)
    throw failed(command.commandId, 'INSTANCE_MISMATCH', 'owner.instance');
  return listCredentials(await read({ domains: ['privacy.credential', ...grantDomains] }), world);
}
