import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { BroadcastChannel } from 'node:worker_threads';
import { expect, it, onTestFinished } from 'vitest';
import type { TransactionPort } from '@rawdesk/command-runtime/ports';
import { worldTransactions } from '../../../src/writer.js';
import { business, census, consume, editor, fixture, host, mailEvidence, offerer, sender, studio, world } from './fixture.js';

const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
const [{ startCollection }] = await Promise.all(['apps/engine/src/runtime/final-collection.ts'].map(load));

// The engine's collection on a world writer, with its pending-memory reads answered in process as the final reader does.
function collected(db: DatabaseSync, transactions: TransactionPort) {
  const root = mkdtempSync(join(tmpdir(), 'rd-g15-collection-'));
  const unexpected = () => { throw new Error('Unexpected collection source'); };
  const evidence = { mail: mailEvidence(db, world.worldId), event: () => [], round: unexpected, owner: unexpected, approval: unexpected };
  const readers = { worldReader: unexpected, async closeFinalReaders() { return []; }, finalReader: () => ({ async close() {},
    async request(query: { kind: string; change?: unknown }) {
      if (query.kind === 'pendingWatermark') return { throughSequence: consume.readPendingWatermark(db) };
      if (query.kind === 'pendingChanges') return consume.readPendingChanges(db);
      if (query.kind === 'resolvePending') return consume.resolvePendingChange(db, query.change, evidence);
      throw new Error('Unexpected collection query ' + query.kind);
    } }) };
  const options = { launch: randomUUID(), instance: host, endpoint: { instanceId: host.instanceId, instanceRoot: root } };
  const collection = startCollection(readers, options, world, db, transactions);
  const wakeups = new BroadcastChannel(options.launch + '/' + world.worldId);
  const posted: unknown[] = [];
  const waiters: { count: number; resolve: () => void }[] = [];
  wakeups.onmessage = (event: unknown) => {
    posted.push((event as MessageEvent).data);
    const completedCount = posted.filter(item => typeof item === 'number').length;
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (completedCount >= waiters[i]!.count) waiters.splice(i, 1)[0]!.resolve();
    }
  };
  const waitForCompletions = (count: number) => {
    if (posted.filter(item => typeof item === 'number').length >= count) return Promise.resolve();
    return new Promise<void>(resolve => waiters.push({ count, resolve }));
  };
  onTestFinished(async () => { wakeups.close(); await collection.close(); rmSync(root, { recursive: true, force: true }); });
  return { collection, posted, waitForCompletions };
}

const turn = () => new Promise(resolve => setImmediate(resolve));

it('runs the deletion after the commits that register letters, on start, after memory reconciliation, and not after stop', async () => {
  const f = fixture();
  const { collection, posted, waitForCompletions } = collected(f.db, f.writer);
  const send = sender(collection.writer);
  const offer = offerer(f, collection.writer);
  // Registered before the collection starts: the start picks the letter up.
  const round = () => {
    const { frame } = f.open(editor, business('a'), studio);
    f.accept(frame);
    f.finish(frame);
  };
  expect(sender(f.writer)('before-start', [editor]).status).toBe('received');
  round();
  expect(census(f.db, 'before-start').reviews).toBe(1);
  collection.start();
  await waitForCompletions(1);
  expect(census(f.db, 'before-start')).toMatchObject({ reviews: 0, message: 0, completions: 1 });
  expect(posted.filter(item => typeof item === 'number')).toHaveLength(1);

  // A commit through the collection's writer has the letter it registers rechecked afterwards. An open offer files only
  // the dispatcher's own copy, which no round takes: it registers at send and goes once its memory is in.
  expect(offer('open-offer').status).toBe('applied');
  expect(census(f.db, 'open-offer')).toMatchObject({ reviews: 1, message: 1, deliveries: 1, roundDeliveries: 0, completions: 0 });
  await waitForCompletions(2);
  expect(census(f.db, 'open-offer')).toMatchObject({ reviews: 0, message: 0, deliveries: 0, completions: 1 });
  expect(posted.filter(item => typeof item === 'number')).toHaveLength(2);
  // A letter a local role has to consume registers nothing at send and stays.
  expect(send('after-commit', [editor]).status).toBe('received');
  await turn();
  expect(census(f.db, 'after-commit')).toMatchObject({ reviews: 0, message: 1, completions: 0 });

  // A consumed letter whose memory is pending is deleted after the reconciliation publishes it.
  let fail = true;
  const faulty = worldTransactions(f.db, world, undefined, { onMemoryStage(event) {
    if (fail && event.stage === 'original') { fail = false; throw new Error('memory unavailable'); }
  } });
  expect(sender(faulty)('pending', [editor]).status).toBe('received');
  round();
  expect(census(f.db, 'after-commit').reviews).toBe(1);
  expect(send('wake', [editor]).status).toBe('received');
  // Reconciling pending memory + running letterCompletion emit completion wakeups (total >= 3).
  await waitForCompletions(3);
  if (census(f.db, 'pending').completions === 0) await waitForCompletions(4);
  expect(census(f.db, 'pending')).toMatchObject({ message: 0, completions: 1 });
  expect(census(f.db, 'after-commit')).toMatchObject({ message: 0, completions: 1 });
  expect(f.db.prepare('SELECT count(*) AS n FROM memory_pending_sources').get()).toEqual({ n: 0 });

  // After stop, commits leave their reviews for the next writer, even for a letter that would otherwise go at once.
  collection.stop();
  round();
  expect(offer('stopped').status).toBe('applied');
  await turn();
  expect(census(f.db, 'wake')).toMatchObject({ reviews: 1, message: 1 });
  expect(census(f.db, 'stopped')).toMatchObject({ reviews: 1, message: 1 });
});
