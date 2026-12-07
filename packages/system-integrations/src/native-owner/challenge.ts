import { createHash } from 'node:crypto';
import { canonicalJson, type InstanceConfiguration } from '@rawdesk/contracts/base';
import { getValidator as approvalSchema } from '@rawdesk/contracts/approval/validate';
import { getValidator as deviceSchema } from '@rawdesk/contracts/devices/validate';
import { isChallengeControl, ownerChallengeBytes, ownerChallengeFields, scopeGrantKeys, type BudgetLimitEdit, type DeviceOwnerChallenge,
  type OwnerChallenge, type ScopeGrant } from '@rawdesk/contracts/owner';
import { reviewOperation } from './review.js';
import { getValidator as ownerSchema } from '@rawdesk/contracts/owner/validate';

export type Challenge = OwnerChallenge | DeviceOwnerChallenge;
// Same stdin packet as the details-bearing macOS owner client.
export interface ConfirmationPacket { challenge: string; details: string; binding?: string }
export const sha256 = (bytes: string | Uint8Array) => createHash('sha256').update(bytes).digest('hex');

function mismatch(): never { throw new Error('OWNER_DIGEST_MISMATCH'); }
function invalid(): never { throw new Error('INVALID_ARGUMENT'); }

function parse(text: string) {
  try { return JSON.parse(text); } catch { return invalid(); }
}

export function checkExpiry(challenge: Challenge, now: number) {
  if (now >= challenge.expiresAtMs) throw new Error('OWNER_CHALLENGE_EXPIRED');
}

export function inspectChallenge(instance: InstanceConfiguration, controlId: string, packet: ConfirmationPacket) {
  const challenge: Challenge = parse(packet.challenge);
  const company = instance.mode === 'company';
  if (!ownerSchema(company ? '#/definitions/OwnerChallenge' : '#/definitions/DeviceOwnerChallenge')(ownerChallengeFields(challenge))) invalid();
  const issuer = 'company' in challenge ? challenge.company : challenge.device;
  if (!isChallengeControl({ principal: 'owner', address: instance.address, controlId }, issuer, challenge))
    throw new Error('INSTANCE_MISMATCH');

  const bytes = Buffer.from(packet.challenge, 'utf8');
  if (!bytes.equals(ownerChallengeBytes(challenge))) mismatch();
  const { operation, targetId, targetVersion, operationDigest } = challenge.request;
  if (sha256(packet.details) !== operationDigest) mismatch();
  const details = parse(packet.details);
  if (details?.method !== operation || (operation === 'owner.applySettings' ? details.expectedVersion !== undefined || targetVersion !== 0 : details.expectedVersion !== targetVersion) ||
      canonicalJson(details.target) !== canonicalJson(issuer) || canonicalJson(details) !== packet.details) mismatch();
  const params = details.params;
  if (!params || typeof params !== 'object' || Array.isArray(params)) invalid();

  switch (operation) {
    case 'devices.pair':
    case 'devices.unpair':
      if (!deviceSchema('#/definitions/TrustSubject')(params.subject) ||
          (operation === 'devices.pair' && (typeof params.pairingId !== 'string' || !params.pairingId))) invalid();
      break;
    case 'approvals.approve':
    case 'approvals.reject':
      if (!packet.binding || !approvalSchema('#/definitions/ActionBinding')(parse(packet.binding)) ||
          (operation === 'approvals.reject' && (typeof params.reason !== 'string' || !params.reason))) invalid();
      break;
    case 'owner.applySettings':
      if (challenge.kind !== 'settings' || challenge.request.settingsBytes !== packet.details) mismatch();
      if (Object.keys(params).length !== 1 || !ownerSchema('#/definitions/ApplySettingsParams')(params)) invalid();
      break;
    case 'budget.setLimit': {
      if (!ownerSchema('#/definitions/BudgetLimitEdit')(params.limit)) invalid();
      const { scope } = params.limit as BudgetLimitEdit;
      if (targetId !== ['budget.limit', scope.kind, scope.scopeId, ...(scope.windowId ? [scope.windowId] : [])].join(':')) mismatch();
      break;
    }
    case 'privacy.setGrant':
      if (!ownerSchema('#/definitions/ScopeGrant')(params.grant)) invalid();
      if (targetId !== scopeGrantKeys(params.grant as ScopeGrant).targetId) mismatch();
      break;
    case 'approvals.setRules':
      if (!('companyId' in issuer) || targetId !== 'approvals.rules:' + issuer.companyId) mismatch();
      if (!approvalSchema('#/definitions/RuleSet')({ version: targetVersion, rules: params.rules })) invalid();
      break;
    default: invalid();
  }
  const { prompt } = reviewOperation(canonicalJson(instance), controlId, packet.challenge, packet.details,
    operationDigest, packet.binding ?? '', sha256(packet.binding ?? ''));
  return { challenge, bytes, prompt };
}
