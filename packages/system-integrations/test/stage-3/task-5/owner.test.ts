import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ownerAuthorization } from '@rawdesk/command-runtime/owner-authorize';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { canonicalJson, type InstanceConfiguration } from '@rawdesk/contracts/base';
import { trustChallengeRequest, type TrustSubject } from '@rawdesk/contracts/devices';
import { ownerChallengeBytes, type DeviceOwnerChallenge, type OwnerChallenge } from '@rawdesk/contracts/owner';
import { ownerReply, type OwnerReply } from '../../../src/native-owner/helper.js';
import { createSystemKeys, type NativeKeys } from '../../../src/native-owner/key-agent.js';
import { reviewOperation } from '../../../src/native-owner/review.js';
import { bindDeviceIdentity, bindOwnerClient } from '../../../src/native-owner/service.js';

const local: InstanceConfiguration = { address: { deviceId: 'second', instanceId: 'test' }, mode: 'company', kind: 'test' };
const company = { ...local.address, companyId: 'studio' };
const peer: TrustSubject = { peer: { address: { deviceId: 'remote', instanceId: 'alpha' }, mode: 'executor',
  fingerprint: '67'.repeat(32), allowedCompanies: [company] }, connectionGeneration: 4 };
const pairingId = 'private-test-pairing-reference';
const change = { method: 'devices.pair', target: company, params: { subject: peer, pairingId }, expectedVersion: 0 } as const;
const details = canonicalJson(change);
const now = () => 100;
const clockExpiry = 160;
const challengeFor = (controlId: string): OwnerChallenge => ({ controlId, company, challengeId: 'original-nonce',
  expiresAtMs: clockExpiry, request: trustChallengeRequest(change) });

const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

class TestVault implements NativeKeys {
  readonly items = new Map<string, Buffer>();
  readonly prompts: string[] = [];
  locked = false;
  afterPresence = () => {};
  verdict: number | 'authorized' | 'dismissed';
  constructor(readonly platform: 'win32' | 'linux', readonly time: () => number) {
    this.verdict = platform === 'win32' ? 0 : 'authorized';
  }
  private presence(text: string) {
    this.prompts.push(text);
    this.afterPresence();
    const accepted = this.platform === 'win32' ? 0 : 'authorized';
    const cancelled = this.platform === 'win32' ? 6 : 'dismissed';
    if (this.verdict !== accepted) throw new Error(this.verdict === cancelled ? 'OWNER_CANCELLED' : 'OWNER_AUTH_UNAVAILABLE');
  }
  private key(root: string, config: string, purpose: string, provision: boolean) {
    if (this.locked) throw new Error('OWNER_KEY_LOCKED');
    const slot = JSON.stringify([root, config, purpose]);
    if (!this.items.has(slot) && provision) this.items.set(slot,
      generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'der' }));
    const bytes = this.items.get(slot);
    if (!bytes) throw new Error('OWNER_KEY_UNAVAILABLE');
    return Buffer.from(bytes);
  }
  device(root: string, config: string, provision: boolean) { return this.key(root, config, 'device', provision); }
  ownerKey(root: string, config: string, provision = false) {
    return createPrivateKey({ key: this.key(root, config, 'owner', provision), type: 'pkcs8', format: 'der' });
  }
  private point(key: ReturnType<typeof createPrivateKey>) {
    const jwk = createPublicKey(key).export({ format: 'jwk' });
    return Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  }
  enroll(root: string, config: string, provision: boolean) {
    this.presence(config);
    return this.point(this.ownerKey(root, config, provision));
  }
  confirm(root: string, config: string, control: string, bytes: string, details: string, binding: string) {
    const { prompt, expiry } = reviewOperation(config, control, bytes, details, digest(details), binding, digest(binding));
    if (this.time() >= expiry) throw new Error('OWNER_CHALLENGE_EXPIRED');
    this.presence(prompt);
    if (this.time() >= expiry) throw new Error('OWNER_CHALLENGE_EXPIRED');
    const key = this.ownerKey(root, config);
    if ('control-' + digest(this.point(key)) !== control) throw new Error('OWNER_KEY_UNAVAILABLE');
    return sign('sha256', Buffer.from(bytes), key);
  }
}

function fixture(platform: 'win32' | 'linux') {
  const dir = mkdtempSync(join(tmpdir(), 'rd-s3-owner-'));
  const root = join(dir, 'a', 'test'), other = join(dir, 'b', 'test');
  mkdirSync(root, { recursive: true });
  mkdirSync(other, { recursive: true });
  const time = { value: now() };
  const vault = new TestVault(platform, () => time.value);
  const os = createSystemKeys(vault);
  const commands: string[] = [], outputs: string[] = [];
  const invoke = async (executable: string, args: string[], input: string) => {
    commands.push(JSON.stringify([executable, ...args]));
    const reply = ownerReply(args.slice(1), input, () => os);
    outputs.push(JSON.stringify(reply));
    return reply;
  };
  async function enroll(instance: InstanceConfiguration, root: string) {
    const client = bindOwnerClient(instance, root, { invoke, now: () => time.value });
    const record = await client.enroll();
    writeFileSync(join(root, 'owner-control.json'), JSON.stringify(record));
    return { client, record };
  }
  return { root, other, vault, os, time, commands, outputs, invoke, enroll, close: () => rmSync(dir, { recursive: true, force: true }) };
}

