import type { InstanceConfiguration } from '@rawdesk/contracts/base';
import type { DeviceOwnerChallenge, OwnerChallenge } from '@rawdesk/contracts/owner';

import { settingsReview } from './settings-review.js';

// Shared challenge-envelope verifier embedded alongside reviewChallenge and reviewShownChallenge.
export function reviewChallengeEnvelope(identityJson: string, controlId: string, raw: string) {
  const reject = (code: string): never => { throw new Error(code); };
  const isAddress = (value: unknown, world: boolean) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const fields = world ? ['deviceId', 'instanceId', 'worldId'] : ['deviceId', 'instanceId'];
    const address = value as Record<string, unknown>;
    return Object.keys(address).length === fields.length &&
      fields.every(key => typeof address[key] === 'string' && address[key].length > 0);
  };
  let identity: { instanceId?: unknown; deviceId?: unknown; mode?: unknown };
  let challenge: OwnerChallenge | DeviceOwnerChallenge;
  try {
    identity = JSON.parse(identityJson);
    challenge = JSON.parse(raw);
  } catch { return reject('INVALID_ARGUMENT'); }
  if (!identity || typeof identity !== 'object' || Array.isArray(identity) ||
      typeof identity.instanceId !== 'string' || !identity.instanceId.length ||
      (identity.deviceId !== undefined && (typeof identity.deviceId !== 'string' || !identity.deviceId.length)) ||
      (identity.mode !== undefined && identity.mode !== 'world' && identity.mode !== 'executor') ||
      !challenge || typeof challenge !== 'object' || Array.isArray(challenge) ||
      !challenge.request || typeof challenge.request !== 'object' || Array.isArray(challenge.request))
    reject('INVALID_ARGUMENT');
  const { operation, targetId, operationDigest, targetVersion } = challenge.request;
  const world = 'world' in challenge;
  const target = world ? (challenge as OwnerChallenge).world : (challenge as DeviceOwnerChallenge).device;
  const pair = operation === 'devices.pair' || operation === 'devices.unpair';
  if (!isAddress(target, world) ||
      (identity.mode !== undefined && (identity.mode === 'world') !== world) ||
      (world && 'device' in challenge) ||
      (!world && (challenge.kind !== 'device' || !pair)) ||
      challenge.controlId !== controlId ||
      (identity.deviceId !== undefined && target.deviceId !== identity.deviceId) ||
      target.instanceId !== identity.instanceId)
    reject('INSTANCE_MISMATCH');
  if (world && operation !== 'owner.applySettings' && challenge.kind !== undefined) reject('INVALID_ARGUMENT');
  if (typeof operation !== 'string' || !operation.length ||
      typeof targetId !== 'string' || !targetId.length || targetId.includes('\0') ||
      typeof challenge.challengeId !== 'string' || !challenge.challengeId.length ||
      !Number.isSafeInteger(challenge.expiresAtMs) || challenge.expiresAtMs < 0 ||
      !Number.isSafeInteger(targetVersion) || targetVersion < 0)
    reject('INVALID_ARGUMENT');
  return { challenge, target, world, worldId: world ? (target as OwnerChallenge['world']).worldId : '',
    operation, targetId, operationDigest, targetVersion, isAddress };
}

