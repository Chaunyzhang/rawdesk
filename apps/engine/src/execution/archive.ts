import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isDeepStrictEqual } from 'node:util';
import { archiveSealedSegments, readArchiveAttempt, registerSegment, type ArchiveBinding, type SealedSegment } from '@rawdesk/artifact-store/raw-segments';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { FrameHeader, SequenceGap, StreamACK, StreamPosition, TreeRef } from '@rawdesk/contracts/tree';
import { attemptRef, put } from './wake.js';

export interface ArchiveSnapshot {
  tree: TreeRef;
  positions: StreamPosition[];
  segments: (SequenceGap & { validBytes?: number })[];
  gaps: SequenceGap[];
}

type Ports = {
  write<T>(operation: 'execution.archive', run: (tx: WriteTransaction) => T): T;
  acknowledge(ack: StreamACK): Promise<void>;
};

// Both lists are ordered, inclusive sequence ranges from the spool and company writer.
function unarchivedGaps(source: SequenceGap[], through: number, pending: SequenceGap[]) {
  const gaps: SequenceGap[] = [];
  let index = 0;
  for (const gap of source) {
    let first = Math.max(through + 1, gap.first);
    while (index < pending.length && pending[index]!.last < first) index++;
    for (let i = index; i < pending.length && pending[i]!.first <= gap.last; i++) {
      const saved = pending[i]!;
      if (first < saved.first) gaps.push({ first, last: saved.first - 1 });
      first = Math.max(first, saved.last + 1);
    }
    if (first <= gap.last) gaps.push({ first, last: gap.last });
  }
  return gaps;
}

function mergeGaps(...lists: SequenceGap[][]) {
  const merged: SequenceGap[] = [];
  for (const gap of lists.flat().sort((a, b) => a.first - b.first)) {
    const tail = merged.at(-1);
    if (tail && gap.first <= tail.last + 1) tail.last = Math.max(tail.last, gap.last);
    else merged.push({ ...gap });
  }
  return merged;
}

function recordLoss(tx: WriteTransaction, binding: ArchiveBinding, loss: { domain: string; id: string }, gaps: SequenceGap[]) {
  const ref = attemptRef(binding.attemptId);
  const attempt = readArchiveAttempt(tx, binding);
  if (!isDeepStrictEqual(tx.readRow(loss)?.value.gaps ?? [], gaps))
    put(tx, loss, { ...binding, stream: 'rawOutput', gaps });
  if (gaps.length && !attempt.terminalSourceId && attempt.state !== 'released' && attempt.state !== 'needsReconciliation')
    put(tx, ref, { ...attempt, state: 'needsReconciliation' });
}

