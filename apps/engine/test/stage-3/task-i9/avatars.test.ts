import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { roleAvatars } from '@rawdesk/artifact-store/role-avatars';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { sessionCaller, tokenRef } from '@rawdesk/command-runtime/session-caller';
import type { RoleAvatarRef } from '@rawdesk/contracts/organization';
import { operations } from '@rawdesk/contracts/organization/operations';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import { loadWorldPresetDirectory, type WorldPreset } from '@rawdesk/organization/preset';
import { roleAvatarRef } from '@rawdesk/organization/settings';
import { worldProof } from './world.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAF0lEQVR4nGP4w8BAEiJN9aiGUQ1DSgMA9a78AVcOhtgAAAAASUVORK5CYII=';
const jpg = '/9j/4AAQSkZJRgABAgAAAQABAAD//gARTGF2YzU4LjEzNC4xMDAA/9sAQwAIBAQEBAQFBQUFBQUGBgYGBgYGBgYGBgYGBwcHCAgIBwcHBgYHBwgICAgJCQkICAgICQkKCgoMDAsLDg4OEREU/8QATAABAQAAAAAAAAAAAAAAAAAAAAYBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAEAAQAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AiwBRf3//2Q==';
const webp = 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
const role = (id: string) => ({ kind: 'role', id });

it('copies the avatar, preserves it across old settings saves, and supports clearing and revision reads', async () => {
  const f = worldProof();
  const leader = f.caller('leader');
  const pm = f.caller('pm');
  const subject = role('second-leader');
  const state = async () => (await f.roster())!.structure!.objects.find(object => object.subject.id === subject.id)!;
  const create = f.request('organization.create', { ...subject, displayName: '新岗位',
    executionScope: { scope: 'world', worldId: f.world.worldId } }, 0);
  expect(f.write(create, leader)).toMatchObject({ status: 'applied', result: { version: 1 } });
  const secondLeader = f.caller(subject.id);
  const ceo = f.caller('raw');
  const pickedFile = join(f.directory, 'picked.png');
  writeFileSync(pickedFile, Buffer.from(png, 'base64'));
  const upload = f.request('organization.update', { subject, changes: { displayName: '第二业务负责人' },
    avatar: { bytesBase64: readFileSync(pickedFile).toString('base64') } }, 1);
  expect(getValidator()(upload)).toBe(true);
  const saved = f.write(upload, secondLeader);
  expect(saved).toMatchObject({ status: 'applied', result: { version: 2, changedFields: ['displayName', 'avatar'] } });
  rmSync(pickedFile);
  expect(f.write(upload, secondLeader)).toEqual(saved);

  const { avatar, values } = await state();
  expect(values.displayName).toBe('第二业务负责人');
  expect(avatar).toMatchObject({ mediaType: 'image/png', byteLength: 101 });
  const read = f.request('organization.readAvatar', { ref: avatar });
  const result = await f.query(read);
  expect(getValidator(operations['organization.readAvatar'].result)(result)).toBe(true);
  expect(result).toEqual({ ref: avatar, bytesBase64: png });
  expect(await f.tools.call(read, pm.session)).toEqual(result);
  const wrongRef = f.request('organization.readAvatar', { ref: { ...avatar, digest: '0'.repeat(64) } });
  await expect(f.query(wrongRef)).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });

  const revise = f.request('organization.reviseSettings', { subject, settings: { prompt: '新的工作说明' } }, 2);
  expect(f.write(revise, secondLeader)).toMatchObject({ status: 'applied', result: { version: 3 } });
  expect(await state()).toMatchObject({ avatar, settings: { prompt: '新的工作说明' }, settingsVersion: 3 });
  expect(f.write(f.request('organization.update', { subject, avatar: { clear: true } }, 3)))
    .toMatchObject({ status: 'applied', result: { version: 4, changedFields: ['avatar'] } });
  expect(await state()).not.toHaveProperty('avatar');
  expect(await f.query(read)).toEqual(result);
  expect(await f.query(f.request('revisions.read', { subject, version: 2 }))).toMatchObject({ state: { avatar } });
  expect(f.write(f.request('organization.update', { subject, restoreVersion: 2 }, 4), ceo))
    .toMatchObject({ status: 'applied', result: { version: 5, restoredFrom: 2, changedFields: ['avatar'] } });
  expect(await state()).toMatchObject({ avatar });
});