// Pure signer-independent review core embedded into Windows/Linux (V8) and macOS (JavaScriptCore).
// Callers supply only their verified local instance identity fields; no InstanceConfiguration file is required.
export function reviewChallenge(identityJson: string, controlId: string, raw: string, details: string,
  detailsHash: string, binding: string, bindingHash: string) {
  const reject = (code: string): never => { throw new Error(code); };
  const { challenge, target, world, worldId, operation, targetId, operationDigest, targetVersion, isAddress } =
    reviewChallengeEnvelope(identityJson, controlId, raw);
  if (operation === 'owner.applySettings' || operation === 'budget.setLimit') {
    return { expiry: challenge.expiresAtMs, prompt: settingsReview(raw, details, detailsHash) };
  }
  let change: Record<string, unknown>;
  try { change = JSON.parse(details); } catch { return reject('INVALID_ARGUMENT'); }
  if (!change || typeof change !== 'object' || Array.isArray(change) ||
      !change.params || typeof change.params !== 'object' || Array.isArray(change.params) ||
      Object.keys(change).some(key => key !== 'method' && key !== 'target' && key !== 'expectedVersion' && key !== 'params'))
    reject('INVALID_ARGUMENT');
  if (operationDigest !== detailsHash || change.method !== operation ||
      change.expectedVersion !== targetVersion ||
      !isAddress(change.target, world) || (change.target as { deviceId: string }).deviceId !== target.deviceId ||
      (change.target as { instanceId: string }).instanceId !== target.instanceId ||
      (world && (change.target as { worldId: string }).worldId !== worldId))
    reject('OWNER_DIGEST_MISMATCH');
  const params = change.params as Record<string, any>;
  let effect: string;
  if (operation === 'devices.pair' || operation === 'devices.unpair') {
    const pair = operation === 'devices.pair';
    const expectedKeys = pair ? ['subject', 'pairingId'] : ['subject'];
    if (Object.keys(params).length !== expectedKeys.length || !expectedKeys.every(key => Object.hasOwn(params, key)))
      reject('INVALID_ARGUMENT');
    if (pair && (typeof params.pairingId !== 'string' || !params.pairingId.length)) reject('INVALID_ARGUMENT');
    const subject = params.subject;
    if (!subject || typeof subject !== 'object' || Array.isArray(subject) ||
        Object.keys(subject).length !== 2 || !Object.hasOwn(subject, 'peer') || !Object.hasOwn(subject, 'connectionGeneration') ||
        !Number.isSafeInteger(subject.connectionGeneration) || subject.connectionGeneration < 0)
      reject('INVALID_ARGUMENT');
    const peer = subject.peer;
    const peerAllowed = ['address', 'mode', 'fingerprint', 'worldId', 'allowedWorlds'];
    if (!peer || typeof peer !== 'object' || Array.isArray(peer) ||
        !isAddress(peer.address, false) || typeof peer.mode !== 'string' || typeof peer.fingerprint !== 'string' ||
        Object.keys(peer).some(key => !peerAllowed.includes(key)))
      reject('INVALID_ARGUMENT');
    if (targetId !== 'devices.trust:' + JSON.stringify([peer.address.deviceId, peer.address.instanceId]) ||
        !/^[0-9a-f]{64}$/.test(peer.fingerprint)) reject('OWNER_DIGEST_MISMATCH');
    let worlds: unknown;
    if (peer.mode === 'world' && typeof peer.worldId === 'string' && peer.worldId.length && !('allowedWorlds' in peer)) {
      worlds = peer.worldId;
    } else if (peer.mode === 'executor' && !('worldId' in peer) && Array.isArray(peer.allowedWorlds) &&
               peer.allowedWorlds.every((address: unknown) => isAddress(address, true))) {
      worlds = peer.allowedWorlds;
    } else { return reject('OWNER_DIGEST_MISMATCH'); }
    effect = [pair ? '允许配对' : '撤销配对', JSON.stringify(peer.address),
      'SHA-256 ' + peer.fingerprint, peer.mode, (peer.mode === 'world' ? '所属世界 ' : '获准服务的世界 ') + JSON.stringify(worlds),
      '连接代次 ' + subject.connectionGeneration].join('\n');
  } else if (operation === 'approvals.approve' || operation === 'approvals.reject') {
    const rejectOp = operation === 'approvals.reject';
    const expectedKeys = rejectOp ? ['approvalId', 'actionId', 'bindingDigest', 'reason'] : ['approvalId', 'actionId', 'bindingDigest'];
    if (Object.keys(params).length !== expectedKeys.length || !expectedKeys.every(key => Object.hasOwn(params, key)))
      reject('INVALID_ARGUMENT');
    if (typeof params.actionId !== 'string' || !params.actionId.length) reject('INVALID_ARGUMENT');
    if (rejectOp && (typeof params.reason !== 'string' || !params.reason.length)) reject('INVALID_ARGUMENT');
    if (!binding || bindingHash !== params.bindingDigest || params.approvalId !== targetId) reject('OWNER_DIGEST_MISMATCH');
    let parsed: unknown;
    try { parsed = JSON.parse(binding); } catch { return reject('INVALID_ARGUMENT'); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return reject('INVALID_ARGUMENT');
    const action = parsed as Record<string, any>;
    const original = action.originalAction;
    if (action.actionId !== params.actionId || !world || action.mailbox?.role?.worldId !== worldId ||
        original?.round?.role?.worldId !== worldId ||
        'businessId' in action ||
        original?.businessId !== undefined ||
        (action.scope !== 'world' && action.scope !== 'node') ||
        action.worldId !== worldId ||
        (action.scope === 'world' ? 'scopeId' in action : typeof action.scopeId !== 'string' || !action.scopeId.length) ||
        !original || typeof original !== 'object' || Array.isArray(original) ||
        (original.scope !== 'world' && original.scope !== 'node') ||
        original.worldId !== worldId ||
        (original.scope === 'world' ? 'scopeId' in original : typeof original.scopeId !== 'string' || !original.scopeId.length) ||
        typeof action.operation !== 'string' || !action.operation.length ||
        !action.target || typeof action.target !== 'object' || Array.isArray(action.target))
      reject('OWNER_DIGEST_MISMATCH');
    effect = JSON.stringify(action.operation) + '\n' + JSON.stringify(action.target);
    if (rejectOp) effect += '\n驳回原因 ' + JSON.stringify(params.reason);
  } else if (operation === 'privacy.setGrant') {
    if (!world) return reject('INSTANCE_MISMATCH');
    if (Object.keys(params).length !== 1 || !Object.hasOwn(params, 'grant')) reject('INVALID_ARGUMENT');
    const grant = params.grant;
    const allowedGrantKeys = ['scope', 'worldId', 'execution', 'credentialRef', 'granted', 'resourceKind',
      ...(grant?.scope === 'node' ? ['scopeId'] : [])];
    if (!grant || typeof grant !== 'object' || Array.isArray(grant) || grant.businessId !== undefined ||
        (grant.scope !== 'world' && grant.scope !== 'node') ||
        grant.worldId !== worldId ||
        (grant.scope === 'world' ? 'scopeId' in grant : typeof grant.scopeId !== 'string' || !grant.scopeId.length) ||
        !isAddress(grant.execution, false) ||
        typeof grant.credentialRef !== 'string' || !grant.credentialRef.length ||
        typeof grant.granted !== 'boolean' ||
        (grant.resourceKind !== undefined && grant.resourceKind !== 'credential' && grant.resourceKind !== 'browserIdentity') ||
        Object.keys(grant).some(key => !allowedGrantKeys.includes(key)))
      reject('OWNER_DIGEST_MISMATCH');
    const domain = grant.resourceKind === 'browserIdentity' ? 'privacy.browserIdentityGrant' : 'privacy.grant';
    const expectedTargetId = domain + ':' + (grant.resourceKind === 'browserIdentity'
      ? JSON.stringify([grant.scope, grant.worldId, grant.scope === 'node' ? grant.scopeId : null,
          grant.execution.deviceId, grant.execution.instanceId, grant.credentialRef])
      : (grant.scope === 'node'
          ? [grant.scope, grant.worldId, grant.scopeId, grant.execution.deviceId, grant.execution.instanceId, grant.credentialRef]
          : [grant.scope, grant.worldId, grant.execution.deviceId, grant.execution.instanceId, grant.credentialRef]).join(':'));
    if (targetId !== expectedTargetId) reject('OWNER_DIGEST_MISMATCH');
    effect = JSON.stringify(params);
  } else if (operation === 'approvals.setRules') {
    if (!world) return reject('INSTANCE_MISMATCH');
    if (Object.keys(params).length !== 1 || !Array.isArray(params.rules)) reject('INVALID_ARGUMENT');
    const ruleOptional = ['repository', 'targetBranch', 'parameters'];
    for (const rule of params.rules) {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule) ||
          typeof rule.ruleId !== 'string' || !rule.ruleId.length ||
          typeof rule.operation !== 'string' || !rule.operation.length ||
          Object.keys(rule).some(key => key !== 'ruleId' && key !== 'operation' && !ruleOptional.includes(key)) ||
          ('repository' in rule && (typeof rule.repository !== 'string' || !rule.repository.length)) ||
          ('targetBranch' in rule && (typeof rule.targetBranch !== 'string' || !rule.targetBranch.length)) ||
          ('parameters' in rule && (!rule.parameters || typeof rule.parameters !== 'object' || Array.isArray(rule.parameters))))
        reject('INVALID_ARGUMENT');
    }
    if (targetId !== 'approvals.rules:' + worldId) reject('OWNER_DIGEST_MISMATCH');
    effect = JSON.stringify(params);
  } else { return reject('INVALID_ARGUMENT'); }
  if (effect.includes('\0')) reject('INVALID_ARGUMENT');
  return { expiry: challenge.expiresAtMs, prompt: [operation, JSON.stringify(target), '目标 ' + JSON.stringify(targetId),
    '版本 ' + targetVersion, effect].join('\n') };
}

