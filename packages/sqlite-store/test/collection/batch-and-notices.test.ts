import { expect, it } from 'vitest';
import { census, changed, completion, editor, tables, world } from '../stage-3/task-3g-15/fixture.js';

const load = (path: string) => import(new URL('../../../../' + path, import.meta.url).href);
const [task11, intervene, { batchRef }, { readApprovalCard }, { readGroupMailbox }] = await Promise.all([
  'apps/engine/test/stage-2/task-11/fixture.ts', 'apps/engine/src/execution/intervene.ts', 'apps/engine/src/execution/ingest.ts',
  'packages/command-runtime/src/managed-action.ts', 'packages/sqlite-store/src/group-read.ts',
].map(load));
const { running, requested, link, header, scope } = task11;
const gone = { reviews: 0, message: 0, deliveries: 0, roundDeliveries: 0, inputs: 0, ordinals: 0, completions: 1 };
const ownerViewer = { author: { ...world, kind: 'owner', subjectId: 'owner' }, trustedOwner: true };

it('deletes the consumed letter of a two-letter batch first; the other letter and a late duplicate report each consume once', () => {
  const f = running();
  const complete = completion(f.db, f.writer);
  expect(complete()).toMatchObject([{ messageId: 'start' }]);
  f.post(scope, 'i1', f.frame.workspace, editor);
  f.post(scope, 'i2', f.frame.workspace, editor);
  const frame = f.write((tx: unknown) => intervene.takeHarnessMail(f.db, tx, f.round, link, 'inRound'));
  const promptId = frame.header.requestId;
  f.write((tx: unknown) => intervene.recordMailSend(tx, frame, { state: 'vendorAccepted', sourceRef: 'host/accepted' }));
  expect(complete()).toEqual([]);
  const consumed = (requestId: string, messageIds: string[], evidenceRef: string) => f.report({ kind: 'driver.consumed',
    header: header(requestId), target: f.target, vendorRequestId: promptId, messageIds, evidenceRef });

  consumed('i1-consumed', ['i1'], 'ev/i1');
  expect(complete()).toMatchObject([{ messageId: 'i1', deletedRows: 4 }]);
  expect(census(f.db, 'i1')).toEqual(gone);
  expect(census(f.db, 'i2')).toMatchObject({ message: 1, deliveries: 1, roundDeliveries: 1, inputs: 1, completions: 0 });
  expect(f.row(batchRef(promptId).domain, promptId).letters).toEqual({ i1: { state: 'consumed', evidenceRef: 'ev/i1' },
    i2: { state: 'vendorAccepted', evidenceRef: 'host/accepted' } });

  // The other letter's report repeats the deleted one; the batch keeps the first evidence and nothing comes back.
  consumed('i2-consumed', ['i2', 'i1'], 'ev/i2');
  expect(complete()).toMatchObject([{ messageId: 'i2', deletedRows: 4 }]);
  expect([census(f.db, 'i1'), census(f.db, 'i2')]).toEqual([gone, gone]);
  const batch = f.row(batchRef(promptId).domain, promptId);
  expect(batch.letters).toEqual({ i1: { state: 'consumed', evidenceRef: 'ev/i1' }, i2: { state: 'consumed', evidenceRef: 'ev/i2' } });
  // A later late report of the deleted letter only files its own report record.
  const settled = tables(f.db);
  consumed('i1-late', ['i1'], 'ev/late');
  expect(complete()).toEqual([]);
  const [reports, versions] = settled['current_rows/execution.report'] as [number, number];
  expect(changed(settled, tables(f.db))).toEqual({
    'current_rows/execution.report': [[reports, versions], [reports + 1, versions + 1]],
    memory_fact_ordinals: [settled.memory_fact_ordinals, (settled.memory_fact_ordinals as number) + 1],
  });
  expect(f.row(batchRef(promptId).domain, promptId)).toEqual(batch);
});

it('deletes a zero-recipient approval notice once its memory is in and keeps the approval, its inbox item and the original request', () => {
  const f = running();
  const complete = completion(f.db, f.writer);
  complete();
  requested(f);
  const notice = f.action.binding.mailbox.messageId;
  const letter = f.row('conversations.message', notice);
  expect(letter).toMatchObject({ recipients: [] });
  const approvalId = 'approval/' + f.action.binding.actionId;
  const lookup = (_tx: unknown, actionId: string) => actionId === f.action.binding.actionId ? f.action : undefined;
  const card = f.write((tx: unknown) => readApprovalCard(tx, { approvalId }, f.owner ?? { source: world, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, lookup, 1000));
  const before = tables(f.db);
  expect(complete()).toMatchObject([{ messageId: notice, deletedRows: 1 }]);
  expect(census(f.db, notice)).toEqual(gone);
  expect(changed(before, tables(f.db))).toEqual({
    'current_rows/conversations.message': [[1, 1], undefined],
    memory_fact_ordinals: [before.memory_fact_ordinals, (before.memory_fact_ordinals as number) - 1],
    mail_completion_reviews: [1, 0],
    memory_message_completions: [before.memory_message_completions, (before.memory_message_completions as number) + 1],
  });
  // The approval, the owner's card and the original request do not depend on the notice.
  expect(f.write((tx: unknown) => readApprovalCard(tx, { approvalId }, { source: world, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, lookup, 1000))).toEqual(card);
  expect(f.row('approvals.mailOrigin', f.action.binding.actionId)).toMatchObject({ messageId: notice, body: letter.body });
  // The owner's chat still shows the notice, verbatim, from memory, marked processed.
  const page = readGroupMailbox(f.db, ownerViewer, { role: editor, conversationId: letter.conversationId });
  expect(page.entries.find((entry: any) => entry.kind === 'message' && entry.value.messageId === notice))
    .toMatchObject({ value: { body: letter.body }, mailState: 'processed' });
});
