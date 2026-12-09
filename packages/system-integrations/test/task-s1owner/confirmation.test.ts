import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
it.runIf(process.platform === 'darwin')('checks both digests and shows only bound details before signing the original challenge', () => {
  // pnpm test (or pnpm build:test-fixtures) prepares the real Swift verifier with simulated presence.
  const bin = testFixture('confirmation-proof');
  const verify = (input: Record<string, unknown>) =>
    JSON.parse(execFileSync(bin, [], { input: JSON.stringify(input), encoding: 'utf8' }));
  const target = { instanceId: 'test', worldId: 'C', deviceId: 'D' };
  const role = { ...target, roleId: 'editor' };
  const address = { instanceId: target.instanceId, deviceId: target.deviceId };
  const rawAction = {
    actionId: 'action', execution: address,
    mailbox: { role, conversationId: 'conv', messageId: 'msg' },
    originalAction: { round: { role, occupancyGeneration: 1, sessionId: 'sess', roundId: 'round', attemptId: 'att' },
      holder: address, sourceId: 'tool', commandId: 'cmd', causeId: 'cause', settingsVersion: '1', originalRef: 'orig',
      scope: 'world', worldId: 'C' },
    scope: 'world', worldId: 'C', operation: 'merge',
    target: { pullRequest: { repository: 'org/repo', number: 42 }, targetBranch: 'release', headSha: 'a'.repeat(40) },
  };
  const binding = canonicalJson(rawAction);
  const change = (method: string, params: Record<string, unknown>, targetId = 'row', customBinding = binding) => {
    const details = canonicalJson({ target, method, params, expectedVersion: 3 });
    const request = { operation: method, targetId, targetVersion: 3, operationDigest: hash(details) };
    const challenge = canonicalJson({ world: target, controlId: 'owner', challengeId: 'nonce', expiresAtMs: Number.MAX_SAFE_INTEGER, request });
    return { challenge, packet: { details, binding: customBinding } };
  };
  const approval = change('approvals.reject', { actionId: 'action', approvalId: 'row', bindingDigest: hash(binding), reason: 'wrong branch' });
  const result = verify(approval);
  expect(result.bytes).toBe(Buffer.from(approval.challenge).toString('base64'));
  for (const text of ['org/repo', '42', 'release', 'a'.repeat(40), 'wrong branch']) expect(result.prompt).toContain(text);
  for (const field of ['details', 'binding'] as const) {
    expect(verify({ ...approval, packet: { ...approval.packet, [field]: approval.packet[field] + ' ' } }))
      .toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  }
  for (const presenceError of ['OWNER_CANCELLED', 'OWNER_AUTH_UNAVAILABLE']) {
    expect(verify({ ...approval, presenceError })).toMatchObject({ signed: false, error: presenceError });
  }
  const expired = { ...JSON.parse(approval.challenge), expiresAtMs: 1 };
  expect(verify({ ...approval, challenge: canonicalJson(expired) })).toEqual({ signed: false, error: 'OWNER_CHALLENGE_EXPIRED' });
  const v1 = verify({ challenge: approval.challenge, shown: hash(approval.packet.details) });
  expect(v1.bytes).toBe(result.bytes);
  expect(v1.prompt).toBe('确认 approvals.reject，目标 row，版本 3（实例 test）');
  expect(verify(change('budget.setLimit', { limit: { scope: { kind: 'world', scopeId: 'C', currency: 'USD' }, limit: 1250000 } }, 'budget.limit:world:C')).prompt).toContain('1.25 USD');
  const grant = { scope: 'node', worldId: 'C', scopeId: 'sales', execution: address, credentialRef: 'sales-key', granted: false };
  expect(verify(change('privacy.setGrant', { grant }, 'privacy.grant:node:C:sales:D:test:sales-key')).prompt).toContain('sales-key');
  expect(verify(change('approvals.setRules', { rules: [{ ruleId: 'deploy-rule', operation: 'deploy' }] }, 'approvals.rules:C')).prompt).toContain('deploy');

  // Legacy shapes and mismatched targets are rejected without signing.
  const legacyBinding = canonicalJson({ actionId: 'action', operation: 'merge', target: rawAction.target });
  expect(verify(change('approvals.reject', { actionId: 'action', approvalId: 'row', bindingDigest: hash(legacyBinding), reason: 'wrong branch' }, 'row', legacyBinding)))
    .toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  const bizBinding = canonicalJson({ ...rawAction, businessId: 'sales' });
  expect(verify(change('approvals.reject', { actionId: 'action', approvalId: 'row', bindingDigest: hash(bizBinding), reason: 'wrong branch' }, 'row', bizBinding)))
    .toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  expect(verify(change('privacy.setGrant', { grant: { credentialRef: 'sales-key', granted: false } })).signed).toBe(false);
  expect(verify(change('privacy.setGrant', { grant: { ...grant, businessId: 'sales' } }, 'privacy.grant:node:C:sales:D:test:sales-key')))
    .toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  expect(verify(change('approvals.setRules', { rules: [{ operation: 'deploy' }] }, 'approvals.rules:C')))
    .toEqual({ signed: false, error: 'INVALID_ARGUMENT' });
  expect(verify(change('approvals.setRules', { rules: [{ ruleId: 'deploy-rule', operation: 'deploy' }] }, 'row')))
    .toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
  for (const [method, targetId] of [
    ['budget.setLimit', 'budget.limit:business:sales'],
    ['privacy.setGrant', 'privacy.grant:business:sales:D:test:sales-key'],
    ['privacy.setGrant', 'privacy.browserIdentityGrant:["business","C","sales","D","test","sales-key"]'],
  ] as const) {
    const legacyV1 = change(method, {}, targetId);
    expect(verify({ challenge: legacyV1.challenge, shown: hash(legacyV1.packet.details) }).signed).toBe(false);
  }
});
