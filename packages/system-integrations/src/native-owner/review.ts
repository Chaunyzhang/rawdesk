import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import type { DeviceOwnerChallenge, OwnerChallenge } from '@rawdesk/contracts/owner';

import { settingsReview } from './settings-review.js';

// Also compiled into the native signer. It runs there with only these strings,
// inside a fresh JS context with no Node bindings or caller-defined functions.
export function reviewOperation(config: string, controlId: string, raw: string, details: string,
  detailsHash: string, binding: string, bindingHash: string) {
  const reject = (code: string): never => { throw new Error(code); };
  const isAddress = (value: unknown, world: boolean) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const fields = world ? ['deviceId', 'instanceId', 'worldId'] : ['deviceId', 'instanceId'];
    const address = value as Record<string, unknown>;
    return Object.keys(address).length === fields.length &&
      fields.every(key => typeof address[key] === 'string' && address[key].length > 0);
  };
  const instance: InstanceConfiguration = JSON.parse(config);
  const challenge: OwnerChallenge | DeviceOwnerChallenge = JSON.parse(raw);
  const { operation, targetId, operationDigest, targetVersion } = challenge.request;
  const world = 'world' in challenge;
  const target = world ? challenge.world : challenge.device;
  const pair = operation === 'devices.pair' || operation === 'devices.unpair';
  if (!isAddress(target, world) || (instance.mode === 'world') !== world || (world && 'device' in challenge) ||
      (!world && (challenge.kind !== 'device' || !pair)) ||
      challenge.controlId !== controlId || target.deviceId !== instance.address.deviceId ||
      target.instanceId !== instance.address.instanceId) reject('INSTANCE_MISMATCH');
  if (world && operation !== 'owner.applySettings' && challenge.kind !== undefined) reject('INVALID_ARGUMENT');
  if (operation === 'owner.applySettings' || operation === 'budget.setLimit') {
    return { expiry: challenge.expiresAtMs, prompt: settingsReview(raw, details, detailsHash) };
  }
  if (!Number.isSafeInteger(challenge.expiresAtMs)) reject('INVALID_ARGUMENT');
  const change = JSON.parse(details);
  if (operationDigest !== detailsHash || change.method !== operation ||
      change.expectedVersion !== targetVersion ||
      !isAddress(change.target, world) || change.target.deviceId !== target.deviceId ||
      change.target.instanceId !== target.instanceId || (world && change.target.worldId !== challenge.world.worldId))
    reject('OWNER_DIGEST_MISMATCH');
  const params = change.params;
  let effect: string;
  if (pair) {
    const { peer, connectionGeneration } = params.subject;
    if (targetId !== 'devices.trust:' + JSON.stringify([peer.address.deviceId, peer.address.instanceId]) ||
        !/^[0-9a-f]{64}$/.test(peer.fingerprint)) reject('OWNER_DIGEST_MISMATCH');
    let worlds;
    if (peer.mode === 'world' && typeof peer.worldId === 'string' && peer.worldId.length && !('allowedWorlds' in peer)) {
      worlds = peer.worldId;
    } else if (peer.mode === 'executor' && !('worldId' in peer) && Array.isArray(peer.allowedWorlds) &&
               peer.allowedWorlds.every((address: unknown) => isAddress(address, true))) {
      worlds = peer.allowedWorlds;
    } else { return reject('OWNER_DIGEST_MISMATCH'); }
    effect = [operation === 'devices.pair' ? '允许配对' : '撤销配对', JSON.stringify(peer.address),
      'SHA-256 ' + peer.fingerprint, peer.mode, (peer.mode === 'world' ? '所属世界 ' : '获准服务的世界 ') + JSON.stringify(worlds),
      '连接代次 ' + connectionGeneration].join('\n');
  } else if (operation === 'approvals.approve' || operation === 'approvals.reject') {
    if (!binding || bindingHash !== params.bindingDigest || params.approvalId !== targetId) reject('OWNER_DIGEST_MISMATCH');
    const action = JSON.parse(binding);
    if (action.actionId !== params.actionId || !world || action.mailbox?.role?.worldId !== challenge.world.worldId ||
        action.originalAction?.round?.role?.worldId !== challenge.world.worldId ||
        (action.scope !== 'world' && action.scope !== 'node') ||
        action.worldId !== challenge.world.worldId ||
        (action.scope === 'world' ? 'scopeId' in action : typeof action.scopeId !== 'string' || !action.scopeId.length))
      reject('OWNER_DIGEST_MISMATCH');
    effect = JSON.stringify(action.operation) + '\n' + JSON.stringify(action.target);
    if (operation === 'approvals.reject') effect += '\n驳回原因 ' + JSON.stringify(params.reason);
  } else if (operation === 'privacy.setGrant' || operation === 'approvals.setRules') {
    effect = JSON.stringify(params);
  } else { return reject('INVALID_ARGUMENT'); }
  if (effect.includes('\0')) reject('INVALID_ARGUMENT');
  return { expiry: challenge.expiresAtMs, prompt: [operation, JSON.stringify(target), '目标 ' + JSON.stringify(targetId),
    '版本 ' + targetVersion, effect].join('\n') };
}
