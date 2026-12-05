import { canonicalJson } from '@rawdesk/contracts/base';
import type { ChunkProgress, ChunkTransferRef, ChunkWriteHeader } from '@rawdesk/contracts/devices';
import type { ChunkManifest, ChunkRef } from '@rawdesk/contracts/work';

// Bound by the caller to the authenticated chunks channel. A write resolves
// only on the receiver's durable block acknowledgement.
export interface ChunkChannel {
  open(manifest: ChunkManifest, signal?: AbortSignal): Promise<ChunkProgress>;
  write(header: ChunkWriteHeader, bytes: Uint8Array, signal?: AbortSignal): Promise<void>;
  finish(transfer: ChunkTransferRef, signal?: AbortSignal): Promise<ChunkProgress>;
}

export class ChunkSendError extends Error {
  constructor(cause: unknown, readonly lastConfirmed?: ChunkProgress) {
    super('Chunk transfer interrupted', { cause });
  }
}

function checkProgress(manifest: ChunkManifest, progress: ChunkProgress) {
  const blocks = new Map(manifest.chunks.map(block => [block.offset, block]));
  if (progress.uploadId !== manifest.uploadId || canonicalJson(progress.asset) !== canonicalJson(manifest.asset) ||
      (progress.ready && (progress.missing.length > 0 || !progress.readableAs))) {
    throw new Error('Chunk progress belongs to a different transfer or state');
  }
  for (const block of [...progress.received, ...progress.missing]) {
    const expected = blocks.get(block.offset);
    if (!expected || block.length !== expected.length || block.digest !== expected.digest) {
      throw new Error('Chunk progress contains an unexpected block');
    }
    blocks.delete(block.offset);
  }
  if (blocks.size) throw new Error('Chunk progress does not cover the manifest');
  return progress;
}

export async function sendMissingChunks(
  channel: ChunkChannel,
  manifest: ChunkManifest,
  read: (chunk: ChunkRef, signal?: AbortSignal) => Promise<Uint8Array>,
  signal?: AbortSignal,
): Promise<ChunkProgress> {
  const { uploadId, asset, byteLength } = manifest;
  const transfer = { uploadId, asset, byteLength };
  let progress: ChunkProgress | undefined;
  let acknowledged = 0;
  try {
    signal?.throwIfAborted();
    progress = checkProgress(manifest, await channel.open(manifest, signal));
    if (progress.ready) return progress;
    for (const chunk of progress.missing) {
      signal?.throwIfAborted();
      const bytes = await read(chunk, signal);
      signal?.throwIfAborted();
      await channel.write({ transfer, chunk }, bytes, signal);
      acknowledged++;
    }
    signal?.throwIfAborted();
    return checkProgress(manifest, await channel.finish(transfer, signal));
  } catch (error) {
    if (!progress) throw new ChunkSendError(error);
    const received = [...progress.received, ...progress.missing.slice(0, acknowledged)]
      .sort((a, b) => a.offset - b.offset);
    throw new ChunkSendError(error, { ...progress, received, missing: progress.missing.slice(acknowledged) });
  }
}
