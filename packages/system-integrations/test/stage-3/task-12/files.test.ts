import { execFileSync } from 'node:child_process';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { WorkspaceLocation, WriteWorkspaceParams } from '@rawdesk/contracts/work';
import { createWorkspaceFiles, nativePublish, type PlatformFiles, type Publish } from '../../../src/files/conditional.js';

const holder = { deviceId: 'desk', instanceId: 'editing' };
const loc = (relativePath: string): WorkspaceLocation => ({ holder, rootId: 'office', relativePath });
const encode = (text: string) => Buffer.from(text).toString('base64');
const directory = (path: string) => {
  const st = statSync(path, { bigint: true });
  return { fileId: String(st.ino), volumeId: String(st.dev) };
};
const supervisor = createRequire(resolve('apps/supervisor/package.json'));
const platform: PlatformFiles = await import(pathToFileURL(supervisor.resolve('@rawdesk/process-platform/files')).href);
let versionRoot: string;
beforeAll(() => {
  versionRoot = mkdtempSync(join(tmpdir(), 'rd-workspace-native-'));
  if (process.platform !== 'darwin') return;
  mkdirSync(join(versionRoot, 'bin'));
  const c = fileURLToPath(new URL('../../../native/macos/files/publish.c', import.meta.url));
  execFileSync('xcrun', ['clang', '-Wall', '-Wextra', '-Werror', c, '-o', join(versionRoot, 'bin', 'rawdesk-file-publish')]);
});
afterAll(() => rmSync(versionRoot, { recursive: true, force: true }));

async function fixture(run: (f: { wide: string; data: string; keys: string; vault: string;
  openFiles(publish?: Publish, filesPlatform?: PlatformFiles): ReturnType<typeof createWorkspaceFiles> }) => Promise<void>, local = holder) {
  const wide = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-workspace-f01-')));
  const [data, keys, vault] = ['data', 'keys', 'vault'].map(n => join(wide, n)) as [string, string, string];
  const files: ReturnType<typeof createWorkspaceFiles>[] = [];
  try {
    for (const dir of [data, keys, vault]) mkdirSync(dir);
    function openFiles(publish?: Publish, filesPlatform?: PlatformFiles) {
      const f = createWorkspaceFiles({ instanceRoot: data, holder: local, platform: filesPlatform ?? platform, versionRoot, protectedRoots: [keys, vault],
        async resolve(ref) {
          if (ref.ownerDeviceId !== local.deviceId || ref.rootId !== 'office' || ref.relativePath !== '.') throw Error('unregistered root');
          return { realPath: wide, identity: { workspace: ref, ...directory(wide) } };
        }, ...(publish && { publish }) });
      files.push(f);
      return f;
    }
    await run({ wide, data, keys, vault, openFiles });
  } finally {
    for (const f of files) f.close();
    rmSync(wide, { recursive: true, force: true });
  }
}

