import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { RoleAvatarRef } from '@rawdesk/contracts/organization';
import { operations } from '@rawdesk/contracts/organization/operations';
import { getValidator } from '@rawdesk/contracts/organization/validate';
import { companyProof } from './company.js';

const png = 'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAACXBIWXMAAAABAAAAAQBPJcTWAAAAF0lEQVR4nGP4w8BAEiJN9aiGUQ1DSgMA9a78AVcOhtgAAAAASUVORK5CYII=';
const jpg = '/9j/4AAQSkZJRgABAgAAAQABAAD//gARTGF2YzU4LjEzNC4xMDAA/9sAQwAIBAQEBAQFBQUFBQUGBgYGBgYGBgYGBgYGBwcHCAgIBwcHBgYHBwgICAgJCQkICAgICQkKCgoMDAsLDg4OEREU/8QATAABAQAAAAAAAAAAAAAAAAAAAAYBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAEAAQAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AiwBRf3//2Q==';
const webp = 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=';
const role = (id: string) => ({ kind: 'role', id });

it('copies the avatar, preserves it across old settings saves, and supports clearing and revision reads', async () => {
  const f = companyProof();
  const leader = f.caller('leader');
  const pm = f.caller('pm');
  const subject = role('leader');
  const leaderState = async () => (await f.roster())!.structure!.objects.find(object => object.subject.id === subject.id)!;
  const pickedFile = join(f.directory, 'picked.png');
  writeFileSync(pickedFile, Buffer.from(png, 'base64'));
  const upload = f.request('organization.update', { subject, avatar: { bytesBase64: readFileSync(pickedFile).toString('base64') } }, 1);
  expect(getValidator()(upload)).toBe(true);
  const saved = f.write(upload, leader);
  expect(saved).toMatchObject({ status: 'applied', result: { version: 2, changedFields: ['avatar'] } });
  rmSync(pickedFile);
  expect(f.write(upload, leader)).toEqual(saved);

  const { avatar } = await leaderState();
  expect(avatar).toMatchObject({ mediaType: 'image/png', byteLength: 101 });
  const read = f.request('organization.readAvatar', { ref: avatar });
  const result = await f.query(read);
  expect(getValidator(operations['organization.readAvatar'].result)(result)).toBe(true);
  expect(result).toEqual({ ref: avatar, bytesBase64: png });
  expect(await f.tools.call(read, pm.session)).toEqual(result);
  const wrongRef = f.request('organization.readAvatar', { ref: { ...avatar, digest: '0'.repeat(64) } });
  await expect(f.query(wrongRef)).rejects.toMatchObject({ error: { code: 'NOT_FOUND' } });

  const revise = f.request('organization.reviseSettings', { subject, settings: { prompt: '新的工作说明' } }, 2);
  expect(f.write(revise, leader)).toMatchObject({ status: 'applied', result: { version: 3 } });
  expect(await leaderState()).toMatchObject({ avatar, settings: { prompt: '新的工作说明' }, settingsVersion: 3 });
  expect(f.write(f.request('organization.update', { subject, avatar: { clear: true } }, 3)))
    .toMatchObject({ status: 'applied', result: { version: 4, changedFields: ['avatar'] } });
  expect(await leaderState()).not.toHaveProperty('avatar');
  expect(await f.query(read)).toEqual(result);
  expect(await f.query(f.request('revisions.read', { subject, version: 2 }))).toMatchObject({ state: { avatar } });
  expect(f.write(f.request('organization.update', { subject, restoreVersion: 2 }, 4)))
    .toMatchObject({ status: 'applied', result: { version: 5, restoredFrom: 2, changedFields: ['avatar'] } });
  expect(await leaderState()).toMatchObject({ avatar });
});

it('rejects invalid images, stale edits, and avatar changes outside the caller’s role permission', async () => {
  const f = companyProof();
  const pm = f.caller('pm');
  const leader = f.caller('leader');
  const subject = role('leader');
  const update = (bytesBase64: string, expectedVersion = 1, target = subject) =>
    f.request('organization.update', { subject: target, avatar: { bytesBase64 } }, expectedVersion);

  expect(f.write(update(png), pm)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(f.write(update(png, 1, role('ceo')), leader)).toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  for (const target of [role('pm'), role('worker')]) {
    expect(f.write(update(png, 1, target))).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.avatar.role' } });
  }
  expect(f.write(update(png, 2))).toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  for (const bad of ['aGVsbG8=', png.slice(0, -12), png + '===']) {
    expect(f.write(update(bad))).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.avatar.format' } });
  }
  const oversized = update(Buffer.alloc(256 * 1024 + 1).toString('base64'));
  expect(getValidator()(oversized)).toBe(true);
  expect(f.write(oversized)).toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.avatar.size' } });
  expect(await f.query(f.request('revisions.list', { subject }))).toMatchObject({ revisions: [{ version: 1 }] });

  for (const [index, [bytes, mediaType]] of [[jpg, 'image/jpeg'], [webp, 'image/webp']].entries()) {
    expect(f.write(update(bytes!, index + 1))).toMatchObject({ status: 'applied' });
    const roster = await f.roster();
    const ref = roster?.structure?.objects.find(object => object.subject.id === 'leader')?.avatar as RoleAvatarRef;
    expect(ref.mediaType).toBe(mediaType);
    expect(await f.query(f.request('organization.readAvatar', { ref }))).toEqual({ ref, bytesBase64: bytes });
  }
});
