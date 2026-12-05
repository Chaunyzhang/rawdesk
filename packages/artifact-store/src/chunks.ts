import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ChunkProgress, ChunkTransferRef } from '@rawdesk/contracts/devices';
import { getValidator as deviceValidator } from '@rawdesk/contracts/devices/validate';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';
import type { ChunkChannel } from './chunk-client.js';

const validManifest = workValidator('#/definitions/ChunkManifest');
const validTransfer = deviceValidator('#/definitions/ChunkTransferRef');
const validHeader = deviceValidator('#/definitions/ChunkWriteHeader');
const pending = new Map<string, Promise<unknown>>();

// One holder owns the managed root. Serialize operations for the same upload
// even if a new channel binds to the holder while an operation is in flight.
function inUpload<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const result = (pending.get(directory) ?? Promise.resolve()).then(run, run);
  pending.set(directory, result);
  return result.finally(() => {
    if (pending.get(directory) === result) pending.delete(directory);
  });
}

function digest(bytes: string | Uint8Array) {
  return createHash('sha256').update(bytes).digest('hex');
}

export class ChunkReceiveError extends Error {
  readonly retry: 'correctInput' | 'reconcileFirst';

  constructor(readonly code: 'INVALID_ARGUMENT' | 'WRITE_CONFLICT', readonly location: string,
    readonly progress?: ChunkProgress) {
    super(location);
    this.retry = code === 'INVALID_ARGUMENT' ? 'correctInput' : 'reconcileFirst';
  }
}