it.each(['win32', 'linux'] as const)('%s signs only the confirmed original bytes for the registered instance', async platform => {
  const f = fixture(platform);
  try {
    const { client, record } = await f.enroll(local, f.root);
    // Identical logical address in a distinct physical root still has a different key.
    const other = await f.enroll(local, f.other);
    expect(other.record.controlId).not.toBe(record.controlId);
    const challenge = challengeFor(record.controlId);
    const original = ownerChallengeBytes(challenge);
    f.vault.locked = true;
    await expect(client.confirm(challenge, details)).rejects.toThrow('OWNER_KEY_LOCKED');
    f.vault.locked = false;
    f.vault.verdict = platform === 'win32' ? 6 : 'dismissed';
    await expect(client.forOperation(details).confirmAndSign(challenge, challenge.request.operationDigest)).resolves.toBe('cancelled');

    f.vault.verdict = platform === 'win32' ? 0 : 'authorized';
    await expect(other.client.confirm(challenge, details)).rejects.toThrow('INSTANCE_MISMATCH');
    const wrongKey = f.vault.ownerKey(realpathSync.native(f.other), canonicalJson(local));
    const wrongSignature = sign('sha256', original, wrongKey).toString('base64');
    const wrongService = bindOwnerClient(local, f.root, { invoke: async () => ({ signature: wrongSignature }), now });
    await expect(wrongService.confirm(challenge, details)).rejects.toThrow('OWNER_KEY_UNAVAILABLE');

    const proof = await client.confirm(challenge, details);
    const prompt = f.vault.prompts.at(-1)!;
    for (const field of ['devices.pair', '允许配对', peer.peer.fingerprint, 'executor', 'remote', 'alpha', 'studio'])
      expect(prompt).toContain(field);
    expect(prompt).not.toContain(pairingId);
    const point = Buffer.from(record.publicKey, 'base64');
    const publicKey = createPublicKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256',
      x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') } });
    const signature = Buffer.from(proof.signature, 'base64');
    expect(verify('sha256', original, publicKey, signature)).toBe(true);
    expect(verify('sha256', ownerChallengeBytes({ ...challenge, challengeId: 'another' }), publicKey, signature)).toBe(false);

    // Use the actual company writer's verifier, with just its already-issued row.
    const control = { controlId: record.controlId, address: local.address, publicKey };
    const tx: TransactionReader = { company, commitSequence: 1, findReceipt: () => undefined,
      readRow: ref => ref.domain === 'owner.challenge' && ref.id === challenge.challengeId ? { version: 1, value: challenge } : undefined };
    const auth = ownerAuthorization({ ...change, protocolMajor: 1, commandId: 'pair' },
      { source: local.address, sourceGeneration: 1, subjectId: 'owner', principal: 'owner' },
      control, { targetId: challenge.request.targetId, row: { domain: 'devices.trust', id: 'remote' } }, now);
    expect(() => auth.consume(tx, control, challenge.request, { challenge, signature: wrongSignature })).toThrow('owner.proof.signature');
    expect(auth.consume(tx, control, challenge.request, proof).decision.challengeId).toBe(challenge.challengeId);

    const capture = [...f.commands, ...f.outputs].join('\n');
    expect(capture).toContain('OWNER_KEY_LOCKED');
    expect(capture).toContain('OWNER_CANCELLED');
    expect(capture).toContain(proof.signature);
    expect(capture).not.toContain(pairingId);
    for (const der of f.vault.items.values()) {
      expect(capture).not.toContain(der.toString('base64'));
      expect(capture).not.toContain(der.toString('hex'));
    }
  } finally { f.close(); }
});

it.each(['win32', 'linux'] as const)('%s keeps executor transport keys separate from local pair/unpair confirmation', async platform => {
  const f = fixture(platform);
  try {
    const executor: InstanceConfiguration = { ...local, mode: 'executor' };
    const device = bindDeviceIdentity(executor, f.root, f.os);
    expect(Object.keys(device)).toEqual(['open']);
    expect(() => device.open()).toThrow('OWNER_KEY_UNAVAILABLE');
    const tls = device.open(true);
    expect(device.open().fingerprint).toBe(tls.fingerprint);
    expect(f.vault.prompts).toHaveLength(0);
    const { client, record } = await f.enroll(executor, f.root);
    expect((await client.enroll()).publicKey).toBe(record.publicKey);
    const change = { method: 'devices.unpair', target: local.address, expectedVersion: 1, params: { subject: peer } } as const;
    const challenge: DeviceOwnerChallenge = { kind: 'device', device: local.address, controlId: record.controlId,
      request: trustChallengeRequest(change), challengeId: 'offline-revoke', expiresAtMs: clockExpiry };
    await expect(client.confirm(challengeFor(record.controlId), details)).rejects.toThrow('INVALID_ARGUMENT');
    const shown = canonicalJson(change);
    await expect(client.confirm(challenge, shown.replace(peer.peer.fingerprint, '00'.repeat(32)))).rejects.toThrow('OWNER_DIGEST_MISMATCH');
    expect(f.vault.prompts).toHaveLength(2);

    const proof = await client.confirm(challenge, shown);
    expect(f.vault.prompts.at(-1)).toContain('撤销配对');
    expect(verify('sha256', ownerChallengeBytes(proof.challenge), createPublicKey(tls.key), Buffer.from(proof.signature, 'base64'))).toBe(false);
    f.vault.afterPresence = () => { f.time.value = clockExpiry; };
    await expect(client.confirm(challenge, shown)).rejects.toThrow('OWNER_CHALLENGE_EXPIRED');
    expect(f.vault.prompts).toHaveLength(4);
    await expect(client.confirm(challenge, shown)).rejects.toThrow('OWNER_CHALLENGE_EXPIRED');
    expect(f.vault.prompts).toHaveLength(4);
    const bad = ownerReply([f.root, canonicalJson(executor), 'confirm'], JSON.stringify({
      challenge: canonicalJson(challenge), details: shown,
    }), () => { throw new Error(pairingId); });
    expect(bad).toEqual({ error: 'OWNER_KEY_UNAVAILABLE' } satisfies OwnerReply);
  } finally { f.close(); }
});
