import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { expect, it } from 'vitest';
import { canonicalJson } from '@rawdesk/contracts/base';
import { getValidator as baseValidator } from '@rawdesk/contracts/base/validate';
import { checkPeerIdentity, type PeerIdentity } from '@rawdesk/contracts/devices';
import { ownerChallengeBytes, type DeviceOwnerChallenge } from '@rawdesk/contracts/owner';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { localFailure } from '@rawdesk/device-transport/local';
import { spkiFingerprint } from '@rawdesk/device-transport/pair-channel';
import { openDeviceTrust } from '../../../src/device-trust.js';

const validError = baseValidator('#/definitions/CommandError');

function peerWithKey(deviceId: string, instanceId: string, worldId: string) {
  const { privateKey: key, publicKey: pub } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKey = pub.export({ type: 'spki', format: 'der' });
  const fingerprint = spkiFingerprint(publicKey);
  const peer: PeerIdentity = { address: { deviceId, instanceId }, worldId, mode: 'world', fingerprint };
  return { identity: { key, publicKey, fingerprint }, peer };
}

function emptyPorts(peer: PeerIdentity): LanPorts {
  return {
    read: () => ({ peer, paired: true, version: 1, connectionGeneration: 1 }),
    reconnect: () => ({ connectionGeneration: 1, trustVersion: 1 }),
    require() {},
    exchange() { throw Error('unexpected'); },
    observe() { throw Error('unexpected'); },
    disconnect() {},
    changed() {},
    operations: {},
    async *deliver() {},
  };
}

it('U07f returns stable PEER_IDENTITY_MISMATCH error code and location fields across LAN and trust boundaries', async () => {
  // 1. Public transport handshake when remote peer presents a mismatched fingerprint
  const a = peerWithKey('dev-a', 'inst-a', 'world-a');
  const bExpected = peerWithKey('dev-b', 'inst-b', 'world-b');
  const bReplacement = peerWithKey('dev-b', 'inst-b', 'world-b');
  const server = createLanNode(bReplacement.peer, bReplacement.identity, emptyPorts(a.peer));
  const client = createLanNode(a.peer, a.identity, emptyPorts(bExpected.peer), () => {
    const [left, right] = duplexPair();
    right.once('close', () => left.destroy());
    left.once('close', () => right.destroy());
    server.acceptStream(right);
    return left;
  });
  let lanFailure: { error?: Record<string, unknown> } | undefined;
  try {
    await client.connect('wss://mismatched.invalid', bExpected.peer, 2);
  } catch (err) {
    lanFailure = err as { error?: Record<string, unknown> };
  } finally {
    await client.close();
    await server.close();
  }
  expect(lanFailure?.error).toMatchObject({
    code: 'PEER_IDENTITY_MISMATCH', location: expect.any(String), retry: 'none', correlationId: expect.any(String),
  });
  expect(String(lanFailure?.error?.location).length).toBeGreaterThan(0);
  expect(validError(lanFailure?.error)).toBe(true);

  // 2. Contract check across mismatched mode, worldId, fingerprint and executor allowedWorlds
  const worldScope = { ...a.peer.address, worldId: 'world-a' };
  expect(checkPeerIdentity(bExpected.peer, bReplacement.peer, worldScope)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkPeerIdentity(bExpected.peer, { ...bExpected.peer, worldId: 'other-world' }, worldScope)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkPeerIdentity({ address: bExpected.peer.address, mode: 'executor', allowedWorlds: [worldScope], fingerprint: bExpected.peer.fingerprint },
    { address: bExpected.peer.address, mode: 'executor', allowedWorlds: [], fingerprint: bExpected.peer.fingerprint }, worldScope)).toBe('PEER_IDENTITY_MISMATCH');

  // 3. Supervisor device-trust boundary reports PEER_IDENTITY_MISMATCH with exact location field
  const root = mkdtempSync(join(tmpdir(), 'rd-u07f-'));
  const instanceRoot = join(root, a.peer.address.instanceId);
  const { mkdirSync } = await import('node:fs');
  mkdirSync(instanceRoot, { recursive: true });
  try {
    const ownerKeys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const { x, y } = ownerKeys.publicKey.export({ format: 'jwk' });
    const localAddr = a.peer.address;
    writeFileSync(join(instanceRoot, 'local-identity.json'), JSON.stringify({ instance: localAddr, key: 'k' }));
    writeFileSync(join(instanceRoot, 'owner-control.json'), JSON.stringify({
      controlId: 'owner-1',
      publicKey: Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]).toString('base64'),
    }));
    const trust = openDeviceTrust({ instanceId: localAddr.instanceId, instanceRoot });
    try {
      const code = trust.issueCode();
      const exchange = trust.exchange(code, { peer: bExpected.peer, connectionGeneration: 1 });
      // Pair with mismatched peer identity fails on devices.pairing.subject
      expect(() => trust.observe({ pairingId: exchange.pairingId, subject: { peer: bReplacement.peer, connectionGeneration: 1 } }))
        .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'PEER_IDENTITY_MISMATCH', location: 'devices.pairing.subject', retry: 'none' }) }));

      const { createHash } = await import('node:crypto');
      const pairCmd = {
        method: 'devices.pair' as const, target: localAddr, expectedVersion: 0, protocolMajor: 1 as const, commandId: randomUUID(),
        params: { ...exchange, proof: undefined as unknown as never },
      };
      const unsignedDigest = createHash('sha256').update(canonicalJson({
        expectedVersion: 0, method: 'devices.pair', params: { pairingId: exchange.pairingId, subject: exchange.subject }, target: localAddr,
      })).digest('hex');
      const realChallenge = trust.command({ principal: 'owner', source: localAddr, subjectId: 'owner' }, {
        method: 'owner.challenge', target: localAddr, commandId: randomUUID(), protocolMajor: 1,
        params: { operation: 'devices.pair', targetId: 'devices.trust:' + JSON.stringify([bExpected.peer.address.deviceId, bExpected.peer.address.instanceId]), targetVersion: 0, operationDigest: unsignedDigest },
      }).result as DeviceOwnerChallenge;
      const signature = sign('sha256', ownerChallengeBytes(realChallenge), ownerKeys.privateKey).toString('base64');
      trust.command({ principal: 'owner', source: localAddr, subjectId: 'owner' }, {
        ...pairCmd, params: { ...exchange, proof: { challenge: realChallenge, signature } },
      });
      expect(() => trust.requirePeer({ peer: bReplacement.peer, connectionGeneration: 1 }, worldScope, { connectionGeneration: 1, trustVersion: 1 }))
        .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'PEER_IDENTITY_MISMATCH', location: 'devices.trust.peer', retry: 'none' }) }));
      const checkLocal = localFailure('PEER_IDENTITY_MISMATCH', 'cmd-u07f');
      expect(validError(checkLocal.error)).toBe(true);
    } finally {
      trust.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
