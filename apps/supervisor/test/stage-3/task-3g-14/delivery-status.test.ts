import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import type { RoleAddress } from '@rawdesk/contracts/base';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';

const load = (path: string) => import(new URL('../../../../../' + path, import.meta.url).href);
const [{ fixture, editor, ceo, host, owner, repo, world }, { header, scope }, { execute }, { mailHandlers },
  { interventionAssembly, interventionMailHandler, ingestInterventionReport }, { readWorldView },
  { applyPendingCollection, readPendingChanges, resolvePendingChange }, { mailEvidence }, { put }] = await Promise.all([
  'apps/engine/test/stage-2/task-4/fixture.ts', 'apps/engine/test/stage-2/task-11/fixture.ts', 'packages/command-runtime/src/execute.ts',
  'apps/engine/src/server.ts', 'apps/engine/src/execution/intervene.ts', 'apps/engine/src/runtime/world-views.ts',
  'apps/engine/src/memory/consume-final.ts', 'apps/engine/src/memory/mail-evidence.ts', 'apps/engine/src/execution/wake.ts',
].map(load));

type Fixture = ReturnType<typeof fixture>;

// Publishes pending sources through the collection writer, as the G06 collector does.
function collect(f: Fixture) {
  const unexpected = () => { throw new Error('Unexpected pending source'); };
  const evidence = { mail: mailEvidence(f.db, world.worldId), owner: unexpected, approval: unexpected, event: () => [],
    round(source: { sourceId: string; round: { role: RoleAddress } }) {
      const found = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence' AND id=?").get(source.sourceId);
      const { kind, body, scopeId, worldId, scope: kindOfScope, occurredAtMs, conversationId, author } = JSON.parse(String(found!.value_json));
      return { kind, context: { body, ...(scopeId !== undefined && { scopeId }), scope: kindOfScope, worldId, occurredAtMs,
        ...(conversationId !== undefined && { conversationId }), author: author ?? { ...world, kind: 'role', subjectId: source.round.role.roleId } } };
    } };
  const pending = readPendingChanges(f.db);
  if (pending.length) f.write((tx: unknown) => applyPendingCollection(f.db, world, tx, pending.map((change: unknown) =>
    resolvePendingChange(f.db, change, evidence))));
}

// Removes a finished letter's transport rows and keeps its completion marker, as G15's deletion will.
function finish(db: DatabaseSync, messageId: string, at: number) {
  const { conversation_id: conversationId } = db.prepare('SELECT conversation_id FROM memory_message_map WHERE message_id=?').get(messageId) as
    { conversation_id: string };
  for (const domain of ['execution.mailInput', 'conversations.roundDelivery', 'conversations.delivery'])
    db.prepare("DELETE FROM current_rows WHERE domain=? AND value_json ->> '$.messageId'=?").run(domain, messageId);
  db.prepare("DELETE FROM current_rows WHERE domain='conversations.message' AND id=?").run(messageId);
  db.prepare('INSERT INTO memory_message_completions(world_id, message_id, conversation_id, commit_sequence, ordinal) VALUES (?,?,?,?,0)')
    .run(world.worldId, messageId, conversationId, at);
  return { messageId, conversationId, completedPosition: { commitSequence: at, ordinal: 0 } };
}

function status(f: Fixture, role: RoleAddress, params: object, caller = owner) {
  const read = f.db.prepare('SELECT version,value_json FROM current_rows WHERE domain=? AND id=?');
  const tx = { world, readRow(ref: { domain: string; id: string }) {
    const found = read.get(ref.domain, ref.id);
    return found && { version: Number(found.version), value: JSON.parse(String(found.value_json)) };
  } };
  f.db.exec('BEGIN');
  try {
    return readWorldView(f.db, tx, { request: { protocolMajor: 1, commandId: randomUUID(), method: 'conversation.deliveryStatus',
      target: role, params }, caller, trustedOwner: caller === owner });
  } finally { f.db.exec('COMMIT'); }
}

