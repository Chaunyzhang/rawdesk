import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { bindOwnerClient } from '@rawdesk/system-integrations/native-owner/service';

function generatedRegistration() {
  const { x, y } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
  return { controlId: 'control-' + createHash('sha256').update(point).digest('hex'), publicKey: point.toString('base64') };
}

it('publishes only the enrolled public record and reuses it for later CLI or desktop calls', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-2t-owner-'));
  try {
    const instance = { address: { deviceId: 'fixture', instanceId: basename(root) }, mode: 'company', kind: 'test' } as const;
    const registration = generatedRegistration();
    const nodeExecutable = join(root, 'pinned-node');
    const invoke = vi.fn(async () => ({ registration }));
    const client = bindOwnerClient(instance, root, { nodeExecutable, invoke });
    await expect(client.ensureRegistration()).resolves.toEqual(registration);
    expect(JSON.parse(await readFile(join(root, 'owner-control.json'), 'utf8'))).toEqual(registration);
    await expect(bindOwnerClient(instance, root, { nodeExecutable, invoke }).ensureRegistration()).resolves.toEqual(registration);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(nodeExecutable, expect.arrayContaining(['enroll']), '', undefined);
    expect(await readdir(root)).toEqual(['owner-control.json']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['same', 'different'])('checks a concurrent owner registration with the %s public key', async keys => {
  const root = await mkdtemp(join(tmpdir(), 'rd-2t-owner-'));
  try {
    const instance = { address: { deviceId: 'fixture', instanceId: basename(root) }, mode: 'company', kind: 'test' } as const;
    const registration = generatedRegistration();
    const contender = keys === 'same' ? registration : generatedRegistration();
    const published = bindOwnerClient(instance, root, { invoke: async () => ({ registration }) }).ensureRegistration();
    // The second enrollment starts before the file exists and returns after the first publication.
    const invoke = vi.fn(async () => { await published; return { registration: contender }; });
    const competing = bindOwnerClient(instance, root, { invoke }).ensureRegistration();
    const [winner, other] = await Promise.allSettled([published, competing]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(winner).toEqual({ status: 'fulfilled', value: registration });
    expect(other).toEqual(keys === 'same' ? { status: 'fulfilled', value: registration } :
      { status: 'rejected', reason: expect.objectContaining({ message: 'OWNER_KEY_UNAVAILABLE' }) });
    expect(JSON.parse(await readFile(join(root, 'owner-control.json'), 'utf8'))).toEqual(registration);
    expect(await readdir(root)).toEqual(['owner-control.json']);
  } finally { await rm(root, { recursive: true, force: true }); }
});
