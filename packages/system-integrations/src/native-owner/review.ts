import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import type { DeviceOwnerChallenge, OwnerChallenge } from '@rawdesk/contracts/owner';

// Also compiled into the native signer. It runs there with only these strings,
// inside a fresh JS context with no Node bindings or caller-defined functions.
export function reviewOperation(config: string, controlId: string, raw: string, details: string,
  detailsHash: string, binding: string, bindingHash: string) {
  const reject = (code: string): never => { throw new Error(code); };
  const instance: InstanceConfiguration = JSON.parse(config);
  const challenge: OwnerChallenge | DeviceOwnerChallenge = JSON.parse(raw);
  const { operation, targetId, operationDigest, targetVersion } = challenge.request;
  const company = 'company' in challenge;
  const target = company ? challenge.company : challenge.device;
  const pair = operation === 'devices.pair' || operation === 'devices.unpair';
  if ((instance.mode === 'company') !== company || (company && 'device' in challenge) ||
      (!company && (challenge.kind !== 'device' || !pair)) ||
      challenge.controlId !== controlId || target.deviceId !== instance.address.deviceId ||
      target.instanceId !== instance.address.instanceId) reject('INSTANCE_MISMATCH');
  if (!Number.isSafeInteger(challenge.expiresAtMs)) reject('INVALID_ARGUMENT');
  const change = JSON.parse(details);
  if (operationDigest !== detailsHash || change.method !== operation || change.expectedVersion !== targetVersion ||
      JSON.stringify(change.target) !== JSON.stringify(target)) reject('OWNER_DIGEST_MISMATCH');
  const params = change.params;
  let effect: string;
  if (pair) {
    const { peer, connectionGeneration } = params.subject;
    if (targetId !== 'devices.trust:' + JSON.stringify([peer.address.deviceId, peer.address.instanceId]) ||
        !/^[0-9a-f]{64}$/.test(peer.fingerprint)) reject('OWNER_DIGEST_MISMATCH');
    effect = [operation === 'devices.pair' ? '允许配对' : '撤销配对', JSON.stringify(peer.address),
      'SHA-256 ' + peer.fingerprint, peer.mode, '公司 ' + JSON.stringify(peer.companyId ?? peer.allowedCompanies),
      '连接代次 ' + connectionGeneration].join('\n');
  } else if (operation === 'approvals.approve' || operation === 'approvals.reject') {
    if (!binding || bindingHash !== params.bindingDigest || params.approvalId !== targetId) reject('OWNER_DIGEST_MISMATCH');
    const action = JSON.parse(binding);
    if (action.actionId !== params.actionId || !company || action.companyId !== challenge.company.companyId)
      reject('OWNER_DIGEST_MISMATCH');
    effect = JSON.stringify(action.operation) + '\n' + JSON.stringify(action.target);
    if (operation === 'approvals.reject') effect += '\n驳回原因 ' + JSON.stringify(params.reason);
  } else if (operation === 'budget.setLimit') {
    const { limit, scope, creditsEnabled } = params.limit;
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
