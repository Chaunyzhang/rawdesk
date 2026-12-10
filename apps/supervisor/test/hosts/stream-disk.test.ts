import { tmpdir } from 'node:os';
import { mkdir, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { it, expect, onTestFinished } from 'vitest';
import { originalRound } from '../stage-3/task-17/fixture.js';
import { peerStreams } from '../../src/peer-streams.js';
import type { RemoteStreamSegment } from '@rawdesk/contracts/tree';

function record(sequence: number, flags = 0) {
  const b = Buffer.alloc(18);
  b.writeBigInt64LE(BigInt(sequence)); b.writeUInt32LE(1, 8); b[12] = flags; b[17] = 120;
  b.writeUInt32LE(crc32(b.subarray(17), crc32(b.subarray(0, 13))), 13);
  return b;
}

it.each(['sequence', 'CRC', 'flags', 'multiple segments', 'MCP continuation'])('replays verified disk records after proxy exit (%s)', async fault => {
  const root = await mkdtemp(join(tmpdir(), 'rd-disk20-'));
  const stop = new AbortController();
  onTestFinished(async () => { stop.abort(); await rm(root, { recursive: true, force: true }); });
  const { frame: { launch }, link } = originalRound();
  const { tree, permit } = launch, origin = { tree, round: permit.binding.round, execution: link.execution };
  const mcp = fault === 'MCP continuation';
  const dir = join(root, 'trees', tree.launchId, 'spool', mcp ? 'mcp' : '');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'position.json'), JSON.stringify({ tree, remote_origin: origin, next: 2 }));
  const seg = (n: number) => join(dir, n.toString(16).padStart(16,'0') + '.seg');
  const bad = record(fault === 'sequence' ? 99 : 2, fault === 'flags' ? 4 : 0);
  if (fault === 'CRC') bad[17] = 0;
  const multiple = fault === 'multiple segments';
  const first = mcp ? Buffer.concat([record(0, 2), record(1)]) : record(1);
  await writeFile(seg(1), multiple || mcp ? first : Buffer.concat([first, bad]));
  if (multiple) await writeFile(seg(2), Buffer.concat([record(2), record(3)]));
  if (mcp) await writeFile(seg(2), record(0, 2));
  const sent: unknown[] = [];
  const streams = peerStreams(root, '', launch, { ...link, commandVersions: { 'execution.archiveAck': 1 } },
    stop.signal, async (s: RemoteStreamSegment, bytes: Buffer) => {
      sent.push([s.first, s.last, bytes.length]);
      return { kind: 'execution.archiveAck', header: { ...s.header, sender: s.header.receiver, receiver: s.header.sender },
        stream: s.stream, origin, contiguousThrough: multiple ? 3 : 1, gaps: [], commitSequence: 9 };
    }, true);
  await streams.flush();
  expect(sent).toEqual([[1, 1, first.length]]);
});
