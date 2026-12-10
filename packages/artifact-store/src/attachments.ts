import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { UploadAttachmentParams } from '@rawdesk/contracts/devices';

// Files the owner attaches to a message. Pieces arrive in order into uploads/, and the finished file is
// kept once per content under attachments/<sha256>. Reads go through artifacts.read like every other asset.
export const attachmentPieceLimit = 256 * 1024;
export const attachmentByteLimit = 50 * 1024 * 1024;
const staleUploadMs = 24 * 60 * 60_000;

// These are shown inline and handed to vendors as images, so the bytes must really be that format.
const imageFormats: Record<string, (head: Buffer) => boolean> = {
  'image/png': head => head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  'image/jpeg': head => head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff,
  'image/gif': head => ['GIF87a', 'GIF89a'].includes(head.toString('latin1', 0, 6)),
  'image/webp': head => head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP',
};

export const attachmentArtifactId = (digest: string) => 'attachment/' + digest;
export const attachmentDigest = (artifactId: string) => /^attachment\/([a-f0-9]{64})$/.exec(artifactId)?.[1];
export const attachmentContentRef = (digest: string) => 'attachments/' + digest;

function invalid(field: string): never {
  throw Object.assign(new Error('Invalid attachment upload'), {
    code: 'INVALID_ARGUMENT', location: 'params.' + field, retry: 'correctInput',
  });
}

type Meta = Pick<UploadAttachmentParams, 'mediaType' | 'byteLength' | 'digest'>;
export type UploadProgress = { received: number; complete: boolean };

async function size(path: string) {
  try { return (await stat(path)).size; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
}

async function digestOf(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function readRange(path: string, offset: number, length: number) {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, offset);
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function syncDirectory(path: string) {
  // The portable Node file handle API cannot flush directories on Windows.
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

export function messageAttachments(worldDirectory: string) {
  const artifacts = join(worldDirectory, 'artifacts');
  const kept = join(artifacts, 'attachments');
  const uploads = join(artifacts, 'uploads');
  const queues = new Map<string, Promise<unknown>>();

  async function dropStale(now: number) {
    const entries = await readdir(uploads).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [] as string[];
      throw error;
    });
    for (const name of entries) {
      const path = join(uploads, name);
      const at = await stat(path).then(s => s.mtimeMs, (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return now;
        throw error;
      });
      if (now - at > staleUploadMs) await rm(path, { force: true });
    }
  }

  async function finish(part: string, meta: string, p: Meta) {
    const head = await readRange(part, 0, 16);
    const format = imageFormats[p.mediaType];
    if (await digestOf(part) !== p.digest) {
      await Promise.all([rm(part, { force: true }), rm(meta, { force: true })]);
      invalid('digest');
    }
    if (format && !format(head)) {
      await Promise.all([rm(part, { force: true }), rm(meta, { force: true })]);
      invalid('mediaType');
    }
    const handle = await open(part, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
    await mkdir(kept, { recursive: true, mode: 0o700 });
    if (await size(join(kept, p.digest)) === p.byteLength) await rm(part, { force: true });
    else await rename(part, join(kept, p.digest));
    await rm(meta, { force: true });
    for (const path of [kept, uploads, artifacts]) await syncDirectory(path);
  }

  async function put(p: UploadAttachmentParams): Promise<UploadProgress> {
    if (!Number.isSafeInteger(p.byteLength) || p.byteLength < 0 || p.byteLength > attachmentByteLimit) invalid('byteLength');
    const bytes = Buffer.from(p.bytesBase64, 'base64');
    if (bytes.toString('base64') !== p.bytesBase64) invalid('bytesBase64');
    if (bytes.length > attachmentPieceLimit || (!bytes.length && p.byteLength > 0)) invalid('bytesBase64');
    if (!Number.isSafeInteger(p.offset) || p.offset < 0 || p.offset + bytes.length > p.byteLength) invalid('offset');
    // The same content uploaded again (or a retried last piece) is already here.
    const existingFile = join(kept, p.digest);
    if (await size(existingFile) === p.byteLength) {
      const format = imageFormats[p.mediaType];
      if (format && !format(await readRange(existingFile, 0, 16))) invalid('mediaType');
      return { received: p.byteLength, complete: true };
    }

    const name = createHash('sha256').update(p.uploadId).digest('hex');
    const part = join(uploads, name + '.part');
    const meta = join(uploads, name + '.json');
    const wanted: Meta = { mediaType: p.mediaType, byteLength: p.byteLength, digest: p.digest };
    const existing = await readFile(meta, 'utf8').then(text => JSON.parse(text) as Meta, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (existing && (existing.mediaType !== wanted.mediaType || existing.byteLength !== wanted.byteLength || existing.digest !== wanted.digest)) {
      invalid('uploadId');
    }
    if (!existing) {
      if (p.offset !== 0) invalid('offset');
      await mkdir(uploads, { recursive: true, mode: 0o700 });
      await dropStale(Date.now());
      await writeFile(meta, JSON.stringify(wanted), { mode: 0o600 });
    }
    const have = (await size(part)) ?? 0;
    if (bytes.length && p.offset + bytes.length <= have) {
      // A retried piece must match what was kept.
      if (!(await readRange(part, p.offset, bytes.length)).equals(bytes)) invalid('offset');
    } else if (p.offset === have) {
      const handle = await open(part, 'a', 0o600);
      try { await handle.write(bytes); } finally { await handle.close(); }
    } else invalid('offset');
    const received = Math.max(have, p.offset + bytes.length);
    if (received < p.byteLength) return { received, complete: false };
    await finish(part, meta, wanted);
    return { received, complete: true };
  }

  return {
    /** Path relative to the world's artifacts directory, as artifacts.read expects. */
    contentRef: attachmentContentRef,
    /** One piece at a time per upload; pieces of different uploads may interleave. */
    write(p: UploadAttachmentParams): Promise<UploadProgress> {
      const previous = queues.get(p.uploadId) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(() => put(p));
      queues.set(p.uploadId, next);
      return next.finally(() => { if (queues.get(p.uploadId) === next) queues.delete(p.uploadId); });
    },
  };
}
