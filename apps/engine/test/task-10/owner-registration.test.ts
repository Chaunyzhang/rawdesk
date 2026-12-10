import { createECDH, createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it, onTestFinished } from 'vitest';
import { controls, maxControlIdBytes, ownerControlCommands } from '../../src/runtime/owner-control.js';

const point = createECDH('prime256v1').generateKeys();

function setupControlFixture(controlId: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'owner-reg-unit-'));
  const instance = { deviceId: 'test', instanceId: basename(root) };
  const endpoint = { instanceRoot: root, instanceId: instance.instanceId };
  const world = { ...instance, worldId: 'sample' };
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'owner-control.json'), JSON.stringify({ controlId, publicKey: point.toString('base64') }));
  const db = openWorldDatabase({ world, path: ':memory:', testSkipFullfsync: true });
  onTestFinished(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const shared = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT + maxControlIdBytes + 65);
  const control = controls({ instance, endpoint } as never, shared);
  const writer = worldTransactions(db, world);
  const challenge = ownerControlCommands(writer, () => {})['owner.challenge']!;
  const owner = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  return { world, control, challenge, owner };
}

it.each([
  ['key agent ID', 'control-' + createHash('sha256').update(point).digest('hex')],
  ['UUID', randomUUID()],
  ['one NUL byte', '\0'],
  ['128 bytes spanning all ASCII values', String.fromCharCode(...Array.from({ length: 128 }, (_, i) => i))],
])('loads a valid control ID and preserves it in the writer challenge (%s)', (_label, controlId) => {
  const { world, control, challenge, owner } = setupControlFixture(controlId);
  control.load();
  const registered = control.forCaller(owner);
  expect(registered?.controlId).toBe(controlId);
  const receipt = challenge({
    method: 'owner.challenge',
    protocolMajor: 1,
    commandId: randomUUID(),
    target: world,
    params: { operation: 'privacy.setGrant', operationDigest: 'a'.repeat(64), targetId: 'sample/ref', targetVersion: 0 },
  }, owner, registered);
  expect(receipt).toMatchObject({ status: 'applied', result: { controlId } });
});

it.each([
  ['empty string', ''],
  ['129 bytes', 'a'.repeat(129)],
  ['non-ASCII character', '\u0080'],
  ['non-string', 42],
])('rejects an invalid control ID when loading owner controls (%s)', (_label, controlId) => {
  const { control } = setupControlFixture(controlId);
  expect(() => control.load()).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
});
