import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';
import { credentialKey, ownerOperationBytes, settingsChallengeRequest, type OwnerChallenge } from '@rawdesk/contracts/owner';
import type { CredentialVault } from '@rawdesk/system-integrations/credentials/keychain';
import { createOwnerControl, ownerOperationsBuiltIn, type OwnerClient } from '../../src/main/owner-control.js';

const world: WorldAddress = { worldId: 'w1', deviceId: 'mac-1', instanceId: 'dev-1' };
const sha = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');

function setup({ cancel = false, versions = [7] }: { cancel?: boolean; versions?: number[] } = {}) {
  const sent: { method: string; params: Record<string, unknown>; commandId: string }[] = [];
  const signed: { challenge: OwnerChallenge; digest: string; details: string | undefined }[] = [];
  const vault: { op: string; key: string; stamp: number; secret?: string }[] = [];
  const client = {
    instance: { deviceId: 'mac-1', instanceId: 'dev-1' },
    async command(request: { method: string; params: Record<string, unknown>; commandId: string; target: WorldAddress }) {
      sent.push(request);
      if (request.method === 'owner.challenge') {
        const challenge = { challengeId: 'c1', controlId: 'desk-1', world: request.target, request: request.params, expiresAtMs: Date.now() + 60_000 } as unknown as OwnerChallenge;
        return { commandId: request.commandId, status: 'applied', commitSequence: 1, result: challenge };
      }
      return { commandId: request.commandId, status: 'applied', commitSequence: 2, result: { versions } };
    },
  } as unknown as OwnerClient;
  const keychain: CredentialVault = {
    read: () => undefined,
    write: (key, stamp, secret) => void vault.push({ op: 'write', key, stamp, secret }),
    remove: (key, stamp) => void vault.push({ op: 'remove', key, stamp }),
  };
  const control = createOwnerControl({ instanceId: 'dev-1', instanceRoot: '/tmp/rawdesk-test/dev-1' }, async () => client, {
    async confirmAndSign(challenge, digest, details) {
      signed.push({ challenge, digest, details });
      return cancel ? 'cancelled' : { challenge, signature: 'c2lnbmVk' };
    },
  }, ownerOperationsBuiltIn, () => keychain);
  return { control, sent, signed, vault };
}

it('registers a credential as one owner settings save, shows the signer its preimage, and keeps the value out of the command', async () => {
  const { control, sent, signed, vault } = setup();
  const receipt = await control.saveCredential({ commandId: 'save-1', company: world, credentialRef: 'github-token', expectedVersion: 6, previousValueVersion: 0, value: 's3cret' });
  expect(receipt).toMatchObject({ status: 'applied' });
  const params = { changes: [{ method: 'privacy.setCredential', expectedVersion: 6,
    before: { credential: { worldId: 'w1', credentialRef: 'github-token', valueVersion: 0 } },
    params: { credential: { worldId: 'w1', credentialRef: 'github-token', valueVersion: 1 } } }] };
  const details = ownerOperationBytes({ method: 'owner.applySettings', target: world, params });
  expect(sent[0]).toMatchObject({ method: 'owner.challenge', params: settingsChallengeRequest(world, details, sha(details)) });
  expect(signed).toEqual([{ challenge: expect.anything(), digest: sha(details), details }]);
  expect(sent[1]).toMatchObject({ method: 'owner.applySettings', commandId: 'save-1', params: { ...params, proof: { signature: 'c2lnbmVk' } } });
  expect(JSON.stringify(sent)).not.toContain('s3cret');
  // The keychain value is stamped with the committed registry row version.
  expect(vault).toEqual([{ op: 'write', key: credentialKey(world, 'github-token'), stamp: 7, secret: 's3cret' }]);
});

it('removes a credential from the keychain only after the engine committed the removal', async () => {
  const { control, sent, vault } = setup({ versions: [9] });
  await control.saveCredential({ commandId: 'rm-1', company: world, credentialRef: 'github-token', expectedVersion: 8, previousValueVersion: 3 });
  expect((sent[1]!.params as { changes: { params: unknown }[] }).changes[0]!.params).toEqual({ credential: { worldId: 'w1', credentialRef: 'github-token', valueVersion: 0 } });
  expect(vault).toEqual([{ op: 'remove', key: credentialKey(world, 'github-token'), stamp: 9 }]);
});

it('sends nothing and writes nothing when the owner cancels, and refuses malformed saves before any challenge', async () => {
  const cancelled = setup({ cancel: true });
  expect(await cancelled.control.saveCredential({ commandId: 'c', company: world, credentialRef: 'k', expectedVersion: 0, previousValueVersion: 0, value: 'v' }))
    .toEqual({ status: 'cancelled' });
  expect(cancelled.sent.map((r) => r.method)).toEqual(['owner.challenge']);
  expect(cancelled.vault).toEqual([]);

  const refused = setup();
  for (const bad of [
    { credentialRef: '', value: 'v', previousValueVersion: 0 },
    { credentialRef: 'k', value: '', previousValueVersion: 0 },
    { credentialRef: 'k', previousValueVersion: 0 },
  ]) {
    expect(await refused.control.saveCredential({ commandId: 'x', company: world, expectedVersion: 0, ...bad }))
      .toMatchObject({ status: 'failed', error: { code: 'INVALID_ARGUMENT' } });
  }
  expect(refused.sent).toEqual([]);
});

it('shows the signer the canonical preimage of every per-operation owner change too', async () => {
  const { control, signed } = setup();
  const change = { operation: 'privacy.setGrant', commandId: 'g1', company: world, expectedVersion: 0,
    params: { grant: { scope: 'world', worldId: 'w1', credentialRef: 'github-token', execution: { deviceId: 'mac-1', instanceId: 'dev-1' }, granted: true } } };
  const shown = control.prepare(change);
  if (!shown.ok) throw new Error('not prepared');
  await control.confirm(change, shown.value.digest);
  expect(signed[0]!.details).toBe(shown.value.canonical);
  expect(sha(signed[0]!.details!)).toBe(signed[0]!.digest);
});
