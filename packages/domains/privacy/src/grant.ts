import { randomUUID } from 'node:crypto';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { scopeGrantKeys } from '@rawdesk/contracts/owner';
import type { GrantSnapshot, OwnerDecision, ScopeGrant, VersionedGrant } from '@rawdesk/contracts/owner';

export type CredentialScope = Omit<ScopeGrant, 'granted'>;

// The privacy domain only needs the current world snapshot, never a database handle.
export interface PrivacyReader {
  readonly world: WorldAddress;
  readRow(ref: { domain: string; id: string }): { version: number; value: Record<string, unknown> } | undefined;
}

export interface GrantRowsSnapshot {
  watermark: number;
  rows: readonly { ref: { domain: string }; row: { version: number; value: Record<string, unknown> } }[];
}

export const grantDomains = ['privacy.grant', 'privacy.browserIdentityGrant'] as const;
export const browserRuntimeReason = '本构建尚无浏览实例运行时（Stage-5 交付）';

export function isCredentialKind(kind: unknown) {
  return kind === undefined || kind === 'credential';
}

function keys(scope: CredentialScope) {
  if (!isCredentialKind(scope.resourceKind) && scope.resourceKind !== 'browserIdentity') {
    throw Object.assign(new Error('grant.resourceKind'), { code: 'INVALID_ARGUMENT', location: 'grant.resourceKind' });
  }
  return scopeGrantKeys(scope);
}

export function grantRef(scope: CredentialScope) { return keys(scope).row; }
export function grantTargetId(scope: CredentialScope) { return keys(scope).targetId; }

function wireGrant({ scope, worldId, scopeId, execution: { deviceId, instanceId }, credentialRef, granted, resourceKind }: ScopeGrant): ScopeGrant {
  return {
    scope, worldId, ...(scope === 'node' && scopeId !== undefined && { scopeId }),
    execution: { deviceId, instanceId }, credentialRef, granted,
    ...(resourceKind === 'browserIdentity' && { resourceKind }),
  };
}

function compareText(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// The trusted reader supplies one committed world snapshot. Row versions remain
// local to their full scope, including revoked rows. All results fit in one page.
export function listGrants(
  snapshot: GrantRowsSnapshot,
  world: WorldAddress,
  filter: { scope?: 'world' | 'node'; worldId?: string; scopeId?: string },
  connectionGeneration: number,
): GrantSnapshot {
  const grants: VersionedGrant[] = [];
  const effectiveWorldId = filter.worldId ?? world.worldId;
  for (const { ref, row } of snapshot.rows) {
    if (!grantDomains.some(domain => domain === ref.domain)) continue;
    const grant = row.value as ScopeGrant;
    if (grant.worldId !== effectiveWorldId) continue;
    if (filter.scope !== undefined && grant.scope !== filter.scope) continue;
    if (filter.scope === 'node' && filter.scopeId !== undefined && grant.scopeId !== filter.scopeId) continue;
    if (ref.domain !== grantRef(grant).domain) throw Error('Grant in incorrect resource domain');
    grants.push({ grant: wireGrant(grant), version: row.version, ...(grant.resourceKind === 'browserIdentity' && {
      runtimeAvailability: { available: false, reason: browserRuntimeReason },
    }) });
  }
  grants.sort(({ grant: a }, { grant: b }) =>
    compareText(a.scope, b.scope) ||
    compareText(a.worldId, b.worldId) ||
    compareText(a.scope === 'node' ? (a.scopeId ?? '') : '', b.scope === 'node' ? (b.scopeId ?? '') : '') ||
    compareText(a.execution.deviceId, b.execution.deviceId) ||
    compareText(a.execution.instanceId, b.execution.instanceId) || compareText(a.credentialRef, b.credentialRef) ||
    Number(a.resourceKind === 'browserIdentity') - Number(b.resourceKind === 'browserIdentity'));
  const { deviceId, instanceId, worldId } = world;
  const responseFilter = filter.scope === 'world' ? { scope: 'world' as const, worldId: effectiveWorldId } :
    filter.scope === 'node' && filter.scopeId !== undefined ? { scope: 'node' as const, worldId: effectiveWorldId, scopeId: filter.scopeId } :
    {};
  return { grants, position: {
    target: { deviceId, instanceId, worldId }, filter: responseFilter, snapshotId: randomUUID(),
    watermark: snapshot.watermark, connectionGeneration, complete: true,
  } };
}

// Called by the writer after verification, in the transaction consuming this decision.
export function setGrant(tx: PrivacyReader, grant: ScopeGrant, decision: Pick<OwnerDecision, 'operation' | 'decisionId' | 'targetId' | 'targetVersion'>) {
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
