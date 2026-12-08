import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { peerCommandKey, peerOutboxKey } from '@rawdesk/contracts/devices';
import { census, changed, tables } from './fixture.js';

const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
const [{ sites, consumeLetters, all, row, A, B, wire, peer }, { letterCompletion }] = await Promise.all([
  'apps/supervisor/test/stage-3/task-3g-14/fixture.ts', 'apps/engine/src/runtime/final-collection.ts'].map(load));

type Site = { db: DatabaseSync; world: typeof A; writer: unknown; owner: unknown; [key: string]: any };
const complete = (site: Site) => {
  const letters = letterCompletion(site.db, site.world);
  const done: { messageId: string; deletedRows: number }[] = [];
  while (letters.queued()) done.push(...letters.complete(site.writer, site.owner).completed);
  return done;
};
// The same deletion timed from its first review to its last commit, for the record-only cross-machine sample.
const timed = (site: Site) => {
  const letters = letterCompletion(site.db, site.world);
  const done: { messageId: string; deletedRows: number }[] = [];
  const start = performance.now();
  while (letters.queued()) done.push(...letters.complete(site.writer, site.owner).completed);
  return { done, ms: Number((performance.now() - start).toFixed(3)) };
};
const outbox = (db: DatabaseSync) => db.prepare('SELECT kind, count(*) AS n FROM outbox GROUP BY kind ORDER BY kind').all();
const gone = { reviews: 0, message: 0, deliveries: 0, roundDeliveries: 0, inputs: 0, ordinals: 0, completions: 1 };