// Legacy v1 digest-only path (without details): allow only current non-credits target formats.
export function reviewShownChallenge(identityJson: string, controlId: string, raw: string, shown: string) {
  const reject = (code: string): never => { throw new Error(code); };
  const { challenge, target, world, worldId, operation, targetId, operationDigest, targetVersion } =
    reviewChallengeEnvelope(identityJson, controlId, raw);
  if (operation === 'devices.pair' || operation === 'devices.unpair') reject('PROTOCOL_UNSUPPORTED');
  if (!world || operation === 'owner.applySettings') reject('INVALID_ARGUMENT');
  if (typeof shown !== 'string' || !/^[0-9a-f]{64}$/.test(shown) || operationDigest !== shown) reject('OWNER_DIGEST_MISMATCH');
  if (operation === 'budget.setLimit') {
    if (targetId.startsWith('budget.limit:accountCredits:')) reject('PROTOCOL_UNSUPPORTED');
    if (targetId.startsWith('budget.limit:world:')) {
      if (targetId !== 'budget.limit:world:' + worldId) reject('OWNER_DIGEST_MISMATCH');
    } else if (targetId.startsWith('budget.limit:node:')) {
      if (targetId.length <= 'budget.limit:node:'.length) reject('INVALID_ARGUMENT');
    } else if (targetId.startsWith('budget.limit:accountMoney:')) {
      if (targetId.length <= 'budget.limit:accountMoney:'.length) reject('INVALID_ARGUMENT');
    } else if (targetId.startsWith('budget.limit:accountWindow:')) {
      const parts = targetId.slice('budget.limit:accountWindow:'.length).split(':');
      if (parts.length !== 2 || !parts[0]?.length || !parts[1]?.length) reject('INVALID_ARGUMENT');
    } else {
      reject('INVALID_ARGUMENT');
    }
  } else if (operation === 'privacy.setGrant') {
    if (targetId.startsWith('privacy.grant:')) {
      const parts = targetId.slice('privacy.grant:'.length).split(':');
      if (parts[0] === 'world' && parts.length >= 5 && parts.slice(0, 5).every(Boolean)) {
        if (parts[1] !== worldId) reject('OWNER_DIGEST_MISMATCH');
      } else if (parts[0] === 'node' && parts.length >= 6 && parts.slice(0, 6).every(Boolean)) {
        if (parts[1] !== worldId) reject('OWNER_DIGEST_MISMATCH');
      } else {
        reject('INVALID_ARGUMENT');
      }
    } else if (targetId.startsWith('privacy.browserIdentityGrant:')) {
      const suffix = targetId.slice('privacy.browserIdentityGrant:'.length);
      let tuple: unknown;
      try { tuple = JSON.parse(suffix); } catch { return reject('INVALID_ARGUMENT'); }
      if (!Array.isArray(tuple) || tuple.length !== 6 || JSON.stringify(tuple) !== suffix ||
          !((tuple[0] === 'world' && tuple[2] === null) ||
            (tuple[0] === 'node' && typeof tuple[2] === 'string' && tuple[2].length > 0)) ||
          typeof tuple[1] !== 'string' || !tuple[1].length ||
          typeof tuple[3] !== 'string' || !tuple[3].length ||
          typeof tuple[4] !== 'string' || !tuple[4].length ||
          typeof tuple[5] !== 'string' || !tuple[5].length)
        return reject('INVALID_ARGUMENT');
      if (tuple[1] !== worldId) reject('OWNER_DIGEST_MISMATCH');
    } else {
      reject('INVALID_ARGUMENT');
    }
  } else if (operation === 'approvals.setRules') {
    if (targetId !== 'approvals.rules:' + worldId) reject('OWNER_DIGEST_MISMATCH');
  } else if (operation !== 'approvals.approve' && operation !== 'approvals.reject') {
    reject('INVALID_ARGUMENT');
  }
  return { expiry: challenge.expiresAtMs,
    prompt: '确认 ' + operation + '，目标 ' + targetId + '，版本 ' + targetVersion + '（实例 ' + target.instanceId + '）' };
}

// Also compiled into the native signer. It runs there with only these strings,
// inside a fresh JS context with no Node bindings or caller-defined functions.
export function reviewOperation(config: string, controlId: string, raw: string, details: string,
  detailsHash: string, binding: string, bindingHash: string) {
  const instance: InstanceConfiguration = JSON.parse(config);
  return reviewChallenge(
    JSON.stringify({ instanceId: instance?.address?.instanceId, deviceId: instance?.address?.deviceId, mode: instance?.mode }),
    controlId, raw, details, detailsHash, binding, bindingHash,
  );
}
