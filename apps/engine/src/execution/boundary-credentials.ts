import { createHash } from 'node:crypto';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import { isDeepStrictEqual } from 'node:util';
import { grantRef, isCredentialKind, type CredentialScope } from '@rawdesk/privacy/grant';
import { injectForRestore } from '@rawdesk/privacy/injection';
import type { RoundAttempt } from '@rawdesk/contracts/round';
import type { TransactionReader, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { ResumeSession } from './round-boundary.js';
import { intentRef, put, type MailIntent } from './wake.js';

// Callers first validate the frozen grant on the authenticated execution.
export function scopedCredentialValue(companyId: string, scope: CredentialScope) {
  if (!isCredentialKind(scope.resourceKind)) return;
  const { businessId, execution, credentialRef } = scope;
  const key = createHash('sha256').update(JSON.stringify([
    companyId, businessId, execution.deviceId, execution.instanceId, credentialRef,
  ])).digest('hex');
  return process.env['RAWDESK_CREDENTIAL_' + key];
}

export function prepareBoundaryCredentials(tx: WriteTransaction, request: ResumeSession) {
  const { round } = request.target;
  const intent = tx.readRow(intentRef(round.attemptId))!.value as MailIntent;
  const attempt = tx.readRow({ domain: 'occupancy.attempt', id: round.attemptId })!.value as RoundAttempt<'wire'>;
  const businessId = intent.scope?.businessId;
  const names = businessId && intent.launchProfile?.credentials?.[businessId];
  const environment: Record<string, string> = {};
  const held: Record<string, number> = {};
  const tree = request.claim.tree.launchId;
  const ref = { domain: 'execution.boundaryCredentials', id: tree };
  if (names && businessId) {
    const frozen = new Map(intent.credentials);
    const result = injectForRestore(tx, attempt, { round, businessId, peer: intent.execution,
      inject(key, value) { environment[names[key]!] = value; held[key] = frozen.get(key)!; } }, frozen, scope =>
      Object.hasOwn(names, scope.credentialRef) ? scopedCredentialValue(tx.company.companyId, scope) : undefined, tree);
    if (!tx.readRow(ref)) {
      const auditIds: Record<string, string> = {};
      for (const { next } of result.changes.rows) {
        if (next.value.result !== 'injected') continue;
        auditIds[next.value.scope.credentialRef] = next.value.auditId;
        next.value.result = 'effectUnknown';
      }
      if (result.changes.rows.length) tx.apply(result.changes);
      put(tx, ref, { businessId, execution: intent.execution, held, names, auditIds });
    }
  }
  return environment;
}

// A process handshake confirms which authorized environment names actually
// reached the candidate. Keep an interrupted dispatch unknown until that proof.
export function confirmBoundaryCredentials(tx: WriteTransaction, launchId: string, injectedNames: readonly string[]) {
  const record = tx.readRow({ domain: 'execution.boundaryCredentials', id: launchId })?.value;
  if (!record) return;
  const names = record.names as Record<string,string>;
  for (const [key, id] of Object.entries(record.auditIds as Record<string,string> ?? {})) {
    const ref = { domain: 'privacy.injectionAudit', id };
    const audit = tx.readRow(ref)?.value;
    if (audit?.result === 'effectUnknown' && injectedNames.includes(names[key]!)) put(tx, ref, { ...audit, result: 'injected' });
  }
}

export function currentBoundaryCredentials(tx: Pick<TransactionReader,'readRow'>, launchId: string, businessId: string | undefined,
  execution: InstanceAddress, names: Record<string, string>) {
  const recorded = tx.readRow({ domain: 'execution.boundaryCredentials', id: launchId })?.value;
  if (!recorded) return !Object.keys(names).length;
  if (!businessId || businessId !== recorded.businessId || !isDeepStrictEqual(names, recorded.names) ||
      !isDeepStrictEqual(execution, recorded.execution)) return false;
  const authorized = Object.fromEntries(Object.keys(names).flatMap(credentialRef => {
    const grant = tx.readRow(grantRef({ businessId, execution, credentialRef }));
    return grant?.value.granted === true && isCredentialKind(grant.value.resourceKind) ? [[credentialRef, grant.version]] : [];
  }));
  return isDeepStrictEqual(recorded.held, authorized);
}