async function ifPresent<T>(read: Promise<T>): Promise<T | undefined> {
  try { return await read; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export interface ChunkDurability {
  syncDirectory(directory: string): Promise<void>;
  rename(temporary: string, destination: string): Promise<void>;
}

async function syncPath(path: string, flags: 'r' | 'r+') {
  const handle = await open(path, flags);
  try { await handle.sync(); } finally { await handle.close(); }
}

const posixDurability: ChunkDurability = {
  rename,
  syncDirectory: directory => syncPath(directory, 'r'),
};

const windowsDurability: ChunkDurability = {
  // Node/libuv renames on the same volume via MoveFileExW. Flush the named
  // file via FlushFileBuffers after rename. Directory handles cannot use the
  // POSIX open-and-sync sequence here.
  async rename(temporary, destination) {
    await rename(temporary, destination);
    try { await syncPath(destination, 'r+'); }
    catch (error) {
      await rm(destination, { force: true });
      throw error;
    }
  },
  async syncDirectory() {},
};

async function writeTemporary(path: string, bytes: string | Uint8Array | AsyncIterable<Uint8Array>) {
  const fd = await open(path, 'wx', 0o600);
  try {
    if (typeof bytes === 'string' || bytes instanceof Uint8Array) await fd.writeFile(bytes);
    else for await (const chunk of bytes) await fd.writeFile(chunk);
    await fd.sync();
  } finally { await fd.close(); }
}

function paths(root: string, { uploadId, asset }: ChunkTransferRef) {
  const job = 'upload-' + digest(canonicalJson([asset.scope, uploadId]));
  const directory = join(root, job);
  const contentRef = join(job, asset.version.digest);
  const content = join(root, contentRef);
  return { directory, manifest: join(directory, 'manifest.json'), blocks: join(directory, 'blocks'),
    contentRef, content, temporary: content + '.tmp' };
}

type UploadPaths = ReturnType<typeof paths>;

function blockProgress({ uploadId, asset, chunks }: ChunkManifest, present?: Set<string>): ChunkProgress {
  const received: ChunkProgress['received'] = [];
  const missing: ChunkProgress['missing'] = [];
  for (const block of chunks) (present?.has(String(block.offset)) ? received : missing).push(block);
  return { uploadId, asset, received, missing, ready: false };
}

function completeProgress({ uploadId, asset, chunks }: ChunkManifest): ChunkProgress {
  return { uploadId, asset, received: chunks, missing: [], ready: true, readableAs: asset };
}

async function readable(job: UploadPaths, length: number) {
  const handle = await ifPresent(open(job.content, 'r'));
  if (!handle) return false;
  try {
    const file = await handle.stat();
    if (!file.isFile() || file.size !== length) throw new Error('Invalid published chunk content');
    return true;
  } finally { await handle.close(); }
}

async function progress(job: UploadPaths, manifest: ChunkManifest): Promise<ChunkProgress> {
  if (await readable(job, manifest.byteLength)) return completeProgress(manifest);
  return blockProgress(manifest, new Set(await ifPresent(readdir(job.blocks))));
}

async function* stagedBytes(job: UploadPaths, manifest: ChunkManifest, signal?: AbortSignal) {
  for (const block of manifest.chunks) {
    signal?.throwIfAborted();
    yield* createReadStream(join(job.blocks, String(block.offset)), { signal });
  }
}

export type PublishedChunkContent = {
  asset: ChunkManifest['asset'];
  byteLength: number;
  contentRef: string;
};

export interface ChunkReceiver extends ChunkChannel {
  published(transfer: ChunkTransferRef): Promise<PublishedChunkContent | undefined>;
  discard(transfer: ChunkTransferRef): Promise<ChunkProgress>;
}

// The adapter checks the caller's identity and grant before invoking this port.
// root is an existing, private directory for this holder's received content.
export function createChunkReceiver(root: string, durability?: ChunkDurability): ChunkReceiver {
  const disk = durability ?? (process.platform === 'win32' ? windowsDurability : posixDurability);
  root = resolve(root);

  async function publish(temporary: string, path: string, parent: string) {
    await disk.rename(temporary, path);
    try { await disk.syncDirectory(parent); }
    catch (error) {
      await rm(path, { force: true });
      throw error;
    }
  }

  async function storeFile(path: string, parent: string, bytes: string | Uint8Array) {
    const temporary = path + '.tmp';
    await rm(temporary, { force: true });
    try {
      await writeTemporary(temporary, bytes);
      await publish(temporary, path, parent);
    } finally { await rm(temporary, { force: true }); }
  }

  function withTransfer<T>(transfer: ChunkTransferRef, run: (job: UploadPaths, manifest: ChunkManifest) => Promise<T>) {
    if (!validTransfer(transfer)) throw new ChunkReceiveError('INVALID_ARGUMENT', 'transfer');
    const expected = canonicalJson(transfer);
    const job = paths(root, transfer);
    return inUpload(job.directory, async () => {
      const encoded = await ifPresent(readFile(job.manifest, 'utf8'));
      if (encoded === undefined) throw new ChunkReceiveError('WRITE_CONFLICT', 'transfer');
      const manifest = JSON.parse(encoded) as ChunkManifest;
      const { uploadId, asset, byteLength } = manifest;
      if (canonicalJson({ uploadId, asset, byteLength }) !== expected) {
        throw new ChunkReceiveError('WRITE_CONFLICT', 'transfer');
      }
      return run(job, manifest);
    });
  }

  async function status(transfer: ChunkTransferRef) {
    return withTransfer(transfer, progress);
  }

  return {
    async open(input, signal) {
      if (!validManifest(input)) throw new ChunkReceiveError('INVALID_ARGUMENT', 'transfer');
      let end = 0;
      for (const block of input.chunks) {
        if (block.offset !== end || block.length > input.byteLength - end) {
          throw new ChunkReceiveError('INVALID_ARGUMENT', 'transfer.chunks');
        }
        end += block.length;
      }
      if (end !== input.byteLength) throw new ChunkReceiveError('INVALID_ARGUMENT', 'transfer.byteLength');

      const encoded = canonicalJson(input);
      const manifest = JSON.parse(encoded) as ChunkManifest;
      const job = paths(root, manifest);
      return inUpload(job.directory, async () => {
        signal?.throwIfAborted();
        const existing = await ifPresent(readFile(job.manifest, 'utf8'));
        if (existing === undefined) {
          await mkdir(job.directory, { recursive: true, mode: 0o700 });
          await disk.syncDirectory(root);
          await storeFile(job.manifest, job.directory, encoded);
        } else if (existing !== encoded) {
          throw new ChunkReceiveError('WRITE_CONFLICT', 'transfer');
        }
        await rm(job.manifest + '.tmp', { force: true });
        await rm(job.temporary, { force: true });
        const entries = await ifPresent(readdir(job.blocks));
        if (await readable(job, manifest.byteLength)) {
          await rm(job.blocks, { recursive: true, force: true });
          return completeProgress(manifest);
        }
        for (const entry of entries ?? []) {
          if (/^\d+\.tmp$/.test(entry)) await rm(join(job.blocks, entry), { force: true });
        }
        return blockProgress(manifest, new Set(entries));
      });
    },
    status,
    async write(header, bytes, signal) {
      if (!validHeader(header)) throw new ChunkReceiveError('INVALID_ARGUMENT', 'chunk');
      const { offset, length, digest: expected } = header.chunk;
      const payload = Buffer.from(bytes);
      return withTransfer(header.transfer, async (job, manifest) => {
        signal?.throwIfAborted();
        const block = manifest.chunks.find(candidate => candidate.offset === offset);
        if (!block || block.length !== length || block.digest !== expected ||
            payload.byteLength !== length || digest(payload) !== expected) {
          throw new ChunkReceiveError('INVALID_ARGUMENT', 'chunk', await progress(job, manifest));
        }
        if (await readable(job, manifest.byteLength)) return completeProgress(manifest);
        const entries = await ifPresent(readdir(job.blocks));
        const present = new Set(entries);
        const name = String(offset);
        if (present.has(name)) return blockProgress(manifest, present);
        if (!entries) {
          await mkdir(job.blocks, { mode: 0o700 });
          try { await disk.syncDirectory(job.directory); }
          catch (error) { await rmdir(job.blocks); throw error; }
        }
        signal?.throwIfAborted();
        await storeFile(join(job.blocks, name), job.blocks, payload);
        present.add(name);
        return blockProgress(manifest, present);
      });
    },
    async finish(transfer, signal) {
      return withTransfer(transfer, async (job, manifest) => {
        signal?.throwIfAborted();
        await rm(job.temporary, { force: true });
        const current = await progress(job, manifest);
        if (current.missing.length) return current;
        if (!current.ready) {
          try {
            await writeTemporary(job.temporary, stagedBytes(job, manifest, signal));
            const hash = createHash('sha256');
            let length = 0;
            // Read the assembled file independently of reception and assembly.
            for await (const bytes of createReadStream(job.temporary, { signal })) {
              hash.update(bytes);
              length += bytes.length;
            }
            if (length !== manifest.byteLength || hash.digest('hex') !== manifest.asset.version.digest) {
              throw new ChunkReceiveError('WRITE_CONFLICT', 'transfer.digest', current);
            }
            signal?.throwIfAborted();
            await publish(job.temporary, job.content, job.directory);
          } finally { await rm(job.temporary, { force: true }); }
        }
        await rm(job.blocks, { recursive: true, force: true });
        return completeProgress(manifest);
      });
    },
    cancel: status,
    async published(transfer) {
      return withTransfer(transfer, async (job, manifest) => {
        if (await readable(job, manifest.byteLength)) {
          return { asset: manifest.asset, byteLength: manifest.byteLength, contentRef: job.contentRef };
        }
      });
    },
    async discard(transfer) {
      return withTransfer(transfer, async (job, manifest) => {
        await rm(job.temporary, { force: true });
        await rm(job.blocks, { recursive: true, force: true });
        await disk.syncDirectory(job.directory);
        return progress(job, manifest);
      });
    },
  };
}
