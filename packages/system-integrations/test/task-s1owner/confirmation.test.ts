import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
it.runIf(process.platform === 'darwin')('checks both digests and shows only bound details before signing the original challenge', () => {
  // The incremental build prepares the real Swift verifier with simulated presence.
  const bin = fileURLToPath(new URL('../../target/test/task-s1owner/confirmation-proof', import.meta.url));
  const verify = (input: Record<string, unknown>) =>
    JSON.parse(execFileSync(bin, [], { input: JSON.stringify(input), encoding: 'utf8' }));
  const target = { instanceId: 'test', companyId: 'C', deviceId: 'D' };
  const binding = canonicalJson({ actionId: 'action', operation: 'merge', target: {
    pullRequest: { repository: 'org/repo', number: 42 }, targetBranch: 'release', headSha: 'a'.repeat(40) } });
  const change = (method: string, params: Record<string, unknown>, targetId = 'row') => {
    const details = canonicalJson({ target, method, params, expectedVersion: 3 });
    const request = { operation: method, targetId, targetVersion: 3, operationDigest: hash(details) };
    const challenge = canonicalJson({ company: target, controlId: 'owner', challengeId: 'nonce', expiresAtMs: Number.MAX_SAFE_INTEGER, request });
    return { challenge, packet: { details, binding } };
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
  expect(verify(change('budget.setLimit', { limit: { scope: { kind: 'company', scopeId: 'C', currency: 'USD' }, limit: 1250000 } }, 'budget.limit:company:C')).prompt).toContain('1.25 USD');
  expect(verify(change('privacy.setGrant', { grant: { credentialRef: 'sales-key', granted: false } })).prompt).toContain('sales-key');
  expect(verify(change('approvals.setRules', { rules: [{ operation: 'deploy' }] })).prompt).toContain('deploy');
});
