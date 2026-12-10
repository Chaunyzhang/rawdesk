import { syncDirectory } from '@rawdesk/process-platform/files';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Worker, parentPort, workerData, type WorkerOptions } from 'node:worker_threads';
import { createZstdCompress, crc32 } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type ExecutionScope } from '@rawdesk/contracts/base';
import type { RoundBinding } from '@rawdesk/contracts/round';
import type { FrameHeader, StreamACK, StreamPosition, TreeRef } from '@rawdesk/contracts/tree';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';

export type ArchiveBinding = ExecutionScope & { attemptId: string; tree: TreeRef };

export function archiveBinding(binding: RoundBinding, tree: TreeRef): ArchiveBinding {
  const owner = readExecutionScope(binding.round.role.worldId, binding);
  return { ...owner, attemptId: binding.round.attemptId, tree };
}

type Segment = ArchiveBinding & { stream: StreamPosition['stream']; first: number; last: number };
export type SealedSegment = Segment & { sourceFile: string };
export type ArchivedSegment = Segment & { file: string; bytes: number; sha256: string };

function streamKey(segment: Segment) {
  const { tree, stream } = segment;
  return [tree.launchId, tree.treeId, tree.treeGeneration, stream];
}

// Task-8 records are a 17-byte little-endian header followed by <=64 KiB.
// Validate the actual bytes going into the compressor, including a torn last record.
async function* records(segment: SealedSegment) {
  let pending = Buffer.alloc(0);
  let expected = segment.first;
  for await (const chunk of createReadStream(segment.sourceFile)) {
    pending = Buffer.concat([pending, chunk]);
    while (pending.length >= 17) {
      const sequence = pending.readBigInt64LE(0);
      const length = pending.readUInt32LE(8);
      const flags = pending[12]!;
      if (length > 65536 || flags > 3) throw new Error('Invalid segment record');
      if (pending.length < 17 + length) break;
      const record = pending.subarray(0, 17 + length);
      const continuation = segment.stream === 'mcpRequest' && (flags & 2) !== 0;
      if (expected > segment.last || (sequence !== BigInt(expected) && !(continuation && sequence === 0n)) ||
          record.readUInt32LE(13) !== crc32(record.subarray(17), crc32(record.subarray(0, 13))))
        throw new Error('Segment sequence or checksum mismatch');
      yield record;
      if (!continuation) expected++;
      pending = pending.subarray(record.length);
    }
  }
  if (pending.length || expected !== segment.last + 1) throw new Error('Incomplete sealed segment');
}

