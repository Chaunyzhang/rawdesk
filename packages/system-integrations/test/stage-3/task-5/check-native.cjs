// Load the compiled production signer with os-double.cc linked in place of the
// system vault and prompt. This proof needs no login, display or native OS key.
const assert = require('node:assert/strict');
const { createHash, createPublicKey, verify } = require('node:crypto');
const { mkdtempSync, mkdirSync, rmSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { canonicalJson } = require('@rawdesk/contracts/base');
const { trustChallengeRequest } = require('@rawdesk/contracts/devices');

const binary = resolve(process.argv[2]);
const os = require(binary);
const root = mkdtempSync(join(dirname(binary), 'instances-'));
const publicKey = point => createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
  x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
try {
  const a = join(root, 'a', 'test'), b = join(root, 'b', 'test');
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  const device = { deviceId: 'A', instanceId: 'test' };
  const config = canonicalJson({ address: device, mode: 'executor', kind: 'test' });
  const point = os.enroll(a, config, true);
  const controlId = 'control-' + createHash('sha256').update(point).digest('hex');
  const other = os.enroll(b, config, true);
  const subject = { peer: { address: { deviceId: 'B', instanceId: 'peer' }, mode: 'company', companyId: 'studio',
    fingerprint: 'ab'.repeat(32) }, connectionGeneration: 2 };
  const change = { method: 'devices.unpair', target: device, expectedVersion: 1, params: { subject } };
  const challenge = { kind: 'device', device, controlId, challengeId: 'original', expiresAtMs: Number.MAX_SAFE_INTEGER,
    request: trustChallengeRequest(change) };
  const original = canonicalJson(challenge), details = canonicalJson(change);
  const confirm = (root, op = details, bytes = original) => os.confirm(root, config, controlId, bytes, op, '');
  process.env.RAWDESK_TEST_LOCKED = '1';
  assert.throws(() => confirm(a), /OWNER_KEY_LOCKED/);
  delete process.env.RAWDESK_TEST_LOCKED;
  process.env.RAWDESK_TEST_CANCEL = '1';
  assert.throws(() => confirm(a), /OWNER_CANCELLED/);
  delete process.env.RAWDESK_TEST_CANCEL;
  assert.throws(() => confirm(b), /OWNER_KEY_UNAVAILABLE/);
  assert.throws(() => confirm(a, details.replace('studio', 'wrong')), /OWNER_DIGEST_MISMATCH/);
  assert.throws(() => confirm(a, details, canonicalJson({ ...challenge, expiresAtMs: 0 })), /OWNER_CHALLENGE_EXPIRED/);
  const signature = confirm(a);
  assert(verify('sha256', Buffer.from(original), publicKey(point), signature));
  // Direct native callers may serialize the same address fields in a different order.
  const reordered = JSON.stringify({ ...challenge, device: { instanceId: device.instanceId, deviceId: device.deviceId } });
  assert(verify('sha256', Buffer.from(reordered), publicKey(point), confirm(a, details, reordered)));
  const extra = { ...change, target: { ...device, companyId: 'unexpected' } };
  assert.throws(() => confirm(a, canonicalJson(extra), canonicalJson({ ...challenge, request: trustChallengeRequest(extra) })),
    /OWNER_DIGEST_MISMATCH/);
  const { companyId, ...peer } = subject.peer;
  const allowedCompanies = [{ ...device, companyId }];
  for (const invalidPeer of [{ ...peer }, { ...subject.peer, allowedCompanies }, { ...peer, mode: 'executor' },
    { ...subject.peer, mode: 'executor', allowedCompanies }]) {
    const bad = { ...change, params: { subject: { ...subject, peer: invalidPeer } } };
    assert.throws(() => confirm(a, canonicalJson(bad), canonicalJson({ ...challenge, request: trustChallengeRequest(bad) })),
      /OWNER_DIGEST_MISMATCH/);
  }
  assert(!verify('sha256', Buffer.from(original), publicKey(other), signature));
  assert(!verify('sha256', Buffer.from(original.replace('original', 'changed')), publicKey(point), signature));
  const tls = createPublicKey({ key: os.device(a, config, true), format: 'der', type: 'pkcs8' });
  assert(!verify('sha256', Buffer.from(original), tls, signature));
  assert.deepEqual(Object.getOwnPropertyNames(os).sort(), ['confirm', 'device', 'enroll']);
  console.log('PASS native signer: exact bytes, locked/cancelled, instance/digest, expiry, key purposes, address order and peer scope');
} finally {
  delete process.env.RAWDESK_TEST_LOCKED;
  delete process.env.RAWDESK_TEST_CANCEL;
  rmSync(root, { force: true, recursive: true });
}