// Called serially for a round, including once with the terminal, sealed snapshot.
// The company position is authoritative after a restart or a lost ACK.
export async function archiveRawOutput(root: string, spool: string, binding: ArchiveBinding,
  header: FrameHeader, snapshot: ArchiveSnapshot, ports: Ports) {
  const { tree } = binding;
  if (!isDeepStrictEqual(snapshot.tree, tree)) throw new Error('Archive tree mismatch');
  const key = [tree.launchId, tree.treeId, tree.treeGeneration, 'rawOutput'];
  const loss = { domain: 'artifacts.rawGap', id: JSON.stringify([...key, binding.attemptId]) };
  const { saved, priorGaps } = ports.write('execution.archive', tx => ({
    saved: tx.readRow({ domain: 'artifacts.archivePosition', id: JSON.stringify(key) })?.value,
    priorGaps: (tx.readRow(loss)?.value.gaps ?? []) as SequenceGap[],
  }));
  let position: StreamPosition = saved?.position as StreamPosition | undefined ??
    { consumer: 'archive', stream: 'rawOutput', contiguousThrough: 0, gaps: [] };
  const pending = (saved?.pending ?? []) as SequenceGap[];
  let highestArchived = pending.at(-1)?.last ?? position.contiguousThrough;
  const peers = snapshot.positions.filter(p => p.stream === 'rawOutput' && p.consumer !== 'driverHost');
  const acknowledged = new Map(peers.map(p => [p.consumer, p]));
  if (!acknowledged.has('archive') || !acknowledged.has('engine')) throw new Error('Missing archive peer positions');

  async function acknowledge() {
    for (const consumer of ['archive', 'engine'] as const) {
      const previous = acknowledged.get(consumer)!;
      const firstMissing = snapshot.gaps.find(gap => gap.last > previous.contiguousThrough);
      const through = firstMissing ? Math.min(position.contiguousThrough,
        Math.max(previous.contiguousThrough, firstMissing.first - 1)) : position.contiguousThrough;
      const beyondArchive = previous.gaps.filter(g => g.last > highestArchived)
        .map(g => ({ first: Math.max(highestArchived + 1, g.first), last: g.last }));
      const gaps = mergeGaps(position.gaps, snapshot.gaps, beyondArchive)
        .filter(gap => gap.last > through)
        .map(gap => ({ first: Math.max(gap.first, through + 1), last: gap.last }));
      const next = { ...position, consumer, contiguousThrough: through, gaps };
      // Engine may already have committed its own stream progress.
      if (previous.contiguousThrough > next.contiguousThrough || isDeepStrictEqual(previous, next)) continue;
      await ports.acknowledge({ kind: 'tree.ack', tree, header: { ...header, requestId: randomUUID() }, position: next });
      acknowledged.set(consumer, next);
    }
  }

  // A consumer gap can be filled from a retained sealed file. Only the separate
  // source gaps in this locked snapshot establish that the bytes are missing.
  const gaps = unarchivedGaps(mergeGaps(priorGaps, snapshot.gaps), position.contiguousThrough, pending);
  if (!isDeepStrictEqual(gaps, priorGaps)) ports.write('execution.archive', tx => recordLoss(tx, binding, loss, gaps));

  const registered = new Set(pending.map(range => range.first));
  const unread = snapshot.segments.filter(s => s.last > position.contiguousThrough && !registered.has(s.first));
  let staging: string | undefined;
  async function* retained(): AsyncGenerator<SealedSegment> {
    for (const { first, last, validBytes } of unread) {
      const name = first.toString(16).padStart(16, '0') + '.seg';
      let sourceFile = join(spool, name);
      if (validBytes !== undefined) {
        // A torn suffix stays on the proxy. The archive worker validates every
        // record and the checksum of the complete prefix before registration.
        if (!staging) {
          await mkdir(root, { recursive: true });
          staging = await mkdtemp(join(root, '.prefix-'));
        }
        const prefix = join(staging, name);
        await pipeline(createReadStream(sourceFile, { end: validBytes - 1 }),
          createWriteStream(prefix, { flags: 'wx', mode: 0o600 }));
        sourceFile = prefix;
      }
      yield { ...binding, first, last, stream: 'rawOutput', sourceFile };
    }
  }
  try {
    if (unread.length) await archiveSealedSegments(root, retained(), {
      header: () => header,
      async commit(segment) {
        const result = ports.write('execution.archive', tx => registerSegment(tx, segment));
        highestArchived = Math.max(highestArchived, segment.last);
        return result;
      },
      async acknowledge(ack) { position = ack.position; await acknowledge(); },
    });
    await acknowledge();
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true });
  }
  // A previously missing range can reappear in a later sealed snapshot. Clear
  // its marker only after the recovered bytes have passed validation and commit.
  const remaining = unarchivedGaps(gaps, position.contiguousThrough, unread);
  // A nonterminal driver report may have restored inRound while archival was in flight.
  if (remaining.length || gaps.length) ports.write('execution.archive', tx => recordLoss(tx, binding, loss, remaining));
  return { through: position.contiguousThrough, gaps: remaining };
}
