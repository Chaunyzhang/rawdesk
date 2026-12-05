import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { ChunkProgress, ChunkTransferRef, ChunkWriteHeader } from '@rawdesk/contracts/devices';
import { getValidator as deviceValidator } from '@rawdesk/contracts/devices/validate';
import type { ChunkManifest } from '@rawdesk/contracts/work';
import { getValidator as workValidator } from '@rawdesk/contracts/work/validate';

const validManifest = workValidator('#/definitions/ChunkManifest');
const validHeader = deviceValidator('#/definitions/ChunkWriteHeader');
const pending = new Map<string, Promise<unknown>>();

// The managed root is owned by one holder process. Serialize local handles
// for the same job, including handles retained across a channel reconnect.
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
  constructor(readonly code: 'INVALID_ARGUMENT' | 'WRITE_CONFLICT', readonly location: string,
    readonly progress?: ChunkProgress) {
    super(location);
  }
}

async function ifPresent<T>(read: Promise<T>): Promise<T | undefined> {
  try { return await read; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export interface ChunkDurability {
  // The holder implements directory persistence using its filesystem's native
  // operation. FileHandle.sync handles the file data before publication.
  syncDirectory(directory: string): Promise<void>;
  rename(temporary: string, destination: string): Promise<void>;
}

const posixDurability: ChunkDurability = {
  rename,
  async syncDirectory(directory) {
    const handle = await open(directory, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  },
};

async function writeTemporary(path: string, bytes: string | Uint8Array | AsyncIterable<Uint8Array>) {
  const fd = await open(path, 'wx', 0o600);
  try {
    if (typeof bytes === 'string' || bytes instanceof Uint8Array) await fd.writeFile(bytes);
    else for await (const chunk of bytes) await fd.writeFile(chunk);
    await fd.sync();
  } finally { await fd.close(); }
}

export type PublishedChunkContent = {
  asset: ChunkManifest['asset'];
  byteLength: number;
  contentRef: string;
};

export interface ChunkUpload {
  // Reconcile after a failed or cancelled call. Cancellation retains durable
  // blocks; discard reclaims staging while keeping the original manifest binding.
  progress(): Promise<ChunkProgress>;
  write(header: ChunkWriteHeader, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  finish(transfer: ChunkTransferRef, signal?: AbortSignal): Promise<ChunkProgress>;
  published(): Promise<PublishedChunkContent | undefined>;
  discard(): Promise<ChunkProgress>;
}

// Called only after the holder has authenticated and authorized the transfer.
// root is an existing, private directory for this holder's received content.
export function createChunkReceiver(root: string, durability?: ChunkDurability) {
  if (!durability && process.platform === 'win32') {
    throw new Error('Windows chunk storage requires the holder durability port');
  }
  const disk = durability ?? posixDurability;
  root = resolve(root);

  return {
    async open(input: ChunkManifest): Promise<ChunkUpload> {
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
      const { uploadId, asset, byteLength, chunks } = JSON.parse(encoded) as ChunkManifest;
      const transfer = canonicalJson({ uploadId, asset, byteLength });
      const job = 'upload-' + digest(canonicalJson([asset.scope, uploadId]));
      const directory = join(root, job);
      const manifestPath = join(directory, 'manifest.json');
      const blocks = join(directory, 'blocks');
      const contentRef = join(job, asset.version.digest);
      const contentPath = join(root, contentRef);
      const byOffset = new Map(chunks.map(block => [block.offset, block]));

      async function publish(path: string, parent: string, bytes: string | Uint8Array) {
        const temporary = path + '.tmp';
        await rm(temporary, { force: true });
        try {
          await writeTemporary(temporary, bytes);
          await disk.rename(temporary, path);
          await disk.syncDirectory(parent);
        } finally { await rm(temporary, { force: true }); }
      }

      await inUpload(directory, async () => {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        await disk.syncDirectory(root);
        const existing = await ifPresent(readFile(manifestPath, 'utf8'));
        if (existing === undefined) await publish(manifestPath, directory, encoded);
        else if (existing !== encoded) throw new ChunkReceiveError('WRITE_CONFLICT', 'transfer');
        await rm(contentPath + '.tmp', { force: true });
        await rm(manifestPath + '.tmp', { force: true });
        if (await ready()) await rm(blocks, { recursive: true, force: true });
        await disk.syncDirectory(directory);
      });

      function checkTransfer(ref: ChunkTransferRef) {
        if (canonicalJson(ref) !== transfer) throw new ChunkReceiveError('WRITE_CONFLICT', 'transfer');
      }

      async function ready() {
        const handle = await ifPresent(open(contentPath, 'r'));
        if (!handle) return false;
        try {
          const file = await handle.stat();
          if (!file.isFile() || file.size !== byteLength) throw new Error('Invalid published chunk content');
        } finally { await handle.close(); }
        await disk.syncDirectory(directory);
        return true;
      }

      async function progress(): Promise<ChunkProgress> {
        if (await ready()) return { uploadId, asset, received: chunks, missing: [], ready: true, readableAs: asset };
        const entries = await ifPresent(readdir(blocks));
        if (entries) await disk.syncDirectory(blocks);
        await disk.syncDirectory(directory);
        const present = new Set(entries);
        const received: ChunkProgress['received'] = [];
        const missing: ChunkProgress['missing'] = [];
        for (const block of chunks) (present.has(String(block.offset)) ? received : missing).push(block);
        return { uploadId, asset, received, missing, ready: false };
      }

      async function* stagedBytes(signal?: AbortSignal) {
        for (const block of chunks) {
          signal?.throwIfAborted();
          yield* createReadStream(join(blocks, String(block.offset)), { signal });
        }
      }

      return {
        progress: () => inUpload(directory, async () => structuredClone(await progress())),
        async write(header, bytes, signal) {
          if (!validHeader(header)) throw new ChunkReceiveError('INVALID_ARGUMENT', 'chunk');
          checkTransfer(header.transfer);
          const { offset, length, digest: expected } = header.chunk;
          const block = byOffset.get(offset);
          const payload = Buffer.from(bytes);
          return inUpload(directory, async () => {
            signal?.throwIfAborted();
            if (!block || block.length !== length || block.digest !== expected ||
                payload.byteLength !== length || digest(payload) !== expected) {
              throw new ChunkReceiveError('INVALID_ARGUMENT', 'chunk', structuredClone(await progress()));
            }
            if (await ready()) return;
            const path = join(blocks, String(offset));
            const existing = await ifPresent(stat(path));
            if (existing) {
              await disk.syncDirectory(blocks);
              await disk.syncDirectory(directory);
              return;
            }
            await mkdir(blocks, { recursive: true, mode: 0o700 });
            await disk.syncDirectory(directory);
            await publish(path, blocks, payload);
          });
        },
        async finish(ref, signal) {
          checkTransfer(ref);
          return inUpload(directory, async () => {
            signal?.throwIfAborted();
            const current = await progress();
            if (current.missing.length) return structuredClone(current);
            if (!current.ready) {
              const temporary = contentPath + '.tmp';
              try {
                await writeTemporary(temporary, stagedBytes(signal));
                const hash = createHash('sha256');
                let length = 0;
                // Read back the assembled file independently of reception and assembly.
                for await (const bytes of createReadStream(temporary, { signal })) {
                  hash.update(bytes);
                  length += bytes.length;
                }
                if (length !== byteLength || hash.digest('hex') !== asset.version.digest) {
                  throw new ChunkReceiveError('WRITE_CONFLICT', 'transfer.digest', structuredClone(current));
                }
                signal?.throwIfAborted();
                await disk.rename(temporary, contentPath);
                await disk.syncDirectory(directory);
              } finally { await rm(temporary, { force: true }); }
            }
            await rm(blocks, { recursive: true, force: true });
            return structuredClone(await progress());
          });
        },
        published: () => inUpload(directory, async () => {
          if (await ready()) return { asset: structuredClone(asset), byteLength, contentRef };
        }),
        discard: () => inUpload(directory, async () => {
          await rm(blocks, { recursive: true, force: true });
          return structuredClone(await progress());
        }),
      };
    },
  };
}
