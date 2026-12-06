import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import type { DeviceOwnerChallenge, OwnerChallenge } from '@rawdesk/contracts/owner';

import { budgetSubject, settingsReview } from './settings-review.js';

// Also compiled into the native signer. It runs there with only these strings,
// inside a fresh JS context with no Node bindings or caller-defined functions.
export function reviewOperation(config: string, controlId: string, raw: string, details: string,
  detailsHash: string, binding: string, bindingHash: string) {
  const reject = (code: string): never => { throw new Error(code); };
  const isAddress = (value: unknown, company: boolean) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const fields = company ? ['deviceId', 'instanceId', 'companyId'] : ['deviceId', 'instanceId'];
    const address = value as Record<string, unknown>;
    return Object.keys(address).length === fields.length &&
      fields.every(key => typeof address[key] === 'string' && address[key].length > 0);
  };
  const instance: InstanceConfiguration = JSON.parse(config);
  const challenge: OwnerChallenge | DeviceOwnerChallenge = JSON.parse(raw);
  const { operation, targetId, operationDigest, targetVersion } = challenge.request;
  const company = 'company' in challenge;
  const target = company ? challenge.company : challenge.device;
  const pair = operation === 'devices.pair' || operation === 'devices.unpair';
  if (!isAddress(target, company) || (instance.mode === 'company') !== company || (company && 'device' in challenge) ||
      (!company && (challenge.kind !== 'device' || !pair)) ||
      challenge.controlId !== controlId || target.deviceId !== instance.address.deviceId ||
      target.instanceId !== instance.address.instanceId) reject('INSTANCE_MISMATCH');
  if (!Number.isSafeInteger(challenge.expiresAtMs)) reject('INVALID_ARGUMENT');
  const change = JSON.parse(details);
  const batch = operation === 'owner.applySettings';
  if (operationDigest !== detailsHash || change.method !== operation ||
      (batch ? change.expectedVersion !== undefined || targetVersion !== 0 : change.expectedVersion !== targetVersion) ||
      !isAddress(change.target, company) || change.target.deviceId !== target.deviceId ||
      change.target.instanceId !== target.instanceId || (company && change.target.companyId !== challenge.company.companyId))
    reject('OWNER_DIGEST_MISMATCH');
  const params = change.params;
  if (batch) {
    if (!company || challenge.kind !== 'settings' || targetId !== 'owner.settings:' + challenge.company.companyId ||
        challenge.request.settingsBytes !== details || !Array.isArray(params.changes)) reject('OWNER_DIGEST_MISMATCH');
    return { expiry: challenge.expiresAtMs, prompt: settingsReview(params.changes, change.target.companyId) };
  }
  let effect: string;
  if (pair) {
    const { peer, connectionGeneration } = params.subject;
    if (targetId !== 'devices.trust:' + JSON.stringify([peer.address.deviceId, peer.address.instanceId]) ||
        !/^[0-9a-f]{64}$/.test(peer.fingerprint)) reject('OWNER_DIGEST_MISMATCH');
    let companies;
    if (peer.mode === 'company' && typeof peer.companyId === 'string' && peer.companyId.length && !('allowedCompanies' in peer)) {
      companies = peer.companyId;
    } else if (peer.mode === 'executor' && !('companyId' in peer) && Array.isArray(peer.allowedCompanies) &&
               peer.allowedCompanies.every((address: unknown) => isAddress(address, true))) {
      companies = peer.allowedCompanies;
    } else { return reject('OWNER_DIGEST_MISMATCH'); }
    effect = [operation === 'devices.pair' ? '允许配对' : '撤销配对', JSON.stringify(peer.address),
      'SHA-256 ' + peer.fingerprint, peer.mode, '公司 ' + JSON.stringify(companies),
      '连接代次 ' + connectionGeneration].join('\n');
  } else if (operation === 'approvals.approve' || operation === 'approvals.reject') {
    if (!binding || bindingHash !== params.bindingDigest || params.approvalId !== targetId) reject('OWNER_DIGEST_MISMATCH');
    const action = JSON.parse(binding);
    if (action.actionId !== params.actionId || !company || action.mailbox?.role?.companyId !== challenge.company.companyId ||
        action.originalAction?.round?.role?.companyId !== challenge.company.companyId ||
        (action.scope === undefined) !== (action.companyId === undefined) ||
        (action.companyId !== undefined && action.companyId !== challenge.company.companyId))
      reject('OWNER_DIGEST_MISMATCH');
    effect = JSON.stringify(action.operation) + '\n' + JSON.stringify(action.target);
    if (operation === 'approvals.reject') effect += '\n驳回原因 ' + JSON.stringify(params.reason);
  } else if (operation === 'budget.setLimit') {
    const { limit, scope, creditsEnabled } = params.limit;
    if (limit === null || limit === 'unlimited') return { expiry: challenge.expiresAtMs, prompt: budgetSubject(scope) + '上限改为不限' };
    if (!Number.isSafeInteger(limit) || limit < 0) reject('INVALID_ARGUMENT');
    const places = scope.kind === 'accountWindow' ? 2 : 6;
    const digits = String(limit).padStart(places + 1, '0');
    const fraction = digits.slice(-places).replace(/0+$/, '');
    const amount = digits.slice(0, -places) + (fraction ? '.' + fraction : '');
    effect = '上限 ' + amount + (places === 2 ? '%' : ' ' + scope.currency) + '\n' + JSON.stringify(scope);
    if (scope.kind === 'accountCredits') effect += '\n允许动用 credits ' + (creditsEnabled ? '开启' : '关闭');
  } else if (operation === 'privacy.setGrant' || operation === 'approvals.setRules') {
    effect = JSON.stringify(params);
  } else { return reject('INVALID_ARGUMENT'); }
  if (effect.includes('\0')) reject('INVALID_ARGUMENT');
  return { expiry: challenge.expiresAtMs, prompt: [operation, JSON.stringify(target), '目标 ' + JSON.stringify(targetId),
    '版本 ' + targetVersion, effect].join('\n') };
}
