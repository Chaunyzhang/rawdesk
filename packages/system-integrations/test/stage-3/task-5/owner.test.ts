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

const local: InstanceConfiguration = { address: { deviceId: 'second', instanceId: 'test' }, mode: 'world', kind: 'test' };
const world = { ...local.address, worldId: 'studio' };
const peer: TrustSubject = { peer: { address: { deviceId: 'remote', instanceId: 'alpha' }, mode: 'executor',
  fingerprint: '67'.repeat(32), allowedWorlds: [world] }, connectionGeneration: 4 };
const pairingId = 'private-test-pairing-reference';
const change = { method: 'devices.pair', target: world, params: { subject: peer, pairingId }, expectedVersion: 0 } as const;
const details = canonicalJson(change);
const now = () => 100;
const clockExpiry = 160;
const challengeFor = (controlId: string): OwnerChallenge => ({ controlId, world, challengeId: 'original-nonce',
  expiresAtMs: clockExpiry, request: trustChallengeRequest(change) });

const digest = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');

class TestVault implements NativeKeys {
  readonly items = new Map<string, Buffer>();
  readonly prompts: string[] = [];
  locked = false;
  afterPresence = () => {};
  verdict: number | 'authorized' | 'dismissed' | 'unavailable';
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

    // Use the actual world writer's verifier, with just its already-issued row.
    const control = { controlId: record.controlId, address: local.address, publicKey };
    const tx: TransactionReader = { world, commitSequence: 1, findReceipt: () => undefined,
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

it.each(['win32', 'linux'] as const)('%s reports unavailable system authentication through both client interfaces', async platform => {
  const f = fixture(platform);
  try {
    const { client, record } = await f.enroll(local, f.root);
    f.vault.verdict = platform === 'win32' ? 1 : 'unavailable';
    const challenge = challengeFor(record.controlId);
    await expect(client.confirm(challenge, details)).rejects.toThrow('OWNER_AUTH_UNAVAILABLE');
    await expect(client.forOperation(details).confirmAndSign(challenge, challenge.request.operationDigest))
      .rejects.toThrow('OWNER_AUTH_UNAVAILABLE');
  } finally { f.close(); }
});

it('reports expiry when the helper timeout fires one millisecond early', async () => {
  const f = fixture('linux');
  try {
    const { record } = await f.enroll(local, f.root);
    const client = bindOwnerClient(local, f.root, { now: () => f.time.value, invoke: async (_exe, _args, _input, timeout) => {
      if (timeout === undefined) throw new Error('missing timeout');
      f.time.value += timeout - 1;
      throw new Error('OWNER_KEY_UNAVAILABLE');
    } });
    await expect(client.confirm(challengeFor(record.controlId), details)).rejects.toThrow('OWNER_CHALLENGE_EXPIRED');
  } finally { f.close(); }
});

function worldRequest(controlId: string, operation: OwnerChallenge['request']['operation'], targetId: string, params: object) {
  const details = canonicalJson({ method: operation, target: world, expectedVersion: 3, params });
  const challenge: OwnerChallenge = { world, controlId, challengeId: 'world-decision', expiresAtMs: clockExpiry,
    request: { operation, targetId, targetVersion: 3, operationDigest: digest(details) } };
  return { challenge, details };
}

const role = { ...world, roleId: 'editor' };
const round = { role, occupancyGeneration: 2, sessionId: 'session', roundId: 'round', attemptId: 'attempt' };
const baseAction = {
  actionId: 'publish-action', execution: local.address,
  mailbox: { role, conversationId: 'editor-mail', messageId: 'review' },
  originalAction: { round, holder: local.address, sourceId: 'tool', commandId: 'start', causeId: 'job',
    settingsVersion: '1', originalRef: 'archive/tool' },
  operation: 'publish', parameterDigest: 'original-content', request: { kind: 'session', requestId: 'req', connectionId: 'local' },
  target: { kind: 'object', objectId: 'article', version: '2' }, grantVersion: 1, ruleVersion: 2, expiresAtMs: clockExpiry,
};

it.each(['approvals.approve', 'approvals.reject'] as const)('%s signs world and node ownership only for the issuing world', async method => {
  const f = fixture('win32');
  try {
    const { client, record } = await f.enroll(local, f.root);
    function decide(action: object) {
      const binding = canonicalJson(action);
      const { challenge, details } = worldRequest(record.controlId, method, 'card', { actionId: baseAction.actionId,
        approvalId: 'card', bindingDigest: digest(binding), ...(method === 'approvals.reject' && { reason: 'needs revision' }) });
      return client.confirm(challenge, details, binding);
    }
    const worldAction = { ...baseAction, scope: 'world', worldId: world.worldId,
      originalAction: { ...baseAction.originalAction, scope: 'world', worldId: world.worldId } };
    const nodeAction = { ...baseAction, scope: 'node', worldId: world.worldId, scopeId: 'news',
      originalAction: { ...baseAction.originalAction, scope: 'node', worldId: world.worldId, scopeId: 'news' } };
    for (const binding of [worldAction, nodeAction]) {
      expect((await decide(binding)).challenge.request.operation).toBe(method);
      const prompt = f.vault.prompts.at(-1)!;
      for (const shown of [method, 'publish', 'article', ...(method === 'approvals.reject' ? ['needs revision'] : [])])
        expect(prompt).toContain(shown);
    }
    const before = f.vault.prompts.length;
    const foreign = { ...role, worldId: 'another-world' };
    const { scopeId: _drop, ...nodeWithoutId } = nodeAction;
    for (const binding of [
      { ...baseAction, businessId: 'news' },
      { ...worldAction, businessId: 'news' },
      { ...baseAction, scope: 'business', worldId: world.worldId },
      { ...worldAction, scopeId: 'news' },
      { ...worldAction, originalAction: { ...worldAction.originalAction, businessId: 'news' } },
      { ...worldAction, originalAction: { ...worldAction.originalAction, scopeId: 'extra' } },
      nodeWithoutId,
    ]) {
      await expect(decide(binding)).rejects.toThrow('INVALID_ARGUMENT');
    }
    for (const binding of [
      { ...worldAction, mailbox: { ...worldAction.mailbox, role: foreign } },
      { ...worldAction, originalAction: { ...worldAction.originalAction, round: { ...round, role: foreign } } },
      { ...worldAction, originalAction: { ...worldAction.originalAction, worldId: foreign.worldId } },
      { ...worldAction, worldId: foreign.worldId },
    ]) {
      await expect(decide(binding)).rejects.toThrow('OWNER_DIGEST_MISMATCH');
    }
    for (const binding of [
      { ...baseAction, businessId: 'news' },
      { ...worldAction, businessId: 'news' },
      { ...baseAction, scope: 'business', worldId: world.worldId },
      { ...worldAction, scopeId: 'news' },
      nodeWithoutId,
      { ...worldAction, mailbox: { ...worldAction.mailbox, role: foreign } },
      { ...worldAction, originalAction: { ...worldAction.originalAction, round: { ...round, role: foreign } } },
      { ...worldAction, originalAction: { ...worldAction.originalAction, businessId: 'news' } },
      { ...worldAction, originalAction: { ...worldAction.originalAction, worldId: foreign.worldId } },
      { ...worldAction, originalAction: { ...worldAction.originalAction, scopeId: 'extra' } },
      { ...worldAction, worldId: foreign.worldId },
    ]) {
      const encoded = canonicalJson(binding);
      const { challenge, details } = worldRequest(record.controlId, method, 'card', { actionId: baseAction.actionId,
        approvalId: 'card', bindingDigest: digest(encoded), ...(method === 'approvals.reject' && { reason: 'needs revision' }) });
      expect(() => reviewOperation(canonicalJson(local), record.controlId, JSON.stringify(challenge),
        details, digest(details), encoded, digest(encoded))).toThrow('OWNER_DIGEST_MISMATCH');
    }
    expect(f.vault.prompts).toHaveLength(before);
  } finally { f.close(); }
});

const grant = { scope: 'node', worldId: 'studio', scopeId: 'news', execution: local.address, credentialRef: 'editor-ref', granted: true };
const settings = [
  { operation: 'budget.setLimit', target: 'budget.limit:world:studio',
    params: { limit: { scope: { kind: 'world', scopeId: 'studio', currency: 'USD' }, limit: 1250000 } }, shown: ['1.25 USD'] },
  { operation: 'budget.setLimit', target: 'budget.limit:accountWindow:account:weekly',
    params: { limit: { scope: { kind: 'accountWindow', scopeId: 'account', windowId: 'weekly' }, limit: 125 } }, shown: ['1.25%', 'weekly'] },
  { operation: 'budget.setLimit', target: 'budget.limit:accountCredits:account',
    params: { limit: { scope: { kind: 'accountCredits', scopeId: 'account', currency: 'CREDIT' }, limit: 2500000, creditsEnabled: true } },
    shown: ['2.5 CREDIT', '开启'] },
  { operation: 'privacy.setGrant', target: 'privacy.grant:node:studio:news:second:test:editor-ref',
    params: { grant: { ...grant, resourceKind: 'credential' } }, shown: ['credential', '"granted":true', 'editor-ref'] },
  { operation: 'privacy.setGrant', target: 'privacy.browserIdentityGrant:["node","studio","news","second","test","editor-ref"]',
    params: { grant: { ...grant, resourceKind: 'browserIdentity', granted: false } }, shown: ['browserIdentity', '"granted":false', 'editor-ref'] },
  { operation: 'approvals.setRules', target: 'approvals.rules:studio',
    params: { rules: [{ ruleId: 'release', operation: 'publish' }] }, shown: ['release', 'publish'] },
] as const;

it.each(settings)('signs $operation for $target and shows its effect', async ({ operation, target, params, shown }) => {
  const f = fixture('linux');
  try {
    const { client, record } = await f.enroll(local, f.root);
    const request = worldRequest(record.controlId, operation, target, params);
    expect((await client.confirm(request.challenge, request.details)).challenge).toEqual(request.challenge);
    for (const part of [operation === 'budget.setLimit' ? '世界「studio」的预算设置' : operation, ...shown]) expect(f.vault.prompts.at(-1)).toContain(part);
  } finally { f.close(); }
});

it('rejects standalone privacy.setGrant challenges with legacy businessId, bad scope/worldId, or mismatched targetId', async () => {
  const f = fixture('linux');
  try {
    const { client, record } = await f.enroll(local, f.root);
    const before = f.vault.prompts.length;
    const credTarget = 'privacy.grant:node:studio:news:second:test:editor-ref';
    const worldTarget = 'privacy.grant:world:studio:second:test:editor-ref';
    const browserTarget = 'privacy.browserIdentityGrant:["node","studio","news","second","test","editor-ref"]';
    for (const [targetId, badGrant, clientCode] of [
      [credTarget, { ...grant, businessId: 'news' }, 'INVALID_ARGUMENT'],
      [credTarget, { scope: 'node', worldId: 'studio', execution: local.address, credentialRef: 'editor-ref', granted: true }, 'INVALID_ARGUMENT'],
      [worldTarget, { scope: 'world', worldId: 'studio', scopeId: 'extra', execution: local.address, credentialRef: 'editor-ref', granted: true }, 'INVALID_ARGUMENT'],
      [credTarget, { ...grant, worldId: 'another-world' }, 'OWNER_DIGEST_MISMATCH'],
      [browserTarget, { ...grant, resourceKind: 'credential' }, 'OWNER_DIGEST_MISMATCH'],
      [credTarget, { ...grant, resourceKind: 'browserIdentity' }, 'OWNER_DIGEST_MISMATCH'],
      ['privacy.grant:node:studio:other:second:test:editor-ref', grant, 'OWNER_DIGEST_MISMATCH'],
    ] as const) {
      const request = worldRequest(record.controlId, 'privacy.setGrant', targetId, { grant: badGrant });
      expect(() => reviewOperation(canonicalJson(local), record.controlId, JSON.stringify(request.challenge),
        request.details, digest(request.details), '', digest(''))).toThrow('OWNER_DIGEST_MISMATCH');
      await expect(client.confirm(request.challenge, request.details)).rejects.toThrow(clientCode);
    }

    // Pairing requires pairingId on devices.pair and rejects it on devices.unpair; standalone approvals.setRules rejects invalid rules or targetId.
    const pairTarget = 'devices.trust:' + JSON.stringify([peer.peer.address.deviceId, peer.peer.address.instanceId]);
    for (const [op, targetId, params, err] of [
      ['devices.pair', pairTarget, { subject: peer }, 'INVALID_ARGUMENT'],
      ['devices.pair', pairTarget, { subject: peer, pairingId: '' }, 'INVALID_ARGUMENT'],
      ['devices.unpair', pairTarget, { subject: peer, pairingId }, 'INVALID_ARGUMENT'],
      ['approvals.setRules', 'approvals.rules:studio', { businessId: 'news', rules: [{ ruleId: 'r1', operation: 'publish' }] }, 'INVALID_ARGUMENT'],
      ['approvals.setRules', 'approvals.rules:studio', { rules: [{ operation: 'publish' }] }, 'INVALID_ARGUMENT'],
      ['approvals.setRules', 'approvals.rules:other-world', { rules: [{ ruleId: 'r1', operation: 'publish' }] }, 'OWNER_DIGEST_MISMATCH'],
    ] as const) {
      const request = worldRequest(record.controlId, op, targetId, params);
      expect(() => reviewOperation(canonicalJson(local), record.controlId, JSON.stringify(request.challenge),
        request.details, digest(request.details), '', digest(''))).toThrow(err);
      await expect(client.confirm(request.challenge, request.details)).rejects.toThrow(err);
    }
    expect(f.vault.prompts).toHaveLength(before);
  } finally { f.close(); }
});
