import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, zstdDecompressSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { createBudgetPort } from '@rawdesk/command-runtime/admit-round';
import { writerPhase } from '@rawdesk/command-runtime/activation';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { StreamACK } from '@rawdesk/contracts/tree';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { checkWriterEpoch } from '@rawdesk/sqlite-store/writer-epoch';
import { ingestReport } from '../src/execution/ingest.js';
import { archiveRawOutput, type ArchiveSnapshot } from '../src/execution/archive.js';
import { attemptRef, intentRef, put } from '../src/execution/wake.js';
import { borrowMemoryWorldDb } from './support/db-pool.js';

function record(sequence: number, text: string) {
  const bytes = Buffer.from(text);
  const prefix = Buffer.alloc(17);
  prefix.writeBigInt64LE(BigInt(sequence));
  prefix.writeUInt32LE(bytes.length, 8);
  prefix.writeUInt32LE(crc32(bytes, crc32(prefix.subarray(0, 13))), 13);
  return Buffer.concat([prefix, bytes]);
}

it.each([{ scope: 'node', worldId: 'c', scopeId: 'b' }, { scope: 'world', worldId: 'c' }] as const)(
  'archives retained records across a gap and retries durable ACKs for %j', async owner => {
  const temp = mkdtempSync(join(tmpdir(), 'archive-gap-'));
  const instance = { deviceId: 'd', instanceId: 'i' };
  const world = { worldId: 'c', ...instance };
  const caller = { source: world, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const db = borrowMemoryWorldDb(world, false).db;
  const identity = { world, build: { buildId: 'next', artifactDigest: 'c'.repeat(64) }, engineLaunchId: 'engine', writerEpoch: 2 };
  let writer = worldTransactions(db, world);
  function write<T>(method: string, run: (tx: WriteTransaction) => T): T {
    const command = { method, commandId: randomUUID(), protocolMajor: 1, target: world, params: {} };
    let result!: T;
    const receipt = writer.commit(command, caller, tx => {
      result = run(tx);
      return { status: 'applied', commandId: command.commandId, commitSequence: tx.commitSequence, result: {} };
    });
    if ('error' in receipt) throw receipt.error;
    return result;
  }
  try {
    const tree = { treeId: 't', launchId: 'l', treeGeneration: 1 };
    const binding = { tree, attemptId: 'a', ...owner };
    const role = { ...world, roleId: 'worker' };
    const round = { role, attemptId: 'a', roundId: 'round', sessionId: 'session', occupancyGeneration: 1 };
    write('bind', tx => {
      put(tx, { domain: 'runtime.writer', id: 'current' }, identity);
      put(tx, { domain: 'runtime.handoffHead', id: 'current' }, { updateId: 'u', fromEpoch: 1, ticketId: 'ticket' });
      put(tx, attemptRef('a'), { tree, binding: { ...owner, round, execution: instance }, state: 'inRound' });
      put(tx, intentRef('a'), { tree, round, intentId: 'intent' });
      put(tx, { domain: 'occupancy.current', id: role.roleId }, round);
      put(tx, { domain: 'execution.send', id: 'a' }, { identity: tree });
      const permit = { intentId: 'intent', permitId: 'permit', consumptionId: 'consumption' };
      put(tx, { domain: 'budget.reservation', id: permit.intentId }, { state: 'reserved', permit: { ...permit, binding: { round } } });
      put(tx, { domain: 'budget.permitUse', id: permit.permitId }, { ...permit, attemptId: round.attemptId });
      expect(writerPhase(tx, identity)).toBe('acquired');
    });
    writer = worldTransactions(db, world, checkWriterEpoch(identity));
    const position = { stream: 'rawOutput' as const, contiguousThrough: 0, gaps: [{ first: 1, last: 2 }] };
    const first = record(1, 'first');
    const last = record(3, 'last');
    writeFileSync(join(temp, '0000000000000001.seg'), Buffer.concat([first, Buffer.from('torn')]));
    writeFileSync(join(temp, '0000000000000003.seg'), last);
    const snapshot: ArchiveSnapshot = { tree, positions: [
      { ...position, consumer: 'archive' }, { ...position, consumer: 'engine' }],
      segments: [{ first: 1, last: 1, validBytes: first.length }, { first: 3, last: 3 }],
      gaps: [{ first: 2, last: 2 }] };
    const acks: StreamACK[] = [];
    const header = { sender: instance, receiver: instance, requestId: 'snapshot', protocolMajor: 1,
      engineLaunchId: 'engine', connectionGeneration: 1 };
    const root = join(temp, 'archive');
    const archive = () => archiveRawOutput(root, temp, binding, header, snapshot, { write,
      async acknowledge(ack) { acks.push(ack); } });
    expect(await archive()).toEqual({ through: 1, gaps: [{ first: 2, last: 2 }] });
    const rows = (domain: string) => db.prepare('SELECT value_json, version FROM current_rows WHERE domain=? ORDER BY id')
      .all(domain).map(row => ({ value: JSON.parse(String(row.value_json)), version: row.version }));
    const directory = owner.scope === 'world' ? 'world-' + createHash('sha256').update(owner.worldId).digest('hex') :
      createHash('sha256').update(owner.scopeId).digest('hex');
    for (const { value } of rows('artifacts.rawSegment')) {
      expect(value).toMatchObject(owner);
      expect(value.file).toBe(join(directory, value.sha256 + '.zst'));
      if (owner.scope === 'world') expect(value).not.toHaveProperty('scopeId');
      expect(value).not.toHaveProperty('businessId');
    }
    expect(rows('artifacts.rawSegment').map(({ value }) => zstdDecompressSync(readFileSync(join(root, value.file)))))
      .toEqual([first, last]);
    expect(rows('artifacts.rawGap')[0]?.value.gaps).toEqual(snapshot.gaps);
    expect(rows('occupancy.attempt')[0]?.value.state).toBe('needsReconciliation');
    const link = { local: instance, peer: instance, engineLaunchId: 'engine', connectionGeneration: 1 };
    write('execution.report', tx => ingestReport(db, tx, createBudgetPort(), link, tree, {
      kind: 'driver.cancelReady', header: { ...header, requestId: 'cancel-ready' }, evidenceRef: 'ready',
      target: { round, vendorSessionId: 'vendor', vendorConnectionGeneration: 1 },
    }));
    expect(rows('occupancy.attempt')[0]?.value.state).toBe('inRound');
    // Replay a stale proxy snapshot after the commit, as when the ACK was lost.
    rmSync(join(temp, '0000000000000003.seg'));
    expect(await archive()).toEqual({ through: 1, gaps: snapshot.gaps });
    expect(rows('occupancy.attempt')[0]?.value.state).toBe('needsReconciliation');
    expect(rows('artifacts.rawGap')[0]?.version).toBe(1);
    expect(rows('artifacts.rawSegment').map(row => row.version)).toEqual([1, 1]);
    expect(new Set(acks.map(ack => ack.position.consumer))).toEqual(new Set(['archive', 'engine']));
    expect(acks.every(ack => ack.position.contiguousThrough === 1)).toBe(true);
    // A verified replacement for the missing number closes the existing hole.
    snapshot.gaps = [];
    snapshot.segments = [{ first: 2, last: 2 }];
    writeFileSync(join(temp, '0000000000000002.seg'), record(2, 'recovered'));
    expect(await archive()).toEqual({ through: 3, gaps: [] });
    expect(rows('artifacts.rawGap')[0]?.value.gaps).toEqual([]);
    expect(acks.slice(-2).map(ack => ack.position.contiguousThrough)).toEqual([3, 3]);
  } finally { db.close(); rmSync(temp, { recursive: true, force: true }); }
});
