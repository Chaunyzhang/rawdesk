import type { WorldAddress } from '@rawdesk/contracts/base';
import type { CredentialSetting, CredentialSnapshot, RegisteredCredential, ScopeGrant } from '@rawdesk/contracts/owner';
import { grantRef, grantTargetId, isCredentialKind, listGrants, setGrant, type GrantRowsSnapshot, type PrivacyReader } from './grant.js';

type Credential = CredentialSetting['credential'];
type Saved = Pick<RegisteredCredential, 'credentialRef' | 'valueVersion' | 'registeredAtMs' | 'updatedAtMs'>;

const fail = (code: string, location: string) => Object.assign(new Error(location), { code, location });

export const credentialRef = (worldId: string, ref: string) => ({ domain: 'privacy.credential', id: JSON.stringify([worldId, ref]) });

export function readCredential(tx: PrivacyReader, ref: string): (Saved & { version: number }) | undefined {
  const row = tx.readRow(credentialRef(tx.world.worldId, ref));
  return row && row.value.valueVersion !== 0 ? { ...(row.value as Saved), version: row.version } : undefined;
}

// The committed valueVersion of the credential, 0 when it has no value.
export function credentialValueVersion(tx: PrivacyReader, ref: string) {
  return (tx.readRow(credentialRef(tx.world.worldId, ref))?.value.valueVersion as number | undefined) ?? 0;
}

// Registering or replacing moves valueVersion one up; removing sets it to 0 and turns off every grant of the credential.
// A removed credential registers again from 1.
export function setCredential(tx: PrivacyReader, credential: Credential, grants: readonly ScopeGrant[], decisionId: string, nowMs: number) {
  if (credential.worldId !== tx.world.worldId) throw fail('INVALID_ARGUMENT', 'credential.worldId');
  const ref = credentialRef(tx.world.worldId, credential.credentialRef);
  const row = tx.readRow(ref);
  const current = (row?.value.valueVersion as number | undefined) ?? 0;
  const { valueVersion } = credential;
  if (valueVersion === 0 ? current === 0 : valueVersion !== current + 1) throw fail('INVALID_ARGUMENT', 'credential.valueVersion');
  const registeredAtMs = current === 0 ? nowMs : (row!.value as Saved).registeredAtMs;
  const value: Saved = { credentialRef: credential.credentialRef, valueVersion, registeredAtMs, updatedAtMs: nowMs };
  const revoked = valueVersion !== 0 ? [] : grants.filter(grant => grant.credentialRef === credential.credentialRef && grant.granted &&
    (grant.resourceKind ?? 'credential') === 'credential' && grant.worldId === tx.world.worldId).flatMap(grant => setGrant(tx,
    { ...grant, granted: false }, { operation: 'privacy.setGrant', decisionId, targetId: grantTargetId(grant),
      targetVersion: tx.readRow(grantRef(grant))?.version ?? 0 }).rows);
  return { version: (row?.version ?? 0) + 1,
    rows: [{ ref, expectedVersion: row?.version ?? 0, next: { version: (row?.version ?? 0) + 1, value } }, ...revoked] };
}

// Registered credentials of the world from one committed snapshot, by name, each with its grants that are on.
export function listCredentials(snapshot: GrantRowsSnapshot, world: WorldAddress): CredentialSnapshot {
  const grants = listGrants(snapshot, world, {}, 1).grants.filter(item => item.grant.granted && isCredentialKind(item.grant.resourceKind));
  const credentials = snapshot.rows.filter(({ ref, row }) => ref.domain === 'privacy.credential' && row.value.valueVersion !== 0)
    .map(({ row }) => ({ ...(row.value as Saved), version: row.version }))
    .sort((a, b) => a.credentialRef < b.credentialRef ? -1 : a.credentialRef > b.credentialRef ? 1 : 0)
    .map(({ credentialRef, valueVersion, registeredAtMs, updatedAtMs, version }) => ({ credentialRef, version, valueVersion, registeredAtMs, updatedAtMs,
      grants: grants.filter(item => item.grant.credentialRef === credentialRef) }));
  return { credentials };
}