it('lists each finished letter once without role receipts and keeps the correction readable from its original', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g14-status-'));
  const path = join(dir, 'world.sqlite');
  const f: Fixture = fixture(openWorldDatabase({ path, world, testSkipFullfsync: true }));
  const reader = startWorldReader({ path, world });
  try {
    const send = interventionMailHandler(mailHandlers(fileURLToPath(new URL('../../../../../presets', import.meta.url)), world)('conversation.send'));
    f.post(scope, 'action-origin', repo, editor);
    collect(f);
    const opened = f.open(editor, scope, repo);
    f.accept(opened.frame);
    const target = { round: opened.round, vendorSessionId: opened.round.sessionId, vendorConnectionGeneration: 1 };
    const actionId = JSON.stringify([opened.round.attemptId, 'action', 'g14-act', null]);
    f.write((tx: unknown) => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...opened.frame.header }, opened.frame.tree, {
      kind: 'driver.activity', header: header('g14-act'), target, sourceRef: 'g14-act', activity: { kind: 'speech' }, body: '原说话' }));
    collect(f);
    expect(execute(f.writer, { protocolMajor: 1, commandId: 'g14-correct', target: world, method: 'conversation.send',
      params: { ...scope, conversationId: 'owner/' + editor.roleId, messageId: 'g14-correct', body: '更正：改成第二版',
        causeKind: 'correction', causeId: actionId, recipients: [editor], workspace: repo } }, owner, send).status).toBe('received');
    f.post(scope, 'g14-plain', repo, editor);
    f.post(scope, 'g14-ceo', repo, ceo);
    collect(f);

    const live = status(f, editor, { commandId: 'g14-correct' });
    expect(live.processed).toEqual([]);
    expect(live.corrections).toHaveLength(1);
    const [correction] = live.corrections;
    expect(correction).toMatchObject({ commandId: 'g14-correct', message: { messageId: 'g14-correct', role: editor },
      originalAction: { sourceId: actionId } });

    const at = f.write((tx: { commitSequence: number }) => tx.commitSequence);
    const corrected = finish(f.db, 'g14-correct', at), plain = finish(f.db, 'g14-plain', at), other = finish(f.db, 'g14-ceo', at);
    expect(status(f, editor, { commandId: 'g14-correct' })).toMatchObject({ messages: [], processed: [corrected], corrections: [correction] });
    // The live letter of the same conversation stays in messages; the finished one moves to processed.
    expect(status(f, editor, { conversationId: plain.conversationId })).toMatchObject({
      messages: [{ message: { messageId: 'action-origin' } }], processed: [plain], corrections: [] });
    expect(status(f, editor, { conversationId: 'owner/' + editor.roleId })).toMatchObject({ processed: [corrected], corrections: [correction] });
    // Only letters addressed to the target role; a role outside the letters sees no identifiers.
    expect(status(f, editor, { conversationId: other.conversationId }).processed).toEqual([]);
    expect(status(f, ceo, { conversationId: other.conversationId }).processed).toEqual([other]);
    // Same-world roles read each other's letters; a blind reply citing the finished letters seals them from a role outside it.
    const outsider = { ...owner, principal: 'role', subjectId: ceo.roleId };
    expect(status(f, editor, { commandId: 'g14-correct' }, outsider)).toMatchObject({ processed: [corrected], corrections: [correction] });
    f.write((tx: { commitSequence: number }) => put(tx, { domain: 'conversations.blindReply', id: 'g14-blind' }, {
      conversationId: 'g14-jury', replyId: 'g14-blind', memberVersion: 1, author: { ...world, kind: 'role', subjectId: editor.roleId },
      collector: { ...world, kind: 'role', subjectId: editor.roleId }, body: '盲评',
      sourceRefs: [{ holder: host, sourceId: 'g14-plain' }, { holder: host, sourceId: 'g14-correct' }],
      receipt: { commandId: 'g14-blind', commitSequence: tx.commitSequence } }));
    expect(status(f, editor, { commandId: 'g14-correct' }, outsider)).toMatchObject({ messages: [], processed: [], corrections: [] });
    expect(status(f, editor, { conversationId: plain.conversationId }, outsider).processed).toEqual([]);
    expect(status(f, editor, { conversationId: plain.conversationId }).processed).toEqual([plain]);

    // The intervention reader answers the same lookup from the read worker.
    const signal = new AbortController().signal;
    const stream = interventionAssembly.readers['conversation.deliveryStatus']({ protocolMajor: 1, commandId: 'g14-read',
      method: 'conversation.deliveryStatus', target: editor, params: { commandId: 'g14-correct' } },
    { caller: owner, signal, world: () => ({ changed: signal, read: (query: object) => reader.request(query) }) });
    for await (const result of stream) {
      expect(result).toMatchObject({ messages: [], processed: [corrected], corrections: [correction] });
      break;
    }
  } finally {
    await reader.close();
    f.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 5_000);
