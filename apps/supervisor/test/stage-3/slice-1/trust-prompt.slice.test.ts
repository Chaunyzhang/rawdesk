import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { bindOwnerClient } from '@rawdesk/system-integrations/native-owner/service';
import type { DeviceOwnerChallenge, OwnerChallenge } from '@rawdesk/contracts/owner';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalJson, type InstanceAddress } from '@rawdesk/contracts/base';
import { trustChallengeRequest, type TrustSubject } from '@rawdesk/contracts/devices';
import { expect, it } from 'vitest';
import { registerInstanceRoot } from '../../../src/launchd.js';
import { installLocalIdentity } from '../../../src/start.js';

const verifier = fileURLToPath(new URL('../../../../../packages/system-integrations/target/test/task-s1owner/confirmation-proof', import.meta.url));
const address = { deviceId: 'peer-device', instanceId: 'peer-instance' };

function withCustomRoot(run: (instance: InstanceAddress, root: string) => void) {
  const temp = mkdtempSync(join(tmpdir(), 'rd-trust-prompt-'));
  try {
    const chosen = join(temp, 'chosen', 'workspace');
    mkdirSync(chosen, { recursive: true });
    const endpoint = registerInstanceRoot('test', join(temp, 'home'), chosen);
    run(installLocalIdentity(endpoint), realpathSync(chosen));
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function confirm(instanceRoot: string, challenge: object, details?: string) {
  const input = { instanceRoot, challenge: canonicalJson(challenge), ...(details && { packet: { details } }),
    shown: (challenge as { request: { operationDigest: string } }).request.operationDigest };
  return JSON.parse(execFileSync(verifier, [], { input: JSON.stringify(input), encoding: 'utf8' }));
}

it.runIf(process.platform === 'darwin')('shows the signed peer fingerprint, role and worlds before signing the exact world or device bytes', () => withCustomRoot((endpoint, root) => {
  const world = { ...endpoint, worldId: 'world-a' };
  const worldPeer = { address, fingerprint: '1'.repeat(64), mode: 'world', worldId: 'world-b' } as const;
  const executorPeer = { address, fingerprint: '2'.repeat(64), mode: 'executor', allowedWorlds: [world] } as const;
  for (const onWorld of [true, false]) {
    const subject: TrustSubject = { peer: onWorld ? { ...executorPeer, allowedWorlds: [world] } : worldPeer, connectionGeneration: 4 };
    const target = onWorld ? world : endpoint;
    const action = onWorld ? { method: 'devices.pair' as const, params: { subject, pairingId: 'onsite-exchange' } }
      : { method: 'devices.unpair' as const, params: { subject } };
    const operation = { ...action, target, expectedVersion: 1 };
    const details = canonicalJson(operation);
    const request = trustChallengeRequest(operation);
    const challenge = { ...(onWorld ? { world } : { kind: 'device', device: endpoint }),
      controlId: 'owner', challengeId: 'nonce', request, expiresAtMs: Number.MAX_SAFE_INTEGER };
    const result = confirm(root, challenge, details);
    expect(result.bytes).toBe(Buffer.from(canonicalJson(challenge)).toString('base64'));
    for (const text of [action.method, address.deviceId, address.instanceId, subject.peer.fingerprint, subject.peer.mode,
      onWorld ? 'world-a' : 'world-b', '连接代次 4']) expect(result.prompt).toContain(text);
    expect(confirm(root, challenge)).toEqual({ signed: false, error: 'PROTOCOL_UNSUPPORTED' });
    expect(confirm(root, challenge, details.replace(subject.peer.fingerprint, '0'.repeat(64)))).toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
    expect(confirm(root, { ...challenge, request: { ...request, targetId: 'devices.trust:["other","pair"]' } }, details))
      .toEqual({ signed: false, error: 'OWNER_DIGEST_MISMATCH' });
    expect(confirm(root, { ...challenge, world, kind: 'device', device: endpoint }, details)).toEqual({ signed: false, error: 'INSTANCE_MISMATCH' });
  }
}));

it.runIf(process.platform === 'darwin')('refuses missing, damaged, mismatched and out-of-root identities before presence', () => withCustomRoot((endpoint, root) => {
  const subject: TrustSubject = { peer: { address, fingerprint: '1'.repeat(64), mode: 'world', worldId: 'world-b' }, connectionGeneration: 4 };
  const operation = { method: 'devices.unpair' as const, params: { subject }, target: endpoint, expectedVersion: 1 };
  const challenge = { kind: 'device', device: endpoint, controlId: 'owner', challengeId: 'nonce',
    request: trustChallengeRequest(operation), expiresAtMs: Number.MAX_SAFE_INTEGER };
  const file = join(root, 'local-identity.json');
  const rejected = () => expect(confirm(root, challenge, canonicalJson(operation))).toEqual({ signed: false, error: 'INSTANCE_MISMATCH' });
  rmSync(file);
  rejected();
  for (const data of ['{', JSON.stringify({ instance: { ...endpoint, instanceId: 'different' } }),
    JSON.stringify({ instance: { ...endpoint, deviceId: 'different' } }), JSON.stringify({ instance: { ...endpoint, deviceId: '' } })]) {
    writeFileSync(file, data);
    rejected();
  }
  rmSync(file);
  const outside = join(root, '..', 'outside.json');
  writeFileSync(outside, JSON.stringify({ instance: endpoint }));
  symlinkSync(outside, file);
  rejected();
}));

// Windows and Linux use this review path inside the owner helper. The Swift
// executable and its local-identity file checks above are specific to macOS.
it('reviews world and executor pairing bytes before native owner confirmation', async () => {
  const { inspectChallenge } = await import(new URL('../../../../../packages/system-integrations/target/src/native-owner/challenge.js', import.meta.url).href);
  const own = { instanceId: 'local', deviceId: 'host' };
  const world = { ...own, worldId: 'studio' };
  const temp = mkdtempSync(join(tmpdir(), 'rd-native-trust-'));
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.of(4), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
  const controlId = 'control-' + createHash('sha256').update(point).digest('hex');
  try {
    for (const mode of ['world', 'executor'] as const) {
      const config = { address: own, kind: 'test' as const, mode };
      const root = join(temp, mode, own.instanceId);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'owner-control.json'), JSON.stringify({ controlId, publicKey: point.toString('base64') }));
      const peer: TrustSubject['peer'] = mode === 'world'
        ? { address, mode: 'executor', fingerprint: '1'.repeat(64), allowedWorlds: [world] }
        : { address, mode: 'world', fingerprint: '2'.repeat(64), worldId: 'press' };
      const subject = { peer, connectionGeneration: 4 };
      const operation = mode === 'world'
        ? { method: 'devices.pair' as const, target: world, expectedVersion: 1, params: { subject, pairingId: 'exchange' } }
        : { method: 'devices.unpair' as const, target: own, expectedVersion: 1, params: { subject } };
      const common = { controlId, challengeId: 'nonce', expiresAtMs: Number.MAX_SAFE_INTEGER, request: trustChallengeRequest(operation) };
      const challenge: OwnerChallenge | DeviceOwnerChallenge = mode === 'world'
        ? { world, ...common } : { kind: 'device', device: own, ...common };
      const packet = { challenge: canonicalJson(challenge), details: canonicalJson(operation) };
      const { bytes, prompt } = inspectChallenge(config, controlId, packet);
      expect(bytes).toEqual(Buffer.from(packet.challenge));
      const client = bindOwnerClient(config, root, { invoke: async (_file, args, input) => {
        expect(args.slice(1)).toEqual([realpathSync.native(root), canonicalJson(config), 'confirm']);
        expect(JSON.parse(input)).toEqual(packet);
        return { signature: sign('sha256', bytes, privateKey).toString('base64') };
      } });
      const signed = await client.confirm(challenge, packet.details);
      expect(verify('sha256', bytes, publicKey, Buffer.from(signed.signature, 'base64'))).toBe(true);
      for (const field of [operation.method, address.deviceId, address.instanceId, peer.fingerprint, peer.mode,
        mode === 'world' ? 'studio' : 'press', '连接代次 4']) expect(prompt).toContain(field);
      expect(() => inspectChallenge(config, controlId, { ...packet, details: packet.details.replace(peer.fingerprint, '0'.repeat(64)) })).toThrow('OWNER_DIGEST_MISMATCH');
      expect(() => inspectChallenge({ ...config, address }, controlId, packet)).toThrow('INSTANCE_MISMATCH');
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
