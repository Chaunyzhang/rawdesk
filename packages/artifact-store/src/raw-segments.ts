import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { createZstdCompress, crc32 } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { readExecutionScope, type ExecutionScope } from '@rawdesk/contracts/base';
import type { RoundBinding } from '@rawdesk/contracts/round';
import type { FrameHeader, StreamACK, StreamPosition, TreeRef } from '@rawdesk/contracts/tree';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';

type ArchiveOwner = { scope?: never; companyId?: never; businessId: string } | ExecutionScope;
export type ArchiveBinding = ArchiveOwner & { attemptId: string; tree: TreeRef };

export function archiveBinding(binding: RoundBinding<'wire'>, tree: TreeRef): ArchiveBinding {
  const owner = readExecutionScope(binding.round.role.companyId, binding);
  return { ...(owner.scope === 'company' ? owner : { businessId: owner.businessId }), attemptId: binding.round.attemptId, tree };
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
  const directory = input.scope === 'company' ? 'company-' + createHash('sha256').update(input.companyId).digest('hex') :
    createHash('sha256').update(input.businessId).digest('hex');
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
    for (const directory of [dir, root]) {
      const handle = await open(directory, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    }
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
  const companyId = tx.company.companyId;
  if (!attempt || !isDeepStrictEqual(attempt.tree, binding.tree) ||
      !isDeepStrictEqual(readExecutionScope(companyId, attempt.binding as RoundBinding<'wire'>), readExecutionScope(companyId, binding))) {
    throw new Error('Segment belongs to another binding');
  }
  return attempt;
}

// Called in the company writer. Keep one reference per sealed range. A later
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

// The reader supplies sealed files on the company host (transferred unchanged
// for a remote tree). Only the writer's committed position goes back to the proxy.
export async function archiveSealedSegments(root: string, segments: AsyncIterable<SealedSegment>, ports: {
  commit(segment: ArchivedSegment): Promise<StreamPosition>;
  header(tree: TreeRef): FrameHeader;
  acknowledge(ack: StreamACK): Promise<void>;
}) {
  let worker: Worker | undefined;
  type Result = { segment: ArchivedSegment; error?: unknown };
  let pending: ReturnType<typeof Promise.withResolvers<Result>> | undefined;
  let failure: Error | undefined;
  function failed(reason: Error) {
    failure ??= reason;
    pending?.reject(failure);
  }
  try {
    for await (const input of segments) {
      if (!worker) {
        worker = new Worker(new URL(import.meta.url), { workerData: { rawDeskArchiveRoot: root } });
        worker.on('message', (reply: Result) => pending?.resolve(reply));
        worker.on('error', failed);
        worker.once('exit', code => failed(Error('Archive worker exited ' + code)));
      }
      if (failure) throw failure;
      pending = Promise.withResolvers<Result>();
      worker.postMessage(input);
      const reply = await pending.promise;
      pending = undefined;
      if (reply.error) throw reply.error;
      const position = await ports.commit(reply.segment);
      await ports.acknowledge({ kind: 'tree.ack', tree: input.tree, header: ports.header(input.tree), position });
    }
  } finally { await worker?.terminate(); }
}
