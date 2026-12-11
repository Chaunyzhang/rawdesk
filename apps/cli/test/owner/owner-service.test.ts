import { createHash, generateKeyPairSync, sign, verify } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { canonicalJson, type InstanceConfiguration } from '@rawdesk/contracts/base';
import { trustChallengeRequest } from '@rawdesk/contracts/devices';
import { ownerChallengeBytes, type OwnerChallenge, type DeviceOwnerChallenge } from '@rawdesk/contracts/owner';
import * as nativeOwnerService from '@rawdesk/system-integrations/native-owner/service';
import { ensureOwnerRegistration, runWithTestOwnerEnv, signOwnerChallenge } from '../../src/owner-service.js';

const realBindOwnerClient = nativeOwnerService.bindOwnerClient;
const invoke = vi.fn();

beforeEach(() => {
  invoke.mockReset();
  vi.spyOn(nativeOwnerService, 'bindOwnerClient').mockImplementation((instance: InstanceConfiguration, root: string) =>
    realBindOwnerClient(instance, root, { invoke }));
});

afterEach(() => { vi.restoreAllMocks(); });

const platforms = process.platform === 'win32' ? ['win32'] as const : ['win32', 'linux'] as const;
it.each(platforms)('%s CLI enrolls and verifies the native signature for its local instance', async platform => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'fxb-cli-')));
  const root = join(dir, 'prod'), endpoint = { instanceRoot: root, instanceId: 'prod' };
  const address = { instanceId: 'prod', deviceId: 'local' }, world = { ...address, worldId: 'studio' };
  const executor = platform === 'win32';
  const config = { address, kind: 'production', mode: executor ? 'executor' : 'world' };
  const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.of(4), Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')]);
  const controlId = 'control-' + createHash('sha256').update(point).digest('hex');
  const registration = { controlId, publicKey: point.toString('base64') };
  const previous = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const subject = { connectionGeneration: 1, peer: { address: { deviceId: 'peer', instanceId: 'test' },
    mode: 'executor' as const, fingerprint: 'ab'.repeat(32), allowedWorlds: [world] } };
  const change = executor ? { method: 'devices.unpair' as const, target: address, expectedVersion: 1, params: { subject } }
    : { method: 'devices.pair' as const, target: world, expectedVersion: 0, params: { subject, pairingId: 'pair-id' } };
  const request = trustChallengeRequest(change);
  const fields = { controlId, challengeId: 'one', expiresAtMs: Date.now() + 60_000, request };
  const challenge: OwnerChallenge | DeviceOwnerChallenge = executor ? { ...fields, kind: 'device', device: address } : { ...fields, world };
  const details = canonicalJson(change);
  try {
    Object.defineProperty(process, 'platform', { value: platform });
    await runWithTestOwnerEnv({ RAWDESK_INSTANCE_MODE: undefined }, async () => {
      await mkdir(root);
      await writeFile(join(root, 'local-identity.json'), JSON.stringify({ instance: address, key: 'test' }));
      if (executor) await writeFile(join(root, 'instance-config.json'), JSON.stringify(config));
      invoke.mockReset().mockImplementation(async (node: string, args: string[], packet: string) => {
        expect(node).toBe(process.execPath);
        expect(args.slice(1, 3)).toEqual([root, canonicalJson(config)]);
        if (args[3] === 'enroll') return { registration };
        expect(args[3]).toBe('confirm');
        expect(JSON.parse(packet)).toEqual({ challenge: canonicalJson(challenge), details });
        return { signature: sign('sha256', ownerChallengeBytes(challenge), pair.privateKey).toString('base64') };
      });
      invoke.mockResolvedValueOnce({ error: 'OWNER_KEY_LOCKED' });
      await expect(ensureOwnerRegistration(endpoint)).rejects.toThrow('OWNER_KEY_LOCKED');
      await ensureOwnerRegistration(endpoint);
      expect(JSON.parse(await readFile(join(root, 'owner-control.json'), 'utf8'))).toEqual(registration);
      await ensureOwnerRegistration(endpoint);
      expect(invoke).toHaveBeenCalledTimes(2);
      const proof = await signOwnerChallenge(endpoint, challenge, details);
      expect(verify('sha256', ownerChallengeBytes(proof.challenge), pair.publicKey, Buffer.from(proof.signature, 'base64'))).toBe(true);
      invoke.mockResolvedValueOnce({ error: 'OWNER_CANCELLED' });
      await expect(signOwnerChallenge(endpoint, challenge, details)).rejects.toThrow('OWNER_CANCELLED');
      await writeFile(join(root, 'instance-config.json'), JSON.stringify({ ...config, address: world }));
      await expect(ensureOwnerRegistration(endpoint)).rejects.toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
      expect(invoke).toHaveBeenCalledTimes(4);
    });
  } finally {
    Object.defineProperty(process, 'platform', previous);
    await rm(dir, { recursive: true, force: true });
  }
});