it('applies existing organization access rules to any role and rejects non-role subjects', async () => {
  const f = worldProof();
  const pm = f.caller('pm');
  const upload = (subject: { kind: string; id: string }) => f.request('organization.update', { subject, avatar: { bytesBase64: png } }, 1);

  for (const subject of [{ kind: 'world', id: f.world.worldId }, { kind: 'node', id: f.businessId }]) {
    expect(f.write(upload(subject))).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.avatar.role' } });
  }
  const otherWorld = sessionCaller({ ...pm.session, role: { ...pm.session.role, worldId: 'another-world' } });
  expect(f.write(upload(role(f.roleIdOf('leader'))), otherWorld)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  for (const id of ['leader', 'worker', 'pm']) {
    expect(f.write(upload(role(f.roleIdOf(id))), pm)).toMatchObject({ status: 'applied', result: { version: 2, changedFields: ['avatar'] } });
  }
  f.apply({ rows: [{ ref: tokenRef(pm.session.tokenDigest), expectedVersion: 1,
    next: { version: 2, value: { ...pm.session, revoked: true } } }] });
  expect(() => f.write(upload(role('raw')), pm)).toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'ACCESS_DENIED' }) }));
});

it('returns image validation failures directly from the organization handler', async () => {
  const f = worldProof();
  const subject = role(f.roleIdOf('leader'));
  const preset: WorldPreset = loadWorldPresetDirectory(fileURLToPath(new URL('../../../../../presets', import.meta.url)), 'default');
  const handler = organizationHandlers(preset, roleAvatars(f.directory).prepare)['organization.update'];
  const update = (bytesBase64: string, expectedVersion = 1) =>
    f.request('organization.update', { subject, avatar: { bytesBase64 } }, expectedVersion);
  const write = (wire: ReturnType<typeof update>) => f.write(wire, f.owner, handler);

  expect(write(update(png, 2))).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  const zeroHeightJpeg = Buffer.from(jpg, 'base64');
  const frame = zeroHeightJpeg.indexOf(Buffer.from([0xff, 0xc0]));
  expect(frame).toBeGreaterThan(0);
  zeroHeightJpeg.writeUInt16BE(0, frame + 5);
  for (const bad of ['aGVsbG8=', png.slice(0, -12), png + '===', zeroHeightJpeg.toString('base64')]) {
    expect(write(update(bad))).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.avatar.format' } });
  }
  const oversized = update(Buffer.alloc(256 * 1024 + 1).toString('base64'));
  expect(getValidator()(oversized)).toBe(true);
  expect(write(oversized)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.avatar.size' } });
  expect(getValidator()(update(Buffer.alloc(300 * 1024).toString('base64')))).toBe(false);
  expect(await f.query(f.request('revisions.list', { subject }))).toMatchObject({ revisions: [{ version: 1 }] });

  for (const [index, [bytes, mediaType]] of [[jpg, 'image/jpeg'], [webp, 'image/webp']].entries()) {
    expect(f.write(update(bytes!, index + 1))).toMatchObject({ status: 'applied' });
    const roster = await f.roster();
    const ref = roster?.structure?.objects.find(object => object.subject.id === subject.id)?.avatar as RoleAvatarRef;
    expect(ref.mediaType).toBe(mediaType);
    expect(await f.query(f.request('organization.readAvatar', { ref }))).toEqual({ ref, bytesBase64: bytes });
  }
});

it('rejects restoring a revision whose avatar registration is missing or mismatched', async () => {
  const f = worldProof();
  const subject = role(f.roleIdOf('leader'));
  expect(f.write(f.request('organization.update', { subject, avatar: { bytesBase64: png } }, 1)).status).toBe('applied');
  const avatar = (await f.roster())!.structure!.objects.find(object => object.subject.id === subject.id)!.avatar!;
  expect(f.write(f.request('organization.update', { subject, avatar: { clear: true } }, 2)).status).toBe('applied');

  const ref = roleAvatarRef(avatar.digest);
  const restore = f.request('organization.update', { subject, restoreVersion: 2 }, 3);
  f.apply({ rows: [{ ref, expectedVersion: 1, next: { version: 2, value: { ...avatar, mediaType: 'image/jpeg' } } }] });
  expect(f.write(restore)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.restoreVersion.avatar' } });
  f.database.prepare('DELETE FROM current_rows WHERE domain=? AND id=?').run(ref.domain, ref.id);
  expect(f.write(restore)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.restoreVersion.avatar' } });
  expect((await f.roster())!.structure!.objects.find(object => object.subject.id === subject.id)).toMatchObject({ version: 3 });
});

it('excludes a restore from any simultaneous changes or avatar edit', () => {
  const f = worldProof();
  const subject = role(f.roleIdOf('leader'));
  const changes = { displayName: '新名字' };
  const avatar = { clear: true };
  const validate = getValidator();
  for (const params of [{ changes }, { avatar }, { changes, avatar }, { restoreVersion: 1 }]) {
    expect(validate(f.request('organization.update', { subject, ...params }, 1))).toBe(true);
  }
  for (const params of [{}, { restoreVersion: 1, changes }, { restoreVersion: 1, avatar }, { restoreVersion: 1, changes, avatar }]) {
    expect(validate(f.request('organization.update', { subject, ...params }, 1))).toBe(false);
  }
});
