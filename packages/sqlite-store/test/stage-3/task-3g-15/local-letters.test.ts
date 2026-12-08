import { expect, it } from 'vitest';
import { worldTransactions } from '../../../src/writer.js';
import { business, census, changed, completion, echo, editor, ceo, fixture, owner, reconcile, sender, studio, tables, world } from './fixture.js';

const transport = (n: number, roles = 1) => ({ message: n, deliveries: n * roles, roundDeliveries: n * roles });
const gone = { reviews: 0, message: 0, deliveries: 0, roundDeliveries: 0, inputs: 0, ordinals: 0, completions: 1 };

it('memory first: keeps the letter until it is consumed, then deletes it in a later transaction and leaves every other table alone', () => {
  const f = fixture();
  const complete = completion(f.db, f.writer);
  const body = 'g15 正文：交付清单。\n第二行';
  const sent = sender(f.writer)('first', [editor], body);
  expect(sent.status).toBe('received');
  // The send commit published the memory and registered the letter; the review only consumes the key.
  expect(f.db.prepare('SELECT 1 FROM memory_message_map WHERE message_id=?').get('first')).toBeDefined();
  expect(census(f.db, 'first', body)).toEqual({ reviews: 1, ...transport(1), inputs: 0, ordinals: 3, completions: 0,
    bodies: ['current_rows/conversations.message', 'current_rows/memory.original'] });
  expect(complete()).toEqual([]);
  expect(census(f.db, 'first')).toMatchObject({ reviews: 0, ...transport(1), completions: 0 });

  const opened = f.open(editor, business('a'), studio);
  f.accept(opened.frame);
  // The consuming commit registers the letter and still holds it; deletion is a later world transaction.
  expect(census(f.db, 'first')).toEqual({ reviews: 1, ...transport(1), inputs: 1, ordinals: 4, completions: 0 });
  const before = tables(f.db);
  const watermark = Number((f.db.prepare('SELECT commit_sequence n FROM world_state').get() as { n: number }).n);
  expect(complete()).toEqual([{ messageId: 'first', position: { commitSequence: watermark + 1, ordinal: 0 }, deletedRows: 4 }]);
  expect(census(f.db, 'first', body)).toEqual({ ...gone, bodies: ['current_rows/memory.original'] });
  expect(f.db.prepare('SELECT world_id, conversation_id, commit_sequence, ordinal FROM memory_message_completions WHERE message_id=?').get('first'))
    .toEqual({ world_id: world.worldId, conversation_id: 'desk/editor', commit_sequence: watermark + 1, ordinal: 0 });
  // Only the letter's transport rows, their fact ordinals, its review and its completion changed.
  expect(changed(before, tables(f.db))).toEqual({
    'current_rows/conversations.message': [[1, 1], undefined],
    'current_rows/conversations.delivery': [[1, 2], undefined],
    'current_rows/conversations.roundDelivery': [[1, 2], undefined],
    'current_rows/execution.mailInput': [[1, 1], undefined],
    memory_fact_ordinals: [expect.any(Number), (before.memory_fact_ordinals as number) - 4],
    mail_completion_reviews: [1, 0],
    memory_message_completions: [0, 1],
  });
  // The round's shared input evidence keeps the letter's consumption.
  expect(f.read?.('execution.openInput') ?? JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.openInput'")
    .get() as { value_json: string }).value_json)).letters.first).toMatchObject({ state: 'consumed' });

  // A replayed send returns only the original receipt and recreates nothing.
  const after = tables(f.db);
  expect(sender(f.writer)('first', [editor], body)).toEqual(sent);
  // A late duplicate echo of the consumed input is acknowledged without bringing the letter back.
  echo(f, opened.frame, ['first']);
  expect(census(f.db, 'first')).toEqual(gone);
  expect(changed(after, tables(f.db))).toEqual({});
  expect(complete()).toEqual([]);
});

it('consumption first: a consumed letter whose memory is still pending waits for the publication commit', () => {
  const f = fixture();
  const complete = completion(f.db, f.writer);
  let fail = true;
  const faulty = worldTransactions(f.db, world, undefined, { onMemoryStage(event) {
    if (fail && event.stage === 'original') { fail = false; throw new Error('memory unavailable'); }
  } });
  expect(sender(faulty)('late-memory', [editor]).status).toBe('received');
  expect(f.db.prepare('SELECT category FROM memory_pending_sources WHERE message_id=?').all('late-memory')).toEqual([{ category: 'message' }]);
  f.accept(f.open(editor, business('a'), studio).frame);
  expect(census(f.db, 'late-memory')).toMatchObject({ reviews: 1, ...transport(1), inputs: 1 });
  expect(complete()).toEqual([]);
  expect(census(f.db, 'late-memory')).toMatchObject({ reviews: 0, ...transport(1), inputs: 1, completions: 0 });

  // Publishing the memory registers the letter again; the next pass deletes it.
  expect(reconcile(f)).toMatchObject({ failed: [] });
  expect(census(f.db, 'late-memory').reviews).toBe(1);
  expect(complete()).toMatchObject([{ messageId: 'late-memory', deletedRows: 4 }]);
  expect(census(f.db, 'late-memory')).toEqual(gone);
  expect(f.db.prepare('SELECT count(*) n FROM memory_pending_sources').get()).toEqual({ n: 0 });
});

it('partial consumption: a letter to two roles stays until the second role has consumed it', () => {
  const f = fixture();
  const complete = completion(f.db, f.writer);
  expect(sender(f.writer)('both', [editor, ceo]).status).toBe('received');
  f.accept(f.open(editor, business('a'), studio).frame);
  expect(complete()).toEqual([]);
  expect(census(f.db, 'both')).toMatchObject({ reviews: 0, ...transport(1, 2), inputs: 1, completions: 0 });
  f.accept(f.open(ceo, business('a'), studio).frame);
  expect(complete()).toMatchObject([{ messageId: 'both', deletedRows: 7 }]);
  expect(census(f.db, 'both')).toEqual(gone);
});
