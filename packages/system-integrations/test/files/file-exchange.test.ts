import { readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { WriteWorkspaceParams } from '@rawdesk/contracts/work';
import { nativePublish } from '../../src/files/conditional.js';
import { loc, encode, platform, versionRoot, fixture } from './file-fixture.js';

const origExec = DatabaseSync.prototype.exec;
beforeAll(() => {
  DatabaseSync.prototype.exec = function (sql: string) {
    return origExec.call(
      this,
      sql.replace(/PRAGMA synchronous=FULL/g, 'PRAGMA synchronous=NORMAL').replace(/PRAGMA fullfsync=ON/g, 'PRAGMA fullfsync=OFF'),
    );
  };
});
afterAll(() => { DatabaseSync.prototype.exec = origExec; });

// These cases exercise an atomic inode exchange. NTFS retains independent conflict copies.
it.skipIf(process.platform === 'win32')('publishes through an alias and returns two immutable versions for concurrent edits on one base', () => fixture(async ({ wide, openFiles }) => {
  const target = join(wide, 'chapter');
  writeFileSync(target, 'original');
  symlinkSync(target, join(wide, 'alias'));
  const f = openFiles();
  const { revision: base, parent } = await f.read({ location: loc('chapter') });
  const request = (path: string, text: string): WriteWorkspaceParams =>
    ({ location: loc(path), base, parent, writeMode: 'replace', bytesBase64: encode(text) });
  const writes = [request('chapter', 'one'), request('alias', 'two')];
  const receipts = await Promise.all(writes.map((params, i) => f.write('edit-' + i, params)));
  expect(receipts.map(r => r.state).sort()).toEqual(['conflict', 'written']);
  const two = receipts.find(r => r.state === 'conflict')!;
  const opened = await Promise.all([two.current!, two.proposed!].map(revision => f.read({ revision })));
  expect(opened.map(r => Buffer.from(r.bytesBase64, 'base64').toString()).sort()).toEqual(['one', 'two']);
  expect((await f.read({ revision: base })).bytesBase64).toBe(encode('original'));
  writeFileSync(target, 'third');
  f.close();
  const restarted = openFiles();
  expect(await restarted.write('edit-0', writes[0]!)).toEqual(receipts[0]);
  expect((await restarted.read({ revision: two.proposed! })).bytesBase64).toBe(opened[1]!.bytesBase64);
  await expect(restarted.write('edit-0', request('chapter', 'different'))).rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
}));

it.skipIf(process.platform === 'win32')('recovers an exchanged inode pair and keeps an interrupted write unknown when its evidence is lost', () => fixture(async ({ wide, openFiles }) => {
  const native = nativePublish(platform, versionRoot);
  let displaced = '';
  for (const evidence of ['retained', 'lost']) {
    const f = openFiles(async input => {
      expect(await native(input)).toBe('published');
      displaced = input.stage;
      throw Error('interrupted before receipt');
    });
    writeFileSync(join(wide, evidence), 'old');
    const { parent, revision: base } = await f.read({ location: loc(evidence) });
    const request: WriteWorkspaceParams = { location: loc(evidence), parent, base, writeMode: 'replace', bytesBase64: encode('new') };
    expect((await f.write(evidence, request)).state).toBe('unknown');
    expect(readFileSync(join(wide, evidence), 'utf8')).toBe('new');
    f.close();
    if (evidence === 'lost') rmSync(displaced);
    const reopened = openFiles();
    expect((await reopened.query(evidence))?.state).toBe(evidence === 'lost' ? 'unknown' : 'written');
    expect((await reopened.write(evidence, request)).state).toBe(evidence === 'lost' ? 'unknown' : 'written');
  }
}));

it.skipIf(process.platform === 'win32')('compares the displaced bytes when an external editor writes during the exchange', () => fixture(async ({ wide, openFiles }) => {
  const path = join(wide, 'draft');
  writeFileSync(path, 'baseline');
  const publish = nativePublish(platform, versionRoot);
  const f = openFiles(async request => {
    writeFileSync(path, 'external edit');
    return publish(request);
  });
  const { revision: base, parent } = await f.read({ location: loc('draft') });
  const receipt = await f.write('edit', { location: loc('draft'), parent, base, writeMode: 'replace', bytesBase64: encode('proposed edit') });
  expect(receipt.state).toBe('conflict');
  expect(readFileSync(path, 'utf8')).toBe('external edit');
  expect((await f.read({ revision: receipt.current! })).bytesBase64).toBe(encode('external edit'));
  expect((await f.read({ revision: receipt.proposed! })).bytesBase64).toBe(encode('proposed edit'));
  const clean = openFiles();
  expect((await clean.write('merge', { location: loc('draft'), parent, base: receipt.current!, writeMode: 'replace', bytesBase64: encode('merged') })).state).toBe('written');
}));

it.skipIf(process.platform === 'win32')('recovers the external edit after interruption between exchange and receipt', () => fixture(async ({ wide, data, openFiles }) => {
  const path = join(wide, 'draft');
  writeFileSync(path, 'base');
  const native = nativePublish(platform, versionRoot);
  const first = openFiles(async request => {
    writeFileSync(path, 'outside');
    expect(await native(request)).toBe('published');
    throw Error('interrupted');
  });
  const { revision: base, parent } = await first.read({ location: loc('draft') });
  const params: WriteWorkspaceParams = { location: loc('draft'), base, parent, writeMode: 'replace', bytesBase64: encode('inside') };
  expect((await first.write('edit', params)).state).toBe('unknown');
  first.close();
  const second = openFiles();
  const receipt = await second.query('edit');
  expect(receipt?.state).toBe('conflict');
  expect(readFileSync(path, 'utf8')).toBe('outside');
  expect((await second.read({ revision: receipt!.proposed! })).bytesBase64).toBe(encode('inside'));
  expect(await second.write('edit', params)).toEqual(receipt);
  expect(readdirSync(join(data, 'workspace-files')).filter(p => p.startsWith('.rawdesk-'))).toEqual([]);
}));

it.skipIf(process.platform === 'win32')('recognizes a restored exchange after interruption before the conflict receipt', () => fixture(async ({ wide, openFiles }) => {
  const target = join(wide, 'draft'), native = nativePublish(platform, versionRoot);
  writeFileSync(target, 'base');
  const first = openFiles(async request => {
    writeFileSync(target, 'external');
    return native(request);
  }, { ...platform, async syncDirectory(dir) {
    await platform.syncDirectory(dir);
    if (dir === wide) throw Error('interrupted before durable receipt');
  } });
  const { revision: base, parent } = await first.read({ location: loc('draft') });
  const request: WriteWorkspaceParams = { location: loc('draft'), base, parent, writeMode: 'replace', bytesBase64: encode('proposal') };
  expect((await first.write('edit', request)).state).toBe('unknown');
  expect(readFileSync(target, 'utf8')).toBe('external');
  first.close();
  const next = openFiles();
  const receipt = await next.query('edit');
  expect(receipt?.state).toBe('conflict');
  expect((await next.read({ revision: receipt!.current! })).bytesBase64).toBe(encode('external'));
  expect((await next.read({ revision: receipt!.proposed! })).bytesBase64).toBe(encode('proposal'));
}));
