import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { ExecutionScope, InstanceAddress } from '@rawdesk/contracts/base';
import type { RoundAttempt, RoundRef } from '@rawdesk/contracts/round';
import { grantRef, isCredentialKind, type CredentialScope, type PrivacyReader } from './grant.js';
import { recordAudit } from '@rawdesk/diagnostics/audit';
import { fault } from '@rawdesk/diagnostics/log';

// The host builds this port from the authenticated, live session. Its sink belongs
// to that process, including when several scopes share a device and driver-host.
export interface AuthenticatedExecution {
  peer: InstanceAddress;
  scope: ExecutionScope;
  round: RoundRef;
  // Synchronous handoff to this session's process environment.
  inject(credentialRef: string, secret: string): void;
}

export type InjectionResult = 'injected' | 'executionMismatch' | 'notGranted' | 'credentialUnavailable' | 'effectUnknown';

export type InjectionAudit = {
  auditId: string;
  operation: 'privacy.inject';
  identityKind: 'role';
  subjectId: string;
  attemptId: string;
  roundId: string;
  sessionId: string;
  occupancyGeneration: number;
  scope: CredentialScope;
  authorizationVersion: number;
  decisionId?: string;
  boundaryLaunchId?: string;
  result: InjectionResult;
};

type AuditChanges = {
  rows: { ref: { domain: string; id: string }; expectedVersion: number; next: { version: number; value: InjectionAudit } }[];
};

// Occupancy supplies its confirmed attempt independently of the live session port.
// For this business and execution the holder freezes requested refs with their
// grants[].version at bind time (0 for an absent row). Keep this selection on reconnect.
export function injectCredentials(
  tx: PrivacyReader, attempt: Pick<RoundAttempt, 'state' | 'binding'> | undefined, connection: AuthenticatedExecution, requested: ReadonlyMap<string, number>,
  resolve: (scope: CredentialScope) => string | undefined,
) {
  return authorizeInjection(tx, attempt, connection, requested, resolve);
}

// A resource-aware caller must validate its kind before projecting to the
// credential-only map; browser consent never authorizes an environment handoff.
export function injectNamedCredential(tx: PrivacyReader, attempt: RoundAttempt, connection: AuthenticatedExecution,
  resource: Pick<CredentialScope, 'credentialRef' | 'resourceKind'>, version: number,
  resolve: (scope: CredentialScope) => string | undefined) {
  if (!isCredentialKind(resource.resourceKind)) {
    throw Object.assign(new Error('privacy.inject.resourceKind'), { code: 'INVALID_ARGUMENT', location: 'privacy.inject.resourceKind' });
  }
  return injectCredentials(tx, attempt, connection, new Map([[resource.credentialRef, version]]), resolve);
}

// A sealed, terminal attempt can authorize a native resume only for its original
// holder and frozen grants. Attribute this decision to the new launch as well.
export function injectForRestore(tx: PrivacyReader, attempt: RoundAttempt, connection: AuthenticatedExecution,
  requested: ReadonlyMap<string, number>, resolve: (scope: CredentialScope) => string | undefined, boundaryLaunchId: string) {
  if (!attempt.terminalSourceId || !boundaryLaunchId) throw Error('Missing terminal boundary');
  return authorizeInjection(tx, attempt, connection, requested, resolve, boundaryLaunchId);
}

function authorizeInjection(tx: PrivacyReader, attempt: Pick<RoundAttempt, 'state' | 'binding'> | undefined,
  connection: AuthenticatedExecution, requested: ReadonlyMap<string, number>, resolve: (scope: CredentialScope) => string | undefined,
  boundaryLaunchId?: string) {
  const { peer, scope: targetScope, round } = connection;
  const role = round.role;
  const bound = attempt !== undefined &&
    (boundaryLaunchId !== undefined || attempt.state === 'starting' || attempt.state === 'inRound' || attempt.state === 'waitingOwner') &&
    isDeepStrictEqual(attempt.binding.round, round) && isDeepStrictEqual(attempt.binding.execution, peer) &&
    targetScope.worldId === tx.world.worldId && attempt.binding.scope === targetScope.scope &&
    attempt.binding.worldId === targetScope.worldId &&
    (targetScope.scope === 'world' ? attempt.binding.scopeId === undefined : attempt.binding.scopeId === targetScope.scopeId) &&
    role.worldId === tx.world.worldId &&
    role.deviceId === tx.world.deviceId && role.instanceId === tx.world.instanceId;
  const outcomes: { credentialRef: string; result: InjectionResult }[] = [];
  const changes: AuditChanges = { rows: [] };
  for (const [credentialRef, frozenVersion] of requested) {
    const scope: CredentialScope = { ...targetScope, execution: { deviceId: peer.deviceId, instanceId: peer.instanceId }, credentialRef };
    const grant = bound ? tx.readRow(grantRef(scope)) : undefined;
    const value = grant?.value;
    let result: InjectionResult = bound ? 'notGranted' : 'executionMismatch';
    if (bound && value?.granted === true && isCredentialKind(value.resourceKind) && grant?.version === frozenVersion) {
      result = deliver(scope, connection, resolve);
    }
    const audit: InjectionAudit = {
      auditId: randomUUID(),
      operation: 'privacy.inject', identityKind: 'role', subjectId: role.roleId, scope,
      attemptId: round.attemptId, roundId: round.roundId, sessionId: round.sessionId, occupancyGeneration: round.occupancyGeneration,
      authorizationVersion: grant?.version ?? 0, ...(boundaryLaunchId && { boundaryLaunchId }),
      ...(typeof value?.decisionId === 'string' && { decisionId: value.decisionId }), result,
    };
    changes.rows.push({
      ref: { domain: 'privacy.injectionAudit', id: audit.auditId }, expectedVersion: 0, next: { version: 1, value: audit },
    });
    recordAudit({ auditId: audit.auditId, atMs: Date.now(), kind: 'credentialInjection', actorKind: 'role', actorRef: role.roleId,
      targetRef: credentialRef, operation: 'privacy.inject', authorization: audit.decisionId, result,
      ruleVersion: audit.authorizationVersion }, error => fault(error, { segment: 'injection-audit', attemptId: round.attemptId, category: 'disk' }));
    outcomes.push({ credentialRef, result });
  }
  return { outcomes, changes };
}

function deliver(
  scope: CredentialScope, connection: AuthenticatedExecution, resolve: (scope: CredentialScope) => string | undefined,
): InjectionResult {
  let secret: string | undefined;
  try {
    secret = resolve(scope);
  } catch {
    return 'credentialUnavailable';
  }
  if (secret === undefined) return 'credentialUnavailable';
  try {
    connection.inject(scope.credentialRef, secret);
    return 'injected';
  } catch {
    return 'effectUnknown';
  }
}

// Only the approved work fields from the role settings participate in prompt assembly.
export function workPrompt(settings: { responsibility: string; contextHint: string; escalationHint: string }) {
  return [settings.responsibility, settings.contextHint, settings.escalationHint].filter(Boolean).join('\n\n');
}
