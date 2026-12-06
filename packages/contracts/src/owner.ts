import { canonicalJson, type CompanyAddress, type InstanceAddress, type WireCommandEnvelope } from './base.js';
import type { DeviceOwnerChallenge, OwnerChallenge, OwnerDecision, ScopeGrant } from '../generated/owner/types.js';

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
  target: CompanyAddress | InstanceAddress, challenge: OwnerChallenge | (DeviceOwnerChallenge & { company?: CompanyAddress }),
): boolean {
  if (control?.principal !== 'owner') return false;
  const companyTarget = 'companyId' in target && target.companyId !== undefined;
  if (challenge.kind === 'device' && 'company' in challenge) return false;
  const companyChallenge = challenge.kind !== 'device';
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

// Public byte contracts used by desktop, CLI, company writer and the presence services.
export function ownerOperationBytes(command: Pick<WireCommandEnvelope, 'method' | 'target' | 'params' | 'expectedVersion'>): string {
  const { proof, desktop, ...params } = command.params;
  return canonicalJson({ method: command.method, target: command.target, expectedVersion: command.expectedVersion, params });
}

export function settingsChallengeRequest(target: CompanyAddress, settingsBytes: string, operationDigest: string) {
  return { operation: 'owner.applySettings', operationDigest, targetId: 'owner.settings:' + target.companyId,
    targetVersion: 0, settingsBytes };
}

// The owner service signs the lower-case SHA-256 of the credential's 32 raw bytes only at enrollment.
export function desktopEnrollmentBytes(controlId: string, credentialDigest: string): string {
  return 'RawDesk/desktop-budget/v1\n' + controlId + '\n' + credentialDigest;
}

// A setting can be covered by the batch decision or by the enrolled desktop's budget authority.
export type SettingDecision = Pick<OwnerDecision, 'operation' | 'targetId' | 'targetVersion' | 'commandId' | 'decisionId'>
  & Partial<OwnerDecision>;
