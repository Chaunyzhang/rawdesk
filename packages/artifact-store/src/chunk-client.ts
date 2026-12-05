import { canonicalJson } from '@rawdesk/contracts/base';
import type { ChunkProgress, ChunkTransferRef, ChunkWriteHeader } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import type { ChunkManifest, ChunkRef } from '@rawdesk/contracts/work';

const validProgress = getValidator('#/definitions/ChunkProgress');

// Structurally compatible with the devices ChunkTransferPort. The bound
// channel may also forward local abort signals to the transport.
export interface ChunkChannel {
  open(manifest: ChunkManifest, signal?: AbortSignal): Promise<ChunkProgress>;
  status(transfer: ChunkTransferRef): Promise<ChunkProgress>;
  write(header: ChunkWriteHeader, bytes: Uint8Array, signal?: AbortSignal): Promise<ChunkProgress>;
  finish(transfer: ChunkTransferRef, signal?: AbortSignal): Promise<ChunkProgress>;
  cancel(transfer: ChunkTransferRef): Promise<ChunkProgress>;
}

export class ChunkSendError extends Error {
  constructor(cause: unknown, readonly lastConfirmed?: ChunkProgress) {
    super('Chunk transfer interrupted', { cause });
  }
}

function checkProgress(manifest: ChunkManifest, reply: unknown): ChunkProgress {
  if (!validProgress(reply)) throw new Error('Invalid chunk progress');
  const progress = reply as ChunkProgress;
  const blocks = new Map(manifest.chunks.map(block => [block.offset, block]));
  if (progress.uploadId !== manifest.uploadId || canonicalJson(progress.asset) !== canonicalJson(manifest.asset) ||
      (progress.ready && progress.readableAs?.version.digest !== manifest.asset.version.digest)) {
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

function reportedProgress(manifest: ChunkManifest, error: unknown) {
  if (typeof error !== 'object' || error === null || !('progress' in error) || error.progress === undefined) return;
  try { return checkProgress(manifest, error.progress); }
  catch { return undefined; }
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
  try {
    signal?.throwIfAborted();
    progress = checkProgress(manifest, await channel.open(manifest, signal));
    if (progress.ready) return progress;
    for (const chunk of progress.missing) {
      signal?.throwIfAborted();
      const bytes = await read(chunk, signal);
      signal?.throwIfAborted();
      progress = checkProgress(manifest, await channel.write({ transfer, chunk }, bytes, signal));
      if (!progress.received.some(block => block.offset === chunk.offset)) {
        throw new ChunkSendError(new Error('Receiver did not confirm the written chunk'), progress);
      }
    }
    signal?.throwIfAborted();
    const finished = checkProgress(manifest, await channel.finish(transfer, signal));
    if (!finished.ready) throw new ChunkSendError(new Error('Receiver did not publish the upload'), finished);
    return finished;
  } catch (error) {
    if (error instanceof ChunkSendError) throw error;
    throw new ChunkSendError(error, reportedProgress(manifest, error) ?? progress);
  }
}
