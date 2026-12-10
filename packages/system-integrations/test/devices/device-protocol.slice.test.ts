import { execFileSync } from 'node:child_process';
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { expect, it } from 'vitest';
// @ts-expect-error The build script is plain ESM.
import { testFixture } from '../../../../scripts/build.mjs';

it.runIf(process.platform === 'darwin')('executes the fixed-agent device protocol with an isolated in-memory vault', () => {
  const binary = testFixture('device-protocol-proof');
  const der = Buffer.from(execFileSync(binary, [], { encoding: 'utf8' }).trim(), 'base64');
  const key = createPrivateKey({ key: der, type: 'pkcs8', format: 'der' });
  expect(key.asymmetricKeyDetails?.namedCurve).toBe('prime256v1');
  const nonce = Buffer.from('fixture TLS proof');
  expect(verify('sha256', nonce, createPublicKey(key), sign('sha256', nonce, key))).toBe(true);
  der.fill(0);
});