it('keeps the sender’s letter and payload while the receiver’s processing is unknown and deletes both after the processed report', async ({ annotate }) => {
  const root = mkdtempSync(join(tmpdir(), 'rd-g15-peer-'));
  const { a, b, close } = sites(root);
  try {
    await a.call(wire('conversation.send', A, { destination: B, message: { scope: 'world', worldId: A.worldId, conversationId: 'g15-peer',
      messageId: 'g15-peer', body: '跨机原话', recipients: [b.role] } }, 'g15-peer'));
    expect(census(a.db, 'g15-peer')).toMatchObject({ message: 1, deliveries: 0, completions: 0 });
    expect(complete(a)).toEqual([]);
    await a.mail.kick();
    // Delivered but not processed on the receiver: the sender still cannot know the outcome.
    expect(complete(a)).toEqual([]);
    const [received] = all(b.db, 'devices.peerInbox');
    const id = peerCommandKey(received), sent = peerOutboxKey(received);
    const copy = row(b.db, 'devices.peerLetter', id).messageId;
    expect(census(a.db, 'g15-peer')).toMatchObject({ reviews: 0, message: 1, completions: 0 });
    expect(outbox(a.db)).toEqual([{ kind: 'devices.peerMail', n: 1 }]);

    consumeLetters(b, [copy]);
    const receiving = tables(b.db);
    const receiver = timed(b);
    expect(receiver.done).toMatchObject([{ messageId: copy }]);
    expect(census(b.db, copy)).toEqual(gone);
    // The receiver's deletion only appends the device's delivery event; no existing event or activity row changes.
    const appended = (key: string) => [receiving[key], (receiving[key] as number) + 1];
    expect(changed(receiving, tables(b.db))).toEqual({
      'current_rows/conversations.message': [[1, 1], undefined],
      'current_rows/conversations.delivery': [[1, 2], undefined],
      'current_rows/conversations.roundDelivery': [[1, 2], undefined],
      'current_rows/devices.peerLetter': [[1, 1], [1, 2]],
      events: appended('events'), 'events/last': appended('events/last'),
      activity_events: appended('activity_events'), activity_role_events: appended('activity_role_events'),
      memory_fact_ordinals: [receiving.memory_fact_ordinals, (receiving.memory_fact_ordinals as number) - 3 + 1],
      memory_message_completions: [0, 1], mail_completion_reviews: [1, 0],
    });
    expect(b.db.prepare("SELECT event_json ->> '$.kind' AS kind FROM events ORDER BY rowid DESC LIMIT 1").get())
      .toEqual({ kind: 'devices.deliveryChanged' });
    expect(row(b.db, 'devices.peerLetter', id)).toMatchObject({ completedPosition: expect.any(Object) });
    expect(complete(a)).toEqual([]);

    const before = tables(a.db);
    await b.mail.kick();
    expect(row(a.db, 'devices.peerSendState', sent)).toMatchObject({ status: 'confirmed', completedPosition: expect.any(Object) });
    const reported = tables(a.db);
    const sender = timed(a);
    expect(sender.done).toMatchObject([{ messageId: 'g15-peer', deletedRows: 2 }]);
    expect(census(a.db, 'g15-peer')).toEqual(gone);
    // Recorded only: one cross-machine letter's deletion on each side, on the test worlds' storage settings.
    await annotate(JSON.stringify({ receiver: { ms: receiver.ms, deletedRows: receiver.done[0]!.deletedRows },
      sender: { ms: sender.ms, deletedRows: sender.done[0]!.deletedRows } }), 'cross-machine deletion');
    expect(outbox(a.db)).toEqual([]);
    expect(Object.keys(changed(reported, tables(a.db))).sort()).toEqual(['current_rows/conversations.message', 'mail_completion_reviews',
      'memory_fact_ordinals', 'memory_message_completions', 'outbox']);
    expect(Object.keys(changed(before, reported)).length).toBeGreaterThan(0);
    // The device records of the route stay.
    expect(row(a.db, 'devices.peerSentLetter', sent)).toMatchObject({ messageId: 'g15-peer' });
  } finally {
    try { await close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 5_000);

it('keeps a consumed received letter until its attachment is handed over, then completes it on both worlds', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-g15-files-'));
  const { a, b, state, close } = sites(root);
  try {
    const asset = await a.source(Buffer.alloc(2048, 0x47));
    await a.call(wire('assignments.dispatch', a.role, { dispatch: { workspace: a.workspace, conversationId: 'g15-files',
      messageId: 'g15-brief', body: '附件随信', offeredTo: b.role }, attachments: [asset] }, 'g15-dispatch'));
    await a.mail.kick();
    const [received] = all(b.db, 'devices.peerInbox');
    const id = peerCommandKey(received), sent = peerOutboxKey(received);
    const copy = row(b.db, 'devices.peerLetter', id).messageId;
    consumeLetters(b, [copy]);
    // Consumed, memory in, attachment still pending: the received letter waits for the hand-over.
    expect(row(b.db, 'devices.peerLetter', id).attachments).toEqual([expect.objectContaining({ state: 'pending' })]);
    expect(complete(b)).toEqual([]);
    expect(census(b.db, copy)).toMatchObject({ reviews: 0, message: 1, completions: 0 });

    state.chunks = true;
    a.artifacts.changed({ state: 'online', peer: peer(B), trustVersion: 1, connectionGeneration: 1 });
    await expect.poll(() => row(b.db, 'devices.peerLetter', id).attachments[0].state, { timeout: 3_000 }).toBe('ready');
    expect(census(b.db, copy).reviews).toBe(1);
    expect(complete(b)).toMatchObject([{ messageId: copy }]);
    expect(census(b.db, copy)).toEqual(gone);
    await b.mail.kick();
    expect(row(a.db, 'devices.peerSendState', sent)).toMatchObject({ status: 'confirmed', attachments: [{ asset, state: 'ready' }] });
    expect(complete(a)).toMatchObject([{ messageId: 'g15-brief' }]);
    expect(census(a.db, 'g15-brief')).toEqual(gone);
    expect(outbox(a.db).filter((entry: any) => entry.kind === 'devices.peerMail')).toEqual([]);
  } finally {
    try { await close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 5_000);
