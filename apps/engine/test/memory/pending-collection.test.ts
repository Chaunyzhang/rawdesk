import { expect, it, vi } from 'vitest';
import { originalId } from '@rawdesk/memory/originals';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { startCollection } from '../../src/runtime/final-collection.js';
import type { FinalReaders } from '../../src/runtime/final-reader.js';
import { put } from '../../src/execution/wake.js';
import {
  applyPendingCollection, missingSourceError, readPendingChanges, readPendingWatermark, reconcilePending, resolvePendingChange,
} from '../../src/memory/consume-final.js';
import { mailEvidence } from '../../src/memory/mail-evidence.js';
import { business, ceo, editor, fixture, host, repo, world } from '../support/world.js';

it('a pending entry without its prerequisite cannot block a readable sibling in the same commit', async () => {
  const f = fixture();
  try {
    const scope = business('a');
    f.post(scope, 'template', repo, editor);
    const before = watermark(f.db);
    expect(readPendingWatermark(f.db)).toBe(before);
    const faulty = worldTransactions(f.db, world, undefined, {
      onMemoryStage(ev) {
        if (ev.sourceId === 'b-readable') throw Error('Inject memory_pub SAVEPOINT fault');
      },
    });
    const round = { role: editor, attemptId: 'att-1', sessionId: 's-1', occupancyGeneration: 1, roundId: 'r-1' };
    const receipt = faulty.commit({ protocolMajor: 1, commandId: 'mixed-fault', method: 'fixture.fault', target: world, params: {} },
      { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, tx => {
        const template = tx.readRow({ domain: 'conversations.message', id: 'template' })!.value;
        // Missing execution.finalEvidence leaves a-missing unresolvable during first reconciliation.
        put(tx, { domain: 'memory.roundSource', id: 'a-missing' }, {
          ...scope, holder: host, sourceId: 'a-missing', originalRef: 'tool',
          commandId: 'act-missing', causeId: 'template', settingsVersion: 'v1', round,
        });
        put(tx, { domain: 'conversations.message', id: 'b-readable' },
          { ...template, messageId: 'b-readable', body: 'b-readable', commitSequence: tx.commitSequence });
        tx.noteMemoryContext?.('b-readable', { occurredAtMs: 1000 });
        return { status: 'applied', commandId: 'mixed-fault', commitSequence: tx.commitSequence, result: {} };
      });
    const source = 'error' in receipt ? 0 : receipt.commitSequence;
    expect(readPendingWatermark(f.db)).toBe(before);
    const evidence = {
      mail: mailEvidence(f.db, world.worldId),
      round(src: { sourceId: string }) {
        const row = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence' AND id=?")
          .get(src.sourceId) as { value_json: string } | undefined;
        if (!row) throw missingSourceError('Missing final source execution.finalEvidence/' + src.sourceId);
        const ev = JSON.parse(row.value_json);
        return {
          kind: ev.kind as 'action' | 'result',
          context: { ...scope, author: { ...world, kind: 'role' as const, subjectId: editor.roleId },
            occurredAtMs: ev.occurredAtMs, body: ev.body },
        };
      },
      approval: (): never => { throw Error('Unexpected approval'); },
      owner: (): never => { throw Error('Unexpected owner'); },
      event: () => [],
    };
    async function scan(expectItemError = false) {
      const stop = new AbortController();
      const promise = reconcilePending({
        sourceChanged: stop.signal,
        pending: async () => readPendingChanges(f.db),
        resolve: async change => resolvePendingChange(f.db, change, evidence),
        async write(entries) {
          const outcome = f.write(tx => applyPendingCollection(f.db, world, tx, entries));
          stop.abort();
          return outcome;
        },
      }, stop.signal);
      if (expectItemError) await expect(promise).rejects.toThrow('Missing final source');
      else await promise;
    }
    await scan(true);
    expect(readPendingWatermark(f.db)).toBe(before);
    const original = (sourceId: string) => f.write(tx => tx.readRow({ domain: 'memory.original', id: originalId({ holder: host, sourceId }) }));
    expect(original('a-missing')).toBeUndefined();
    const sibling = original('b-readable');
    expect(sibling?.value.body).toBe('b-readable');
    f.write(tx => {
      put(tx, { domain: 'execution.finalEvidence', id: 'a-missing' }, {
        ...scope, holder: host, sourceId: 'a-missing', originalRef: 'tool',
        commandId: 'act-missing', causeId: 'template', settingsVersion: 'v1', round,
        kind: 'action', occurredAtMs: 900, body: 'a-missing',
      });
    });
    await scan(false);
    expect(readPendingWatermark(f.db)).toBe(watermark(f.db));
    expect(source).toBeLessThanOrEqual(watermark(f.db));
    expect(original('a-missing')?.value.body).toBe('a-missing');
    expect(original('b-readable')).toEqual(sibling);
  } finally { f.db.close(); }
});

it('a technical failure reading one original leaves the durable pending watermark intact', async () => {
  const f = fixture();
  const stop = new AbortController();
  try {
    const scope = business('a');
    f.post(scope, 'template', repo, editor);
    const before = watermark(f.db);
    const faulty = worldTransactions(f.db, world, undefined, {
      onMemoryStage() { throw Error('Inject memory_pub SAVEPOINT fault'); },
    });
    faulty.commit({ protocolMajor: 1, commandId: 'orig-cmd', method: 'fixture.fault', target: world, params: {} },
      { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, tx => {
        const template = tx.readRow({ domain: 'conversations.message', id: 'template' })!.value;
        put(tx, { domain: 'conversations.message', id: 'original' },
          { ...template, messageId: 'original', body: 'original', commitSequence: tx.commitSequence });
        tx.noteMemoryContext?.('original', { occurredAtMs: 100 });
        return { status: 'applied', commandId: 'orig-cmd', commitSequence: tx.commitSequence, result: {} };
      });
    const previous = readPendingWatermark(f.db);
    expect(previous).toBe(before);
    const failed = Error('Reader connection interrupted');
    const run = reconcilePending({
      sourceChanged: stop.signal,
      pending: async () => readPendingChanges(f.db).filter(change => change.source_id === 'original'),
      resolve: async () => { throw failed; },
      async write(entries) {
        stop.abort();
        return f.write(tx => applyPendingCollection(f.db, world, tx, entries));
      },
    }, stop.signal);
    await expect(run).rejects.toBe(failed);
    expect(readPendingWatermark(f.db)).toEqual(previous);
  } finally { stop.abort(); f.db.close(); }
});

it.each(['recover', 'close'] as const)('startCollection can %s after an in-flight read fails without another commit', async outcome => {
  const f = fixture();
  const options = { instance: host, launch: 'engine', endpoint: { instanceRoot: '', instanceId: host.instanceId },
    buildId: 'build', previous: [], build: { buildId: 'build', artifactDigest: '1'.repeat(64) } };
  const scope = business('a');
  const unexpected = (): never => { throw Error('Unexpected original source'); };
  const evidence = { mail: mailEvidence(f.db, world.worldId), round: unexpected, approval: unexpected, owner: unexpected, event: () => [] };
  const interrupt = Promise.withResolvers<void>();
  let resolves = 0;
  const readers: FinalReaders = { worldReader: unexpected, async closeFinalReaders() { return []; }, finalReader: () => ({
    async close() {}, async request(query) {
      if (query.kind === 'pendingWatermark') return { throughSequence: readPendingWatermark(f.db) };
      if (query.kind === 'pendingChanges') return readPendingChanges(f.db);
      if (query.kind !== 'resolvePending') throw Error('Unexpected archive query');
      if (query.change.source_id === 'original-letter' && ++resolves === 1) {
        await interrupt.promise;
        throw Error('SQLITE_BUSY');
      }
      return resolvePendingChange(f.db, query.change, evidence);
    },
  }) };
  const closed = vi.spyOn(readers, 'closeFinalReaders');
  const collection = startCollection(readers, options, world, f.db, f.writer);
  vi.useFakeTimers();
  try {
    const before = watermark(f.db);
    const faulty = worldTransactions(f.db, world, undefined, {
      onMemoryStage() { throw Error('Inject memory_pub SAVEPOINT fault'); },
    });
    const receipt = faulty.commit({ protocolMajor: 1, commandId: 'post-letter', method: 'fixture.fault', target: world, params: {} },
      { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, tx => {
        put(tx, { domain: 'conversations.message', id: 'original-letter' }, {
          messageId: 'original-letter', conversationId: 'desk/editor', commandId: 'post-letter', body: 'original-letter',
          ...scope, workspace: repo, memberVersion: 1, commitSequence: tx.commitSequence,
          sender: { ...world, kind: 'owner', subjectId: 'owner' }, recipients: [editor],
        });
        tx.noteMemoryContext?.('original-letter', { occurredAtMs: 100 });
        return { status: 'received', commandId: 'post-letter', commitSequence: tx.commitSequence, result: {} };
      });
    if ('error' in receipt) throw receipt.error;
    expect(readPendingWatermark(f.db)).toBe(before);
    collection.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(resolves).toBe(1);
    interrupt.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(readPendingWatermark(f.db)).toBe(before);
    if (outcome === 'recover') {
      await vi.advanceTimersToNextTimerAsync();
      expect(readPendingWatermark(f.db)).toBe(watermark(f.db));
      const key = { domain: 'memory.original', id: originalId({ holder: host, sourceId: 'original-letter' }) };
      expect(f.write(tx => tx.readRow(key)?.value.body)).toBe('original-letter');
      expect(resolves).toBe(2);
    }
    await collection.close();
    expect(closed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    interrupt.resolve();
    if (!closed.mock.calls.length) await collection.close();
    vi.useRealTimers(); f.db.close();
  }
});

it('starts idle on empty pending state and triggers collection on subsequent writer commits', async () => {
  const f = fixture();
  const options = { instance: host, launch: 'engine', endpoint: { instanceRoot: '', instanceId: host.instanceId },
    buildId: 'build', previous: [], build: { buildId: 'build', artifactDigest: '1'.repeat(64) } };
  const scope = business('a');
  const unexpected = (): never => { throw Error('Unexpected original source'); };
  const evidence = { mail: mailEvidence(f.db, world.worldId), round: unexpected, approval: unexpected, owner: unexpected, event: () => [] };
  let pendingChecks = 0;
  let resolves = 0;
  let readerStarts = 0;
  const readers: FinalReaders = { worldReader: unexpected, async closeFinalReaders() { return []; }, finalReader: () => (readerStarts++, {
    async close() {}, async request(query) {
      if (query.kind === 'pendingWatermark') return { throughSequence: readPendingWatermark(f.db) };
      if (query.kind === 'pendingChanges') {
        pendingChecks++;
        return readPendingChanges(f.db);
      }
      if (query.kind !== 'resolvePending') throw Error('Unexpected archive query');
      resolves++;
      return resolvePendingChange(f.db, query.change, evidence);
    },
  }) };
  const closed = vi.spyOn(readers, 'closeFinalReaders');
  let injectFault = false;
  const faulty = worldTransactions(f.db, world, undefined, {
    onMemoryStage() {
      if (injectFault) {
        injectFault = false;
        throw Error('Inject memory_pub SAVEPOINT fault');
      }
    },
  });
  const collection = startCollection(readers, options, world, f.db, faulty);
  vi.useFakeTimers();
  try {
    expect(readPendingChanges(f.db)).toEqual([]);
    collection.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(readerStarts).toBe(0);
    expect(pendingChecks).toBe(0);
    expect(resolves).toBe(0);

    const before = watermark(f.db);
    injectFault = true;
    const receipt = collection.writer.commit(
      { protocolMajor: 1, commandId: 'post-late', method: 'fixture.fault', target: world, params: {} },
      { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 },
      tx => {
        put(tx, { domain: 'conversations.message', id: 'late-letter' }, {
          messageId: 'late-letter', conversationId: 'desk/editor', commandId: 'post-late', body: 'late-letter',
          ...scope, workspace: repo, memberVersion: 1, commitSequence: tx.commitSequence,
          sender: { ...world, kind: 'owner', subjectId: 'owner' }, recipients: [editor],
        });
        tx.noteMemoryContext?.('late-letter', { occurredAtMs: 200 });
        return { status: 'received', commandId: 'post-late', commitSequence: tx.commitSequence, result: {} };
      });
    if ('error' in receipt) throw receipt.error;
    expect(readPendingWatermark(f.db)).toBe(before);

    await vi.advanceTimersByTimeAsync(0);
    expect(readerStarts).toBeGreaterThan(0);
    expect(resolves).toBe(1);
    expect(readPendingChanges(f.db)).toEqual([]);
    expect(readPendingWatermark(f.db)).toBe(watermark(f.db));
    const key = { domain: 'memory.original', id: originalId({ holder: host, sourceId: 'late-letter' }) };
    expect(f.write(tx => tx.readRow(key)?.value.body)).toBe('late-letter');

    await collection.close();
    expect(closed).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    if (!closed.mock.calls.length) await collection.close();
    vi.useRealTimers(); f.db.close();
  }
});
