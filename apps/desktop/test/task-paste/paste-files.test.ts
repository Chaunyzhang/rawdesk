import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { createFileApi, fileChannels, type FileApi } from '../../src/preload/files.js';

const { openPath } = vi.hoisted(() => ({ openPath: vi.fn(async (_path: string) => '') }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: vi.fn() }, dialog: {}, shell: { openPath }, contextBridge: {}, ipcRenderer: {}, webUtils: {} }));
const { attachmentBytes, attachmentCache, attachmentPreview, mediaTypeOf, mountFiles, uploadAttachment } = await import('../../src/main/files.js');
const { adoptPreviews, previewAttachment, sizeText, takeFiles, uploadPending, usePicture } = await import('../../src/ui/shared/api/files.js');

const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1, 2, 3]);
const world = { deviceId: 'device-1', instanceId: 'instance-1', worldId: 'world-1' };
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const attachment = (bytes: Uint8Array, mediaType = 'image/png', name = 'shot.png') => ({
  asset: { scope: { scope: 'world', worldId: world.worldId }, version: { holder: { deviceId: world.deviceId, instanceId: world.instanceId }, artifactId: `attachment/${sha(bytes)}`, version: 1, digest: sha(bytes) } },
  name, mediaType, byteLength: bytes.byteLength,
}) as never;
const dirs: string[] = [];
const scratch = async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd attach '));
  dirs.push(dir);
  return dir;
};
afterEach(async () => {
  vi.unstubAllGlobals();
  openPath.mockClear();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A pretend engine: keeps uploaded pieces in order and serves artifacts.read ranges of what it kept. */
function engine(fail?: { code: string; location: string }) {
  const commands: Array<{ method: string; target: unknown; params: Record<string, unknown> }> = [];
  let kept = new Uint8Array();
  const client = {
    async command(request: never) {
      const r = request as { method: string; target: unknown; params: { offset: number; bytesBase64: string; byteLength: number; digest: string; name: string; mediaType: string; uploadId: string } };
      commands.push(r);
      if (fail) return { error: { ...fail, retry: 'correctInput', correlationId: 'c' } };
      const piece = Buffer.from(r.params.bytesBase64, 'base64');
      const next = new Uint8Array(kept.byteLength + piece.byteLength);
      next.set(kept);
      next.set(piece, kept.byteLength);
      kept = next;
      const done = kept.byteLength === r.params.byteLength;
      return { result: { uploadId: r.params.uploadId, received: kept.byteLength,
        ...(done ? { attachment: { ...attachment(kept, r.params.mediaType, r.params.name) as object } } : {}) } };
    },
    async query(request: never) {
      const r = request as { params: { offset: number; length: number } };
      const end = Math.min(kept.byteLength, r.params.offset + r.params.length);
      return { bytesBase64: Buffer.from(kept.subarray(r.params.offset, end)).toString('base64'), nextOffset: end, complete: end === kept.byteLength };
    },
  };
  return { client, commands, kept: () => kept };
}

it('names the type by the first bytes, so only real pictures are sent as pictures', () => {
  expect(mediaTypeOf(png, 'text/plain', 'a.txt')).toBe('image/png');
  expect(mediaTypeOf(new TextEncoder().encode('hello'), 'image/png', 'fake.png')).toBe('application/octet-stream');
  expect(mediaTypeOf(new TextEncoder().encode('%PDF-1.7'), '', 'report.PDF')).toBe('application/pdf');
  expect(mediaTypeOf(new TextEncoder().encode('{}'), 'Application/JSON; charset=utf-8', 'x')).toBe('application/json');
  expect(mediaTypeOf(new Uint8Array(3), undefined, 'noext')).toBe('application/octet-stream');
});

it('uploads a file from disk in 256 KiB pieces, in order, under one upload id, and keeps a copy by content', async () => {
  const dir = await scratch();
  const bytes = new Uint8Array(600 * 1024).map((_, i) => i % 251);
  await writeFile(join(dir, '报告.bin'), bytes);
  const e = engine();
  const cache = attachmentCache(join(dir, 'cache'));
  const a = await uploadAttachment(e.client, world, { path: join(dir, '报告.bin') }, cache) as unknown as { name: string; byteLength: number; asset: { version: { digest: string } } };
  expect(e.commands.map((c) => c.params['offset'])).toEqual([0, 256 * 1024, 512 * 1024]);
  expect(new Set(e.commands.map((c) => c.params['uploadId'])).size).toBe(1);
  expect(e.commands.every((c) => c.method === 'artifacts.upload' && c.params['digest'] === sha(bytes) && c.params['byteLength'] === bytes.byteLength)).toBe(true);
  expect(e.commands[0]!.target).toEqual(world);
  expect(a).toMatchObject({ name: '报告.bin', byteLength: bytes.byteLength, asset: { version: { digest: sha(bytes) } } });
  // Compared by digest: toEqual walks 600 KB one byte at a time.
  const kept = await cache.get(sha(bytes), bytes.byteLength);
  expect(kept && sha(kept)).toBe(sha(bytes));
  expect((await stat(join(dir, 'cache'))).mode & 0o777).toBe(0o700);
  // An empty file is one empty piece.
  const empty = engine();
  await uploadAttachment(empty.client, world, { bytes: new ArrayBuffer(0), name: 'empty.txt' }, cache);
  expect(empty.commands.map((c) => [c.params['offset'], c.params['bytesBase64']])).toEqual([[0, '']]);
});

it('reports the engine refusal instead of an attachment, and refuses folders before asking it', async () => {
  const dir = await scratch();
  const e = engine({ code: 'INVALID_ARGUMENT', location: 'params.mediaType' });
  await expect(uploadAttachment(e.client, world, { bytes: png, name: 'a.png' }, attachmentCache(dir)))
    .rejects.toMatchObject({ error: { code: 'INVALID_ARGUMENT', location: 'params.mediaType' } });
  const quiet = engine();
  await expect(uploadAttachment(quiet.client, world, { path: dir }, attachmentCache(dir))).rejects.toMatchObject({ error: { location: 'desktop.attachment.path' } });
  expect(quiet.commands).toHaveLength(0);
});

it('reads an attachment back in ranges, checks its digest, and shows only real pictures', async () => {
  const dir = await scratch();
  const e = engine();
  const a = await uploadAttachment(e.client, world, { bytes: png, name: 'shot.png' }, attachmentCache(join(dir, 'unused')));
  const cache = attachmentCache(join(dir, 'cache'));
  expect(new Uint8Array(await attachmentBytes(e.client, world, a, cache))).toEqual(png);
  expect(await attachmentPreview(e.client, world, a, cache)).toBe(`data:image/png;base64,${Buffer.from(png).toString('base64')}`);
  // Not a picture: no preview. Wrong digest: refused.
  expect(await attachmentPreview(e.client, world, { ...(a as object), mediaType: 'application/pdf' } as never, cache)).toBeUndefined();
  const wrong = { ...(a as object), asset: { ...(a as { asset: object }).asset, version: { ...(a as { asset: { version: object } }).asset.version, digest: sha(new Uint8Array(1)) } } };
  await expect(attachmentBytes(e.client, world, wrong as never, attachmentCache(join(dir, 'other')))).rejects.toMatchObject({ error: { location: 'desktop.attachment.digest' } });
});

it('answers upload, preview and open from the main process; upload never rejects, open gives a read-only copy', async () => {
  const dir = await scratch();
  const e = engine();
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  mountFiles({ handle: (channel: string, run: unknown) => { handlers.set(channel, run as never); }, client: async () => e.client as never } as never, dir);
  const sent = await handlers.get(fileChannels.upload)!({}, world, { bytes: png, name: 'a/b.png' }) as { ok: boolean; value: { name: string } };
  expect(sent).toMatchObject({ ok: true, value: { name: 'a_b.png' } });
  expect(await handlers.get(fileChannels.upload)!({}, { worldId: 'w' }, { bytes: png, name: 'a.png' })).toMatchObject({ ok: false, error: { code: 'INVALID_ARGUMENT', location: 'desktop.attachment.world' } });
  expect(await handlers.get(fileChannels.preview)!({}, world, sent.value)).toMatch(/^data:image\/png;base64,/);
  expect(await handlers.get(fileChannels.open)!({}, world, sent.value)).toBe(true);
  const opened = openPath.mock.calls[0]![0] as string;
  expect(opened).toBe(join(dir, 'opened', sha(png), 'a_b.png'));
  expect(new Uint8Array(await readFile(opened))).toEqual(png);
  expect((await stat(opened)).mode & 0o777).toBe(0o400);
  const broken = engine({ code: 'ACCESS_DENIED', location: 'caller' });
  mountFiles({ handle: (channel: string, run: unknown) => { handlers.set(channel, run as never); }, client: async () => broken.client as never } as never, dir);
  expect(await handlers.get(fileChannels.upload)!({}, world, { bytes: png, name: 'a.png' })).toMatchObject({ ok: false, error: { code: 'ACCESS_DENIED' } });
});

it('revalidates attachment contents and scope before reusing an upload receipt', async () => {
  const dir = await scratch();
  const e = engine();
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  mountFiles({ handle: (channel: string, run: unknown) => { handlers.set(channel, run as never); }, client: async () => e.client as never } as never, dir);
  const source = { path: join(dir, 'note.txt') };
  await writeFile(source.path, 'aaa');
  const sent = await uploadAttachment(e.client, world, source, attachmentCache(join(dir, 'cache')));
  const matches = handlers.get(fileChannels.matchesUpload)!;
  expect(await matches({}, world, source, sent)).toBe(true);
  expect(await matches({}, { ...world, instanceId: 'other' }, source, sent)).toBe(false);
  expect(await matches({}, { ...world, worldId: 'other' }, source, sent)).toBe(false);
  expect(await matches({}, world, { ...source, name: 'renamed.txt' }, sent)).toBe(false);
  await writeFile(source.path, 'bbb');
  expect(await matches({}, world, source, sent)).toBe(false);
  expect(e.commands).toHaveLength(1);
});

it('asks the main process over the file channels and never throws when a file has no path', async () => {
  const invoke = vi.fn(async () => undefined);
  const api = createFileApi({ invoke } as never, () => { throw new Error('not a file'); });
  expect(api.pathOf(new File(['x'], 'a.png'))).toBe('');
  const a = attachment(png);
  await api.upload(world, { path: '/a.png' });
  await api.matchesUpload(world, { path: '/a.png' }, a);
  await api.preview(world, a);
  await api.open(world, a);
  expect(invoke.mock.calls).toEqual([[fileChannels.upload, world, { path: '/a.png' }], [fileChannels.matchesUpload, world, { path: '/a.png' }, a],
    [fileChannels.preview, world, a], [fileChannels.open, world, a]]);
});

const transfer = (files: File[], text = '') => ({ files, types: files.length ? ['Files'] : ['text/plain'], getData: (t: string) => (t === 'text/plain' ? text : '') }) as unknown as DataTransfer;
const desk = (paths: Record<string, string> = {}, more: Partial<FileApi> = {}) => {
  const uploads: unknown[] = [];
  const api: Partial<FileApi> = {
    pathOf: (file) => paths[file.name] ?? '',
    upload: async (_, source) => {
      uploads.push(source);
      return { ok: true, value: attachment(png, 'image/png', (source as { name?: string }).name ?? 'x') };
    },
    ...more,
  };
  vi.stubGlobal('window', { rawdeskFiles: api });
  vi.stubGlobal('URL', { createObjectURL: () => 'blob:local', revokeObjectURL: vi.fn() });
  return uploads;
};

it('puts a pasted screenshot in the tray with a local preview, and files from disk by their path', () => {
  desk({ 'report.pdf': '/Users/me/report.pdf', 'shot.png': '/Users/me/shot.png' });
  const [shot] = takeFiles(transfer([new File([png], 'image.png', { type: 'image/png' })]), 'paste')!;
  expect(shot).toMatchObject({ name: 'image.png', mediaType: 'image/png', byteLength: png.byteLength, local: 'blob:local' });
  expect(shot!.file).toBeInstanceOf(File);
  expect(shot!.path).toBeUndefined();
  const files = [new File(['%PDF'], 'report.pdf', { type: 'application/pdf' }), new File([png], 'shot.png', { type: 'image/png' }),
    new File([png], 'from-page.png', { type: 'image/png' }), new File(['x'], 'note.txt', { type: 'text/plain' })];
  const taken = takeFiles(transfer(files, 'report.pdf'), 'paste')!;
  expect(taken.map((f) => [f.name, f.path ?? null, !!f.file])).toEqual([
    ['report.pdf', '/Users/me/report.pdf', false], ['shot.png', '/Users/me/shot.png', false], ['from-page.png', null, true]]);
  expect(takeFiles(transfer(files), 'drop')).toHaveLength(3);
  expect(new Set(taken.map((f) => f.id)).size).toBe(3);
});

it('leaves ordinary text pastes alone, and does nothing without a preload that uploads', () => {
  desk();
  // Copying cells from a spreadsheet puts text and a picture of them on the clipboard: the text wins.
  expect(takeFiles(transfer([new File([png], 'image.png', { type: 'image/png' })], 'A1\tB1'), 'paste')).toBeUndefined();
  expect(takeFiles(transfer([], 'plain text'), 'paste')).toBeUndefined();
  expect(takeFiles(transfer([new File(['x'], 'note.txt', { type: 'text/plain' })]), 'drop')).toBeUndefined();
  expect(takeFiles(null, 'paste')).toBeUndefined();
  vi.stubGlobal('window', {});
  expect(takeFiles(transfer([new File([png], 'image.png', { type: 'image/png' })]), 'paste')).toBeUndefined();
  // A refreshed page over an older preload that cannot upload: paste as usual.
  vi.stubGlobal('window', { rawdeskFiles: { pick: async () => [], pathOf: () => '' } });
  expect(takeFiles(transfer([new File([png], 'image.png', { type: 'image/png' })]), 'paste')).toBeUndefined();
});

it('uploads the tray in order, and stops at the first file that cannot go, naming it', async () => {
  const uploads = desk({ 'report.pdf': '/Users/me/report.pdf' });
  const tray = takeFiles(transfer([new File(['%PDF'], 'report.pdf', { type: 'application/pdf' }), new File([png], 'image.png', { type: 'image/png' })]), 'drop')!;
  const sent = await uploadPending(world, tray);
  expect(sent).toMatchObject({ ok: true, value: [{ name: 'report.pdf' }, { name: 'image.png' }] });
  expect(uploads[0]).toEqual({ path: '/Users/me/report.pdf', name: 'report.pdf', mediaType: 'application/pdf' });
  expect(new Uint8Array((uploads[1] as { bytes: ArrayBuffer }).bytes)).toEqual(png);
  let calls = 0;
  desk({ 'report.pdf': '/Users/me/report.pdf' }, { upload: async () => (++calls === 1
    ? { ok: false, error: { code: 'INVALID_ARGUMENT', location: 'params.mediaType', retry: 'correctInput', correlationId: 'c' } }
    : { ok: true, value: attachment(png) }) });
  expect(await uploadPending(world, tray)).toMatchObject({ ok: false, name: 'report.pdf', error: { location: 'params.mediaType' } });
  expect(calls).toBe(1);
});

it('keeps the tray preview as the sent picture, and asks the main process for pictures it has not seen', async () => {
  const preview = vi.fn(async () => 'data:image/png;base64,AAAA');
  desk({}, { preview });
  const bytes = Uint8Array.from([...png, 9]);
  const [shot] = takeFiles(transfer([new File([bytes], 'image.png', { type: 'image/png' })]), 'paste')!;
  adoptPreviews([shot!], [attachment(bytes)]);
  await expect(previewAttachment(attachment(bytes))).resolves.toBe('blob:local');
  const other = Uint8Array.from([...png, 7]);
  await expect(previewAttachment(attachment(other))).resolves.toBe('data:image/png;base64,AAAA');
  await expect(previewAttachment(attachment(other))).resolves.toBe('data:image/png;base64,AAAA');
  expect(preview).toHaveBeenCalledTimes(1);
  expect(await previewAttachment(attachment(other, 'application/pdf', 'a.pdf'))).toBeUndefined();
  expect(typeof usePicture).toBe('function');
});

it('writes sizes the way people read them', () => {
  expect([sizeText(undefined), sizeText(512), sizeText(1536), sizeText(200 * 1024), sizeText(3.5 * 1024 * 1024)]).toEqual(['', '512 B', '1.5 KB', '200 KB', '3.5 MB']);
});