it('omits all three protected objects and their aliases from browsing, content search and file operations', () => fixture(async ctx => {
  const { wide, data, keys, vault } = ctx;
  const f = ctx.openFiles();
  for (const zone of [data, keys, vault]) {
    const label = zone.slice(wide.length + 1);
    writeFileSync(join(zone, 'marker'), 'synthetic-private');
    linkSync(join(zone, 'marker'), join(wide, label + '-hard'));
    symlinkSync(zone, join(wide, label + '-sym'), 'dir');
    for (const name of [label + '/marker', label + '-sym/marker', label + '-hard']) {
      const location = loc(name);
      await expect(f.read({ location })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
      await expect(f.write('w-' + name, { location, parent: directory(wide), writeMode: 'create',
        bytesBase64: encode('changed') })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    }
    await expect(f.list(loc(label))).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    await expect(f.write('new-' + label, { location: loc(label + '/new'), parent: directory(zone),
      writeMode: 'create', bytesBase64: encode('new') })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(readFileSync(join(zone, 'marker'), 'utf8')).toBe('synthetic-private');
  }
  writeFileSync(join(wide, 'draft'), 'public chapter');
  expect((await f.list(loc('.'))).entries.map(e => e.location.relativePath)).toEqual(['draft']);
  expect((await f.find({ under: loc('.'), query: 'synthetic-private', match: 'content' })).entries).toEqual([]);
  expect((await f.find({ under: loc('.'), query: 'chapter', match: 'content' })).entries.map(e => e.location.relativePath)).toEqual(['draft']);
  expect(f.nativeEditing.preWriteBaseline).toBe(false);
}));

it('rejects a rebound parent and a changed symbolic link before publication', () => fixture(async ({ wide, vault, openFiles }) => {
  mkdirSync(join(wide, 'drafts'));
  symlinkSync(join(wide, 'drafts'), join(wide, 'alias'), 'dir');
  const f = openFiles();
  const parent = (await f.list(loc('alias'))).directory;
  rmSync(join(wide, 'alias'));
  symlinkSync(vault, join(wide, 'alias'), 'dir');
  await expect(f.write('create', { parent, location: loc('alias/chapter'), writeMode: 'create', bytesBase64: encode('text') }))
    .rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect(readdirSync(vault)).toEqual([]);
}));

it.runIf(process.platform === 'darwin')('publishes through an alias and returns two immutable versions for concurrent edits on one base', () => fixture(async ({ wide, openFiles }) => {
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

it.runIf(process.platform === 'darwin')('recovers an exchanged inode pair and keeps an interrupted write unknown when its evidence is lost', () => fixture(async ({ wide, openFiles }) => {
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

it('publishes an independent readable proposal when the filesystem cannot exchange', () => fixture(async ({ wide, openFiles }) => {
  writeFileSync(join(wide, 'chapter'), 'kept');
  const f = openFiles(async () => 'separate');
  const { revision: base, parent } = await f.read({ location: loc('chapter') });
  const receipt = await f.write('separate', { location: loc('chapter'), parent, base, writeMode: 'replace', bytesBase64: encode('proposal') });
  expect(receipt.state).toBe('conflict');
  expect(readFileSync(join(wide, 'chapter'), 'utf8')).toBe('kept');
  expect((await f.read({ revision: receipt.proposed! })).bytesBase64).toBe(encode('proposal'));
}));

it.runIf(process.platform === 'darwin')('creates exclusively against the listed parent and keeps both same-name proposals', () => fixture(async ({ wide, openFiles }) => {
  const f = openFiles();
  const parent = (await f.list(loc('.'))).directory;
  const params: WriteWorkspaceParams = { location: loc('new'), parent, writeMode: 'create', bytesBase64: encode('first') };
  expect((await f.write('new', params)).state).toBe('written');
  expect((await f.write('new-again', { ...params, bytesBase64: encode('second') })).state).toBe('conflict');
  expect(readFileSync(join(wide, 'new'), 'utf8')).toBe('first');
}));

it.runIf(process.platform === 'darwin')('compares the displaced bytes when an external editor writes during the exchange', () => fixture(async ({ wide, openFiles }) => {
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

it('keeps public hard links readable and preserves the linked file on conditional replacement', () => fixture(async ({ wide, openFiles }) => {
  writeFileSync(join(wide, 'draft'), 'linked');
  linkSync(join(wide, 'draft'), join(wide, 'alias'));
  const f = openFiles();
  const { revision: base, parent } = await f.read({ location: loc('draft') });
  const receipt = await f.write('edit', { location: loc('alias'), parent, base, writeMode: 'replace', bytesBase64: encode('separate') });
  expect(receipt.state).toBe('conflict');
  expect(readFileSync(join(wide, 'draft'), 'utf8')).toBe('linked');
  expect(readFileSync(join(wide, 'alias'), 'utf8')).toBe('linked');
  expect((await f.read({ revision: receipt.proposed! })).bytesBase64).toBe(encode('separate'));
}));

it('binds equal root names to their holding instance', async () => {
  const peer = { deviceId: 'second', instanceId: 'editing' };
  await fixture(async a => fixture(async b => {
    writeFileSync(join(a.wide, 'draft'), 'first');
    writeFileSync(join(b.wide, 'draft'), 'second');
    const first = a.openFiles(), second = b.openFiles();
    const own = loc('draft'), theirs = { ...own, holder: peer };
    expect((await first.read({ location: own })).bytesBase64).toBe(encode('first'));
    const other = await second.read({ location: theirs });
    expect(other.bytesBase64).toBe(encode('second'));
    await expect(first.read({ revision: other.revision })).rejects.toMatchObject({ code: 'PEER_IDENTITY_MISMATCH' });
  }, peer));
});

it('retains the protected directory identity across a rename and a holder restart', () => fixture(async ({ wide, vault, openFiles }) => {
  const f = openFiles();
  writeFileSync(join(vault, 'marker'), 'private');
  f.close();
  renameSync(vault, join(wide, 'renamed'));
  mkdirSync(vault);
  const next = openFiles();
  await expect(next.read({ location: loc('renamed/marker') })).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
  expect((await next.list(loc('.'))).entries).toEqual([]);
}));

it.runIf(process.platform === 'darwin')('recovers the external edit after interruption between exchange and receipt', () => fixture(async ({ wide, data, openFiles }) => {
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

it('drops staging when the target disappears before publication', () => fixture(async ({ wide, data, openFiles }) => {
  const target = join(wide, 'draft');
  writeFileSync(target, 'base');
  let calls = 0;
  const f = openFiles(async () => { calls++; return 'changed'; }, { ...platform,
    async syncDirectory(dir) { await platform.syncDirectory(dir); rmSync(target); } });
  const { revision: base, parent } = await f.read({ location: loc('draft') });
  await expect(f.write('edit', { location: loc('draft'), base, parent, writeMode: 'replace', bytesBase64: encode('new') }))
    .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
  expect(calls).toBe(0);
  expect(await f.query('edit')).toBeUndefined();
  expect(readdirSync(join(data, 'workspace-files')).filter(p => p.startsWith('.rawdesk-'))).toEqual([]);
}));

it('reads stored versions and receipts after the live parent moves', () => fixture(async ({ wide, openFiles }) => {
  mkdirSync(join(wide, 'folder'));
  const location = loc('folder/draft');
  writeFileSync(join(wide, location.relativePath), 'base');
  const f = openFiles(async () => 'separate');
  const { revision: base, parent } = await f.read({ location });
  const params: WriteWorkspaceParams = { location, parent, base, writeMode: 'replace', bytesBase64: encode('proposal') };
  const receipt = await f.write('action', params);
  renameSync(join(wide, 'folder'), join(wide, 'moved'));
  expect((await f.read({ revision: base })).bytesBase64).toBe(encode('base'));
  mkdirSync(join(wide, 'folder'));
  symlinkSync(join(wide, 'missing'), join(wide, location.relativePath));
  expect((await f.read({ revision: receipt.proposed! })).bytesBase64).toBe(encode('proposal'));
  expect(await f.query('action')).toEqual(receipt);
  expect(await f.write('action', params)).toEqual(receipt);
}));

it.runIf(process.platform === 'darwin')('serializes a query issued while its write is publishing', () => fixture(async ({ wide, openFiles }) => {
  const native = nativePublish(platform, versionRoot);
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const f = openFiles(async request => { started.resolve(); await resume.promise; return native(request); });
  const location = loc('draft');
  writeFileSync(join(wide, 'draft'), 'base');
  const { revision: base, parent } = await f.read({ location });
  const writing = f.write('same', { location, base, parent, writeMode: 'replace', bytesBase64: encode('next') });
  await started.promise;
  const reading = f.query('same');
  setImmediate(resume.resolve);
  const [receipt, queried] = await Promise.all([writing, reading]);
  expect(receipt.state).toBe('written');
  expect(queried).toEqual(receipt);
}));

it('reports an unavailable exclusive create without leaving an action or a temporary', () => fixture(async ({ data, wide, openFiles }) => {
  const f = openFiles(async () => 'separate');
  const params: WriteWorkspaceParams = { parent: directory(wide), location: loc('new'), bytesBase64: encode('new'), writeMode: 'create' };
  await expect(f.write('create', params)).rejects.toMatchObject({ code: 'EXTERNAL_UNAVAILABLE' });
  expect(await f.query('create')).toBeUndefined();
  expect(readdirSync(join(data, 'workspace-files')).filter(p => p.startsWith('.rawdesk-'))).toEqual([]);
}));

it('checks the latest link count after staging and keeps the original linked entries', () => fixture(async ({ wide, openFiles }) => {
  const target = join(wide, 'draft');
  writeFileSync(target, 'base');
  let calls = 0;
  const f = openFiles(async () => { calls++; return 'changed'; }, { ...platform,
    async syncDirectory(dir) { await platform.syncDirectory(dir); linkSync(target, join(wide, 'other')); } });
  const { revision: base, parent } = await f.read({ location: loc('draft') });
  const receipt = await f.write('edit', { location: loc('draft'), base, parent, writeMode: 'replace', bytesBase64: encode('new') });
  expect(calls).toBe(0);
  expect(receipt.state).toBe('conflict');
  expect(readFileSync(join(wide, 'other'), 'utf8')).toBe('base');
  expect(await f.query('edit')).toEqual(receipt);
}));

it('rejects an upload bound to a different holder', () => fixture(async ({ wide, openFiles }) => {
  const f = openFiles();
  const upload = { uploadId: 'test', byteLength: 0, chunks: [], asset: { scope: { scope: 'company', companyId: 'studio' } as const,
    version: { holder: { ...holder, deviceId: 'other' }, artifactId: 'draft', version: 1, digest: '0'.repeat(64) } } };
  await expect(f.write('upload', { location: loc('new'), parent: directory(wide), writeMode: 'create', upload }))
    .rejects.toMatchObject({ code: 'PEER_IDENTITY_MISMATCH' });
}));

it('continues a content search in lexical order when a queued directory disappears', () => fixture(async ({ wide, openFiles }) => {
  const f = openFiles();
  for (const name of ['a', 'b', 'c']) {
    mkdirSync(join(wide, name));
    writeFileSync(join(wide, name, 'draft'), 'chapter');
  }
  const realpath = realpathSync.native;
  let removed = false;
  const spy = vi.spyOn(realpathSync, 'native').mockImplementation(((path: string) => {
    if (path === join(wide, 'c') && !removed) {
      removed = true;
      rmSync(join(wide, 'a'), { recursive: true });
    }
    return realpath(path);
  }) as typeof realpath);
  try {
    const result = await f.find({ under: loc('.'), query: 'chapter', match: 'content' });
    expect(removed).toBe(true);
    expect(result.entries.map(e => e.location.relativePath)).toEqual(['b/draft', 'c/draft']);
  } finally { spy.mockRestore(); }
}));

it.runIf(process.platform === 'darwin')('recognizes a restored exchange after interruption before the conflict receipt', () => fixture(async ({ wide, openFiles }) => {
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

it('discards an unstarted native action after its checked directory is replaced', () => fixture(async ({ wide, data, openFiles }) => {
  const folder = join(wide, 'folder'), native = nativePublish(platform, versionRoot);
  mkdirSync(folder);
  const f = openFiles(async request => {
    renameSync(folder, join(wide, 'previous'));
    mkdirSync(folder);
    return native(request);
  });
  const location = loc('folder/new'), parent = directory(folder);
  await expect(f.write('create', { location, parent, writeMode: 'create', bytesBase64: encode('draft') }))
    .rejects.toMatchObject({ code: 'WRITE_CONFLICT' });
  expect(await f.query('create')).toBeUndefined();
  expect(readdirSync(folder)).toEqual([]);
  expect(readdirSync(join(wide, 'previous'))).toEqual([]);
  expect(readdirSync(join(data, 'workspace-files')).filter(p => p.startsWith('.rawdesk-'))).toEqual([]);
}));
