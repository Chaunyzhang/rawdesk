import { randomUUID } from 'node:crypto';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { GrantSnapshot, OwnerDecision, ScopeGrant, VersionedGrant } from '@rawdesk/contracts/owner';

export type CredentialScope = Omit<ScopeGrant, 'granted'>;

// The privacy domain only needs the current company snapshot, never a database handle.
export interface PrivacyReader {
  readonly company: CompanyAddress;
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
}

export interface GrantRowsSnapshot {
  watermark: number;
  rows: readonly { ref: { domain: string }; row: { version: number; value: Record<string, unknown> } }[];
}

export function grantRef({ businessId, execution, credentialRef }: CredentialScope) {
  return {
    domain: 'privacy.grant',
    id: JSON.stringify([businessId, execution.deviceId, execution.instanceId, credentialRef]),
  };
}

export function grantTargetId({ businessId, execution, credentialRef }: CredentialScope) {
  return ['privacy.grant', businessId, execution.deviceId, execution.instanceId, credentialRef].join(':');
}

function wireGrant({ businessId, execution: { deviceId, instanceId }, credentialRef, granted }: ScopeGrant): ScopeGrant {
  return { businessId, execution: { deviceId, instanceId }, credentialRef, granted };
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The trusted reader supplies one committed company snapshot. Row versions remain
// local to their full scope, including revoked rows. All results fit in one page.
export function listGrants(
  snapshot: GrantRowsSnapshot, company: CompanyAddress, businessId: string, connectionGeneration: number,
): GrantSnapshot {
  const grants: VersionedGrant[] = [];
  for (const { ref, row } of snapshot.rows) {
    if (ref.domain === 'privacy.grant' && row.value.businessId === businessId) {
      grants.push({ grant: wireGrant(row.value as ScopeGrant), version: row.version });
    }
  }
  grants.sort(({ grant: a }, { grant: b }) => compareText(a.execution.deviceId, b.execution.deviceId) ||
    compareText(a.execution.instanceId, b.execution.instanceId) || compareText(a.credentialRef, b.credentialRef));
  const { deviceId, instanceId, companyId } = company;
  return { grants, position: {
    target: { deviceId, instanceId, companyId }, filter: { businessId }, snapshotId: randomUUID(),
    watermark: snapshot.watermark, connectionGeneration, complete: true,
  } };
}

// Called by the writer after verification, in the transaction consuming this decision.
export function setGrant(tx: PrivacyReader, grant: ScopeGrant, decision: OwnerDecision) {
  const ref = grantRef(grant);
  const version = tx.readRow(ref)?.version ?? 0;
  if (decision.operation !== 'privacy.setGrant' || decision.targetId !== grantTargetId(grant)) {
    throw Object.assign(new Error('owner.proof.target'), { code: 'ACCESS_DENIED', location: 'owner.proof.target' });
  }
  if (version !== decision.targetVersion) {
    throw Object.assign(new Error('expectedVersion'), { code: 'WRITE_CONFLICT', location: 'expectedVersion' });
  }
  return { rows: [{
    ref, expectedVersion: version, next: {
      version: version + 1,
      value: { ...wireGrant(grant), decisionId: decision.decisionId },
    },
  }] };
}
