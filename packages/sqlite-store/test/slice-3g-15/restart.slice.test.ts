import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { openWorldDatabase } from '../../src/world-db.js';
import { worldTransactions } from '../../src/writer.js';
import { business, census, changed, echo, editor, fixture, owner, sender, studio, tables, world } from '../stage-3/task-3g-15/fixture.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [{ createBudgetPort }] = await Promise.all(['packages/command-runtime/src/admit-round.ts'].map(load));
const collectionProcess = fileURLToPath(new URL('./collection-process.mjs', import.meta.url));
const ids = ['restart-1', 'restart-2', 'restart-3'];
const body = (id: string) => id + ' 原话。\n第二行';

it('finishes the deletion by message ID after kills before the deletion, before its COMMIT and after it, and replays only the original results', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g15-restart-'));
  const path = join(dir, 'world.sqlite');
  try {
    const f = fixture(openWorldDatabase({ path, world, testSkipFullfsync: true }));
    const receipts = ids.map(id => sender(f.writer)(id, [editor], body(id)));
    const { frame } = f.open(editor, business('a'), studio);
    f.accept(frame);
    f.finish(frame);
    f.db.close();
    const read = () => {
      const db = new DatabaseSync(path);
      try { return { letters: ids.map(id => census(db, id, body(id))), tables: tables(db) }; } finally { db.close(); }
    };
    const run = (stop: string) => spawnSync(process.execPath, [collectionProcess, path, JSON.stringify(world), stop, join(dir, stop)],
      { encoding: 'utf8', timeout: 20_000 });

    const queued = read();
    expect(queued.letters).toEqual(ids.map(() => ({ reviews: 1, message: 1, deliveries: 1, roundDeliveries: 1, inputs: 1, ordinals: 4,
      completions: 0, bodies: ['current_rows/conversations.message', 'current_rows/memory.original'] })));
    // Killed after the start but before the deletion transaction, and inside it before COMMIT: nothing changed.
    for (const stop of ['beforeDeletion', 'beforeCommit']) {
      const killed = run(stop);
      expect(killed.signal, killed.stderr).toBe('SIGKILL');
      expect(read()).toEqual(queued);
    }
    // Killed right after COMMIT: every letter is gone in that one commit, in message ID order.
    const killed = run('afterCommit');
    expect(killed.signal, killed.stderr).toBe('SIGKILL');
    const deleted = read();
    expect(deleted.letters).toEqual(ids.map(() => ({ reviews: 0, message: 0, deliveries: 0, roundDeliveries: 0, inputs: 0, ordinals: 0,
      completions: 1, bodies: ['current_rows/memory.original'] })));
    const db = new DatabaseSync(path);
    const positions = db.prepare('SELECT message_id, commit_sequence, ordinal FROM memory_message_completions ORDER BY ordinal').all();
    const watermark = (db.prepare('SELECT commit_sequence FROM world_state').get() as { commit_sequence: number }).commit_sequence;
    db.close();
    expect(positions).toEqual(ids.map((id, ordinal) => ({ message_id: id, commit_sequence: watermark, ordinal })));
    expect(changed(queued.tables, deleted.tables)).toEqual({
      'current_rows/conversations.message': [[3, 3], undefined], 'current_rows/conversations.delivery': [[3, 6], undefined],
      'current_rows/conversations.roundDelivery': [[3, 6], undefined], 'current_rows/execution.mailInput': [[3, 3], undefined],
      memory_fact_ordinals: [queued.tables.memory_fact_ordinals, (queued.tables.memory_fact_ordinals as number) - 12],
      mail_completion_reviews: [3, 0], memory_message_completions: [0, 3],
    });

    // A normal restart finds nothing left to do.
    const restarted = run('finish');
    expect(restarted.status, restarted.stderr).toBe(0);
    expect(read()).toEqual(deleted);

    // Replayed sends return the original receipts; a late report of the deleted letters only files itself.
    const reopened = openWorldDatabase({ path, world, testSkipFullfsync: true });
    try {
      const writer = worldTransactions(reopened, world);
      expect(ids.map(id => sender(writer)(id, [editor], body(id)))).toEqual(receipts);
      const write = (fn: (tx: unknown) => unknown) => {
        let value: unknown;
        writer.commit({ protocolMajor: 1, commandId: 'late', method: 'execution.test', target: world, params: {} }, owner, tx => {
          value = fn(tx);
          return { commandId: 'late', status: 'applied', result: {}, commitSequence: tx.commitSequence };
        });
        return value;
      };
      echo({ db: reopened, budget: createBudgetPort(), write }, frame, ids, 'late/' + frame.permit.binding.round.attemptId);
    } finally { reopened.close(); }
    const replayed = read();
    expect(replayed.letters).toEqual(deleted.letters);
    expect(Object.keys(changed(deleted.tables, replayed.tables)).sort()).toEqual(['current_rows/execution.report', 'memory_fact_ordinals']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
