import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { dispatchWake, prepareDispatch } from '../../../src/execution/dispatch.js';
import { invalidReportItemId } from '../../../src/execution/ingest.js';
import { recordRoundFailure } from '../../../src/execution/intervene.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { countUnsent, unsentHold, unsentStreakRef } from '../../../src/execution/unsent-streak.js';
import { prepareMailWake, type WakeRequest } from '../../../src/execution/wake.js';
import { systemMessage } from '@rawdesk/owner-inbox/system-messages';
import { account, editor, fixture } from '../../stage-2/task-4/fixture.js';
import { link, running, scope } from '../../stage-2/task-11/fixture.js';
import { repo } from '../../stage-2/task-4/fixture.js';

// Each round fails before the Agent gets anything (the session will not open) and the engine puts the mail back.
function failing() {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.post(scope, 'new', repo, editor);
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  async function failOnce(invalidFormat = false) {
    const request: WakeRequest = f.write(tx => {
      const roleInput = settingsFor(tx, editor, { scope, workspace: repo });
      const { sessionId, occupancyGeneration } = prepareRoleSession(f.db, tx, editor, roleInput, account, { hotReload: true })!;
      const round = { role: editor, sessionId, occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
      return { roleInput, round, tree: { launchId: sessionId, treeId: sessionId, treeGeneration: 1 }, workspace: repo, credentialRefs: [],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 20, windows: [{ windowId: 'w', reservedBps: 1 }],
          basis: { kind: 'estimated', observedAtMs: 1, sourceRef: 'estimate' } } };
    });
    const intent = f.write(tx => prepareMailWake(f.db, tx, f.budget, request));
    expect(intent, 'the returned mail wakes the role again').toBeTruthy();
    const dispatch = f.write(tx => prepareDispatch(tx, intent!, link, 'build'))!;
    await expect(dispatchWake(dispatch, {
      open: async () => { if (invalidFormat) JSON.parse('unframed output'); throw Error('Cannot match ACP session response'); },
      unconfirmed: async failure => { f.write(tx => recordRoundFailure(f.db, tx, failure)); },
    })).rejects.toThrow();
    return request.round.attemptId;
  }
  const marker = () => row('wakeups.mail', editor.roleId)?.status;
  const openNotices = () => f.write(tx => f.db.prepare(`SELECT id FROM current_rows WHERE domain='owner-inbox.item'
    AND value_json->>'$.kind'='execution.invalidReport' AND value_json->>'$.status'='open'`).all().map(r => String(r.id)));
  return { ...f, row, failOnce, marker, openNotices };
}

it('keeps one counted notice for a role whose rounds keep failing to send, and stops re-sending after a few', async () => {
  const f = failing();
  const first = await f.failOnce();
  const notice = invalidReportItemId(first);
  expect(f.openNotices()).toEqual([notice]);
  expect(f.row('owner-inbox.item', notice)).toMatchObject({ body: 'editor 这一轮没能发出去，已放回队列。' });
  expect(f.marker()).toBe('pending');

  const second = await f.failOnce();
  expect(f.openNotices(), 'the second failure counts on the first notice').toEqual([notice]);
  expect(f.row('owner-inbox.item', invalidReportItemId(second))).toBeUndefined();
  expect(f.row('owner-inbox.item', notice)).toMatchObject({ body: 'editor 这一轮没能发出去，已放回队列（连续第 2 次）。' });
  expect(f.row('owner-inbox.systemDetails', notice)).toMatchObject({ attemptId: second, unsentCount: 2, retrying: true, reason: 'Cannot match ACP session response' });
  expect(f.marker()).toBe('pending');

  for (let n = 3; n <= unsentHold; n++) await f.failOnce();
  expect(f.openNotices()).toEqual([notice]);
  expect(f.row('owner-inbox.item', notice)).toMatchObject({ body: `editor 连续 ${unsentHold} 次没能发出去，已停止重试；给它发条消息会再试一次。` });
  expect(f.row('owner-inbox.systemDetails', notice)).toMatchObject({ unsentCount: unsentHold, retrying: false });
  // The mail stays queued for the next round, but nothing wakes the role until new mail arrives.
  expect(f.row('execution.mailInput', JSON.stringify(['new', editor.roleId]))?.attemptId).toBeNull();
  expect(f.marker()).toBe('idle');

  f.post(scope, 'again', repo, editor);
  expect(f.marker(), 'a new message tries once more').toBe('pending');
  await f.failOnce();
  expect(f.row('owner-inbox.item', notice)).toMatchObject({ body: `editor 连续 ${unsentHold + 1} 次没能发出去，已停止重试；给它发条消息会再试一次。` });
  expect(f.marker()).toBe('idle');
});

it('still records a report it could not read on its own attempt', async () => {
  const f = failing();
  const bad = await f.failOnce(true);
  await f.failOnce();
  const unsent = f.openNotices().filter(id => id !== invalidReportItemId(bad));
  expect(f.row('owner-inbox.item', invalidReportItemId(bad))).toMatchObject({ body: 'editor 交回的汇报格式不对，没能记下。' });
  expect(unsent).toHaveLength(1);
  expect(f.row('owner-inbox.item', unsent[0]!)).toMatchObject({ body: 'editor 这一轮没能发出去，已放回队列。' });
});

it('settles the counted notice once a round of the role opens, and tells the owner side it is handled', () => {
  const f = running(false);
  const notice = JSON.stringify(['execution.invalidReport', 'earlier-attempt']);
  f.write(tx => {
    tx.apply({ rows: [{ ref: { domain: 'owner-inbox.item', id: notice }, expectedVersion: 0, next: { version: 1, value: {
      itemId: notice, sourceId: 'earlier-attempt', kind: 'execution.invalidReport', scope: 'world', worldId: editor.worldId,
      sourceRole: editor, conversationId: 'owner/' + editor.roleId, body: 'editor 这一轮没能发出去，已放回队列（连续第 2 次）。',
      status: 'open', visibility: 'owner' } } }] });
    countUnsent(tx, editor, 'earlier-attempt', notice);
    countUnsent(tx, editor, 'later-attempt', JSON.stringify(['execution.invalidReport', 'later-attempt']));
  });
  expect(f.row('execution.unsentStreak', editor.roleId)).toMatchObject({ itemId: notice, count: 2 });
  f.accept(f.frame, false);
  f.openV2();
  expect(f.row(unsentStreakRef(editor.roleId).domain, editor.roleId)).toMatchObject({ count: 0 });
  const settled = f.row('owner-inbox.item', notice);
  expect(settled).toMatchObject({ status: 'resolved', body: 'editor 已恢复，来信已发出。' });
  const message = f.write(tx => systemMessage(tx, settled as Parameters<typeof systemMessage>[1]));
  expect(message?.details).toMatchObject({ handled: true });
});
