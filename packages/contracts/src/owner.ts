import { canonicalJson, type CompanyAddress, type InstanceAddress } from './base.js';
import type { DeviceOwnerChallenge, OwnerChallenge, ScopeGrant } from '../generated/owner/types.js';

export type * from '../generated/owner/types.js';

export function ownerChallengeBytes(challenge: OwnerChallenge | DeviceOwnerChallenge): Uint8Array {
  return new TextEncoder().encode(canonicalJson(challenge));
}

// Supplied by the authenticated local connection after looking up its registered
// control key. A peer device key and a role/session token are ineligible.
export interface LocalOwnerControl {
  principal: 'owner';
  controlId: string;
  address: InstanceAddress;
}

export function isChallengeControl(
  control: (Omit<LocalOwnerControl, 'principal'> & { principal: 'owner' | 'role' | 'device' }) | undefined,
  target: CompanyAddress | InstanceAddress, challenge: OwnerChallenge | DeviceOwnerChallenge,
): boolean {
  if (control?.principal !== 'owner') return false;
  const companyTarget = 'companyId' in target && target.companyId !== undefined;
  const companyChallenge = 'company' in challenge;
  if (companyChallenge && 'kind' in challenge && challenge.kind === 'device') return false;
  if (companyTarget !== companyChallenge || (companyTarget && companyChallenge && target.companyId !== challenge.company.companyId)) return false;
  const issuer = companyChallenge ? challenge.company : challenge.device;
  return control.controlId === challenge.controlId &&
    control.address.deviceId === target.deviceId && control.address.instanceId === target.instanceId &&
    issuer.deviceId === target.deviceId && issuer.instanceId === target.instanceId;
}

export function scopeGrantKeys(grant: Omit<ScopeGrant, 'granted'>) {
  const { businessId, execution, credentialRef } = grant;
  const domain = grant.resourceKind === 'browserIdentity' ? 'privacy.browserIdentityGrant' : 'privacy.grant';
  const parts = [businessId, execution.deviceId, execution.instanceId, credentialRef];
  const id = JSON.stringify(parts);
  // Keep the installed credential target spelling. The digest also binds the
  // complete structured scope. New browser targets use an unambiguous tuple.
  const targetId = domain + ':' + (grant.resourceKind === 'browserIdentity' ? id : parts.join(':'));
  return { row: { domain, id }, targetId };
}