async function archive(root: string, input: SealedSegment): Promise<ArchivedSegment> {
  if (!Number.isSafeInteger(input.first) || !Number.isSafeInteger(input.last) || input.first < 1 || input.last < input.first)
    throw new Error('Invalid segment range');
  const directory = input.scope === 'world' ? 'world-' + createHash('sha256').update(input.worldId).digest('hex') :
    createHash('sha256').update(input.scopeId).digest('hex');
  const dir = join(root, directory);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = join(dir, randomUUID() + '.tmp');
  const fd = await open(temp, 'wx', 0o600);
  try {
    const digest = createHash('sha256');
    let bytes = 0;
    try {
      await pipeline(records(input), createZstdCompress(), async chunks => {
        for await (const chunk of chunks) {
          await fd.writeFile(chunk);
          digest.update(chunk);
          bytes += chunk.length;
        }
      });
      await fd.sync();
    } finally { await fd.close(); }
    const sha256 = digest.digest('hex');
    const file = join(directory, sha256 + '.zst');
    try { await link(temp, join(root, file)); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    await syncDirectory(dir);
    await syncDirectory(root);
    const { sourceFile, ...segment } = input;
    return { ...segment, file, bytes, sha256 };
  } finally { await unlink(temp); }
}

if (parentPort && workerData?.rawDeskArchiveRoot) {
  const port = parentPort;
  port.on('message', async (segment: SealedSegment) => {
    try { port.postMessage({ segment: await archive(workerData.rawDeskArchiveRoot, segment) }); }
    catch (error) { port.postMessage({ error }); }
  });
}

export function readArchiveAttempt(tx: WriteTransaction, binding: ArchiveBinding) {
  const attempt = tx.readRow({ domain: 'occupancy.attempt', id: binding.attemptId })?.value;
  const worldId = tx.world.worldId;
  if (!attempt || !isDeepStrictEqual(attempt.tree, binding.tree) ||
      !isDeepStrictEqual(readExecutionScope(worldId, attempt.binding as RoundBinding), readExecutionScope(worldId, binding))) {
    throw new Error('Segment belongs to another binding');
  }
  return attempt;
}

// Called in the world writer. Keep one reference per sealed range. A later
// range can land ahead of a gap without authorizing disposal of the missing bytes.
export function registerSegment(tx: WriteTransaction, segment: ArchivedSegment): StreamPosition {
  readArchiveAttempt(tx, segment);
  const key = streamKey(segment);
  const ref = { domain: 'artifacts.rawSegment', id: JSON.stringify([...key, segment.first]) };
  const positionRef = { domain: 'artifacts.archivePosition', id: JSON.stringify(key) };
  const previous = tx.readRow(positionRef);
  const position = previous?.value.position as StreamPosition | undefined ??
    { stream: segment.stream, consumer: 'archive', contiguousThrough: 0, gaps: [] };
  const existing = tx.readRow(ref);
  if (existing) {
    if (!isDeepStrictEqual(existing.value, segment)) throw new Error('Conflicting archived range');
    return position;
  }
  const pending = (previous?.value.pending as { first: number; last: number }[] | undefined) ?? [];
  if (segment.first <= position.contiguousThrough || pending.some(range => range.first <= segment.last && range.last >= segment.first))
    throw new Error('Overlapping archive segment');
  pending.push({ first: segment.first, last: segment.last });
  pending.sort((a, b) => a.first - b.first);
  while (pending[0]?.first === position.contiguousThrough + 1) position.contiguousThrough = pending.shift()!.last;
  let next = position.contiguousThrough + 1;
  position.gaps = [];
  for (const range of pending) {
    if (next < range.first) position.gaps.push({ first: next, last: range.first - 1 });
    next = range.last + 1;
  }
  const version = previous?.version ?? 0;
  tx.apply({ rows: [
    { ref, expectedVersion: 0, next: { version: 1, value: segment } },
    { ref: positionRef, expectedVersion: version, next: { version: version + 1, value: { position, pending } } },
  ] });
  return position;
}

// Each caller owns the worker for its reader or supervisor lifetime. Compression
// and publication complete on the worker before the writer records the range.
export function segmentArchiver(root: string, testWorker?: (script: URL, options: WorkerOptions) => Worker) {
  let worker: Worker | undefined, failure: Error | undefined;
  let pending: ReturnType<typeof Promise.withResolvers<ArchivedSegment>> | undefined;
  let closed = false, queue = Promise.resolve();
  function fail(reason: Error) {
    failure ??= reason;
    pending?.reject(failure);
  }
  async function compress(input: SealedSegment) {
    if (failure) throw failure;
    if (!worker) {
      const workerOptions: WorkerOptions = { workerData: { rawDeskArchiveRoot: root } };
      worker = testWorker ? testWorker(new URL(import.meta.url), workerOptions) : new Worker(new URL(import.meta.url), workerOptions);
      worker.on('message', (reply: { segment: ArchivedSegment; error?: unknown }) => {
        if (reply.error) pending?.reject(reply.error); else pending?.resolve(reply.segment);
      });
      worker.once('error', fail);
      worker.once('exit', code => fail(Error('Archive worker exited ' + code)));
    }
    pending = Promise.withResolvers<ArchivedSegment>();
    try {
      worker.postMessage(input);
      return await pending.promise;
    } finally { pending = undefined; }
  }
  return {
    get failed() { return !!failure; },
    store(input: SealedSegment) {
      if (closed) return Promise.reject<ArchivedSegment>(Error('Archive reader closed'));
      const result = queue.then(() => compress(input));
      queue = result.then(() => {}, () => {});
      return result;
    },
    async close() {
      closed = true;
      await queue;
      await worker?.terminate();
    },
  };
}

// The reader supplies sealed files on the world host (transferred unchanged
// for a remote tree). Only the writer's committed position goes back to the proxy.
export async function archiveSealedSegments(root: string, segments: AsyncIterable<SealedSegment>, ports: {
  commit(segment: ArchivedSegment): Promise<StreamPosition>;
  header(tree: TreeRef): FrameHeader;
  acknowledge(ack: StreamACK): Promise<void>;
}, testWorker?: (script: URL, options: WorkerOptions) => Worker) {
  const worker = segmentArchiver(root, testWorker);
  try {
    for await (const input of segments) {
      const position = await ports.commit(await worker.store(input));
      await ports.acknowledge({ kind: 'tree.ack', tree: input.tree, header: ports.header(input.tree), position });
    }
  } finally { await worker.close(); }
}
