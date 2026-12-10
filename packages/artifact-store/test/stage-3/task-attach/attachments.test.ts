import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { attachmentByteLimit, attachmentDigest, messageAttachments } from '../../../src/attachments.js';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
const world = () => { const dir = mkdtempSync(join(tmpdir(), 'rd attachments ')); dirs.push(dir); return dir; };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const piece = 256 * 1024;
const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(piece + 100, 3)]);
const upload = (bytes: Buffer, offset: number, fields: Record<string, unknown> = {}) => ({
  uploadId: 'u1', name: 'a.png', mediaType: 'image/png', byteLength: bytes.length, digest: sha(bytes), offset,
  bytesBase64: bytes.subarray(offset, offset + piece).toString('base64'), ...fields,
});
const rejects = (field: string) => expect.objectContaining({ code: 'INVALID_ARGUMENT', location: 'params.' + field });

it('takes pieces in order, accepts a retried piece unchanged and keeps the finished file once by its digest', async () => {
  const dir = world();
  const store = messageAttachments(dir);
  expect(await store.write(upload(png, 0))).toEqual({ received: piece, complete: false });
  expect(await store.write(upload(png, 0))).toEqual({ received: piece, complete: false });
  expect(await store.write(upload(png, piece))).toEqual({ received: png.length, complete: true });
  const kept = join(dir, 'artifacts', store.contentRef(sha(png)));
  expect(readFileSync(kept).equals(png)).toBe(true);
  expect(readdirSync(join(dir, 'artifacts', 'uploads'))).toEqual([]);
  expect(statSync(join(dir, 'artifacts', 'attachments')).mode & 0o777).toBe(0o700);
  // The retried last piece and a new upload of the same content find it kept.
  expect(await store.write(upload(png, piece))).toEqual({ received: png.length, complete: true });
  expect(await store.write(upload(png, 0, { uploadId: 'u2' }))).toEqual({ received: png.length, complete: true });
  // Concurrent calls for one upload still run in order.
  const other = Buffer.concat([png, Buffer.from('x')]);
  const both = await Promise.all([store.write(upload(other, 0, { uploadId: 'u3' })), store.write(upload(other, piece, { uploadId: 'u3' }))]);
  expect(both.at(-1)).toEqual({ received: other.length, complete: true });
  expect(attachmentDigest('attachment/' + sha(png))).toBe(sha(png));
  expect(attachmentDigest('delivery/' + sha(png))).toBeUndefined();
});

it('keeps an empty file and refuses gaps, changed retries, junk and size or upload mismatches', async () => {
  const store = messageAttachments(world());
  const empty = Buffer.alloc(0);
  expect(await store.write({ ...upload(empty, 0, { mediaType: 'text/plain' }), uploadId: 'empty' })).toEqual({ received: 0, complete: true });
  await expect(store.write(upload(png, piece))).rejects.toEqual(rejects('offset'));
  await store.write(upload(png, 0));
  await expect(store.write({ ...upload(png, 0), bytesBase64: Buffer.alloc(piece, 9).toString('base64') })).rejects.toEqual(rejects('offset'));
  await expect(store.write(upload(png, 0, { digest: 'c'.repeat(64) }))).rejects.toEqual(rejects('uploadId'));
  await expect(store.write(upload(png, piece, { bytesBase64: 'not base64!' }))).rejects.toEqual(rejects('bytesBase64'));
  await expect(store.write(upload(png, 0, { uploadId: 'big', byteLength: attachmentByteLimit + 1 }))).rejects.toEqual(rejects('byteLength'));
  await expect(store.write(upload(png, 0, { uploadId: 'over', bytesBase64: Buffer.alloc(piece + 1).toString('base64') }))).rejects.toEqual(rejects('bytesBase64'));
  await expect(store.write(upload(png, 0, { uploadId: 'past', byteLength: 10 }))).rejects.toEqual(rejects('offset'));
});

it('drops a finished upload whose digest or declared image format does not match the bytes', async () => {
  const dir = world();
  const store = messageAttachments(dir);
  const text = Buffer.from('plain words');
  await expect(store.write({ ...upload(text, 0), uploadId: 'liar' })).rejects.toEqual(rejects('mediaType'));
  await expect(store.write({ ...upload(text, 0, { mediaType: 'text/plain' }), uploadId: 'wrong', digest: sha(png) })).rejects.toEqual(rejects('digest'));
  expect(readdirSync(join(dir, 'artifacts', 'uploads'))).toEqual([]);
  expect(existsSync(join(dir, 'artifacts', 'attachments', sha(text)))).toBe(false);
  // Other types are kept as declared; the image types are only the ones shown inline.
  expect(await store.write({ ...upload(text, 0, { mediaType: 'application/pdf' }), uploadId: 'doc' })).toEqual({ received: text.length, complete: true });
  // Already-stored non-image content cannot be re-uploaded under a spoofed inline image mediaType.
  await expect(store.write({ ...upload(text, 0, { mediaType: 'image/png' }), uploadId: 'spoof-kept' })).rejects.toEqual(rejects('mediaType'));
  // Empty file kept as text/plain cannot be claimed as an image later either.
  const empty = Buffer.alloc(0);
  expect(await store.write({ ...upload(empty, 0, { mediaType: 'text/plain' }), uploadId: 'empty-txt' })).toEqual({ received: 0, complete: true });
  await expect(store.write({ ...upload(empty, 0, { mediaType: 'image/webp' }), uploadId: 'empty-webp' })).rejects.toEqual(rejects('mediaType'));
  // Corrupted upload metadata JSON is surfaced instead of swallowed as ENOENT.
  await store.write(upload(png, 0, { uploadId: 'corrupt-meta' }));
  const uploads = join(dir, 'artifacts', 'uploads');
  const metaName = readdirSync(uploads).find(n => n.endsWith('.json'))!;
  writeFileSync(join(uploads, metaName), '{not json');
  await expect(store.write(upload(png, 0, { uploadId: 'corrupt-meta' }))).rejects.toThrow(SyntaxError);
});

it('clears uploads abandoned for a day when a new one starts', async () => {
  const dir = world();
  const store = messageAttachments(dir);
  await store.write(upload(png, 0, { uploadId: 'abandoned' }));
  const uploads = join(dir, 'artifacts', 'uploads');
  const old = (Date.now() - 25 * 60 * 60_000) / 1000;
  for (const name of readdirSync(uploads)) utimesSync(join(uploads, name), old, old);
  writeFileSync(join(uploads, 'fresh.part'), 'x');
  await store.write(upload(png, 0, { uploadId: 'new' }));
  expect(readdirSync(uploads).sort()).toHaveLength(3);
  expect(readdirSync(uploads).filter(name => name !== 'fresh.part').every(name =>
    statSync(join(uploads, name)).mtimeMs > Date.now() - 60_000)).toBe(true);
});
