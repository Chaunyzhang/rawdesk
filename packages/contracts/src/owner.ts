import { createHash } from 'node:crypto';
import { canonicalJson, type WorldAddress, type InstanceAddress, type WireCommandEnvelope } from './base.js';
import type { DeviceOwnerChallenge, OwnerChallenge, OwnerDecision, ScopeGrant, SettingsChange } from '../generated/owner/types.js';

export type * from '../generated/owner/types.js';

export function ownerChallengeBytes(challenge: OwnerChallenge | DeviceOwnerChallenge): Uint8Array {
  return new TextEncoder().encode(canonicalJson(challenge));
}

// An older signer validates the fields it understands, but hashes and returns
// the original envelope, including future metadata from the issuing engine.
export function ownerChallengeFields(challenge: OwnerChallenge | DeviceOwnerChallenge) {
  if (!challenge || typeof challenge !== 'object' || !('world' in challenge) || 'device' in challenge) return challenge;
  const { challengeId, controlId, world, request, expiresAtMs } = challenge;
  return { challengeId, controlId, world, request, expiresAtMs,
    ...('kind' in challenge && { kind: challenge.kind }),
    ...('roleNames' in challenge && { roleNames: challenge.roleNames }) };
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
  target: WorldAddress | InstanceAddress, challenge: OwnerChallenge | (DeviceOwnerChallenge & { world?: WorldAddress }),
): boolean {
  if (control?.principal !== 'owner') return false;
  const worldTarget = 'worldId' in target && target.worldId !== undefined;
  if (!challenge || typeof challenge !== 'object') return false;
  const worldChallenge = 'world' in challenge && !!challenge.world && !('device' in challenge) &&
    (challenge.kind === undefined || challenge.kind === 'settings');
  const deviceChallenge = challenge.kind === 'device' && !!challenge.device && !('world' in challenge);
  if (worldTarget ? !worldChallenge || target.worldId !== challenge.world.worldId : !deviceChallenge) return false;
  const issuer = worldChallenge ? challenge.world : deviceChallenge ? challenge.device : undefined;
  if (!issuer) return false;
  return control.controlId === challenge.controlId &&
    control.address.deviceId === target.deviceId && control.address.instanceId === target.instanceId &&
    issuer.deviceId === target.deviceId && issuer.instanceId === target.instanceId;
}

export function scopeGrantKeys(grant: Omit<ScopeGrant, 'granted'>) {
  const { scope, worldId, scopeId, execution, credentialRef } = grant;
  const domain = grant.resourceKind === 'browserIdentity' ? 'privacy.browserIdentityGrant' : 'privacy.grant';
  const id = JSON.stringify([scope, worldId, scope === 'node' ? scopeId! : null, execution.deviceId, execution.instanceId, credentialRef]);
  const targetParts = scope === 'node'
    ? [scope, worldId, scopeId!, execution.deviceId, execution.instanceId, credentialRef]
    : [scope, worldId, execution.deviceId, execution.instanceId, credentialRef];
  const targetId = domain + ':' + (grant.resourceKind === 'browserIdentity' ? id : targetParts.join(':'));
  return { row: { domain, id }, targetId };
}

// The keychain entry of a registered credential: this instance, this world and the name. Only a digest is stored there,
// so names never need quoting and instances on the same computer use separate entries. It is not access control: any
// process of the same system user can read the entry with /usr/bin/security.
export function credentialKey(world: Pick<WorldAddress, 'deviceId' | 'instanceId' | 'worldId'>, ref: string) {
  return createHash('sha256').update(JSON.stringify([world.deviceId, world.instanceId, world.worldId, ref])).digest('hex');
}

// Compare the identities inside an already structurally validated edit. An omitted
// resource kind uses the same credential row as the explicit default.
export function sameSettingsTarget(item: SettingsChange, worldId: string) {
  if (item.method === 'budget.setLimit') {
    const scope = item.params.limit!.scope;
    return canonicalJson(item.before.limit!.scope) === canonicalJson(scope) &&
      (scope.kind !== 'world' || scope.scopeId === worldId);
  }
  if (item.method === 'privacy.setCredential') {
    const from = item.before.credential!, to = item.params.credential!;
    return from.worldId === worldId && to.worldId === worldId && from.credentialRef === to.credentialRef;
  }
  if (item.method === 'privacy.setGrant') {
    const from = item.before.grant!, to = item.params.grant!;
    return from.scope === to.scope && from.worldId === to.worldId && from.worldId === worldId &&
      (from.scope !== 'node' || from.scopeId === to.scopeId) &&
      from.credentialRef === to.credentialRef &&
      from.execution.deviceId === to.execution.deviceId && from.execution.instanceId === to.execution.instanceId &&
      (from.resourceKind ?? 'credential') === (to.resourceKind ?? 'credential');
  }
  return true;
}

// Public byte contracts used by desktop, CLI, world writer and the presence services.
export function ownerOperationBytes(command: Pick<WireCommandEnvelope, 'method' | 'target' | 'params' | 'expectedVersion'>): string {
  const { proof, desktop, ...params } = command.params;
  return canonicalJson({ method: command.method, target: command.target, expectedVersion: command.expectedVersion, params });
}

export function settingsChallengeRequest(target: WorldAddress, settingsBytes: string, operationDigest: string) {
  return { operation: 'owner.applySettings', operationDigest, targetId: 'owner.settings:' + target.worldId,
    targetVersion: 0, settingsBytes };
}

// The owner service signs the lower-case SHA-256 of the credential's 32 raw bytes only at enrollment.
export function desktopEnrollmentBytes(controlId: string, credentialDigest: string): string {
  return 'RawDesk/desktop-budget/v1\n' + controlId + '\n' + credentialDigest;
}

// A setting can be covered by the batch decision or by the enrolled desktop's budget authority.
export type SettingDecision = Pick<OwnerDecision, 'operation' | 'targetId' | 'targetVersion' | 'commandId' | 'decisionId'>
  & Partial<OwnerDecision>;
