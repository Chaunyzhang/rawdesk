import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { canonicalJson } from '@rawdesk/contracts/base';
import { expect, it } from 'vitest';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../../scripts/build.mjs';

it.runIf(process.platform === 'darwin')('displays the signed credits switch, account and amount before invoking presence', () => {
  // pnpm test (or pnpm build:test-fixtures) builds confirmation-proof once into target/test/.
  const product = testFixture('confirmation-proof');
  const confirm = (payload: object) => JSON.parse(execFileSync(product, [], { input: JSON.stringify(payload), encoding: 'utf8' }));
  const world = { instanceId: 'test', worldId: 'C', deviceId: 'D' };
  for (const enabled of [true, false, undefined]) {
    const scope = { kind: 'accountCredits', scopeId: 'bound-account', currency: 'CREDIT' };
    const limit = { scope, limit: 1_250_000, ...(enabled !== undefined && { creditsEnabled: enabled }) };
    const details = canonicalJson({ method: 'budget.setLimit', target: world, params: { limit }, expectedVersion: 2 });
    const operationDigest = createHash('sha256').update(details).digest('hex');
    const request = { operation: 'budget.setLimit', targetId: 'budget.limit:accountCredits:bound-account', targetVersion: 2, operationDigest };
    const challenge = canonicalJson({ world, controlId: 'owner', challengeId: 'nonce', expiresAtMs: Date.now() + 60_000, request });
    const result = confirm({ challenge, packet: { details } });
    expect(result.signed).toBe(true);
    for (const text of [enabled ? 'credits：开启' : 'credits：关闭', 'bound-account', '1.25 CREDIT']) expect(result.prompt).toContain(text);
    expect(confirm({ challenge, shown: operationDigest })).toEqual({ signed: false, error: 'PROTOCOL_UNSUPPORTED' });
  }
});
