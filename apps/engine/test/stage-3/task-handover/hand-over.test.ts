// Boss 2026-12-09: a round whose result went unrecorded goes to the role's own Agent, not to the boss.
// Its letters come back in the role's next round after a note; the boss gets no card.
import { expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { mailWakeupRef } from '@rawdesk/wakeups/mail';
import { markUnconfirmed } from '../../../src/execution/dispatch.js';
import { handOverOrphanedRounds, handOverRound } from '../../../src/execution/hand-over.js';
import { placementCommands, placementWorker } from '../../../src/execution/handoff-worker.js';
import { invalidReportItemId } from '../../../src/execution/ingest.js';
import { reconcileAction } from '../../../src/execution/provider-requests.js';
import { deliveryRef } from '../../../src/execution/wake.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { account, editor, fixture, host, owner, repo, world } from '../../stage-2/task-4/fixture.js';
import { scope } from '../../stage-2/task-11/fixture.js';

function setup(f = fixture()) {
  onTestFinished(() => f.db.close());
  const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
  const cards = () => f.db.prepare(`SELECT id FROM current_rows WHERE domain='owner-inbox.item'
    AND value_json ->> '$.kind'='execution.invalidReport' AND value_json ->> '$.status'='open'`).all();
  const wake = () => row(mailWakeupRef(editor).domain, mailWakeupRef(editor).id)?.status;
  return { ...f, row, cards, wake };
}

it('gives a round whose result went unrecorded to the role\'s next round with a note, and shows the boss nothing', () => {
  const f = setup();
  f.post(scope, 'first-letter', repo, editor);
  const lost = f.open(editor, scope, repo);
  const id = lost.round.attemptId;
  f.write(tx => markUnconfirmed(tx, { attemptId: id, reason: 'Driver connection closed' }));
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'needsReconciliation' });
  expect(f.cards()).toEqual([]);

  expect(f.write(tx => handOverRound(f.db, tx, id))).toBe('handedOver');
  const delivery = deliveryRef('first-letter', editor.roleId).id;
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'terminated' });
  expect(f.row('execution.mailInput', delivery)?.attemptId).toBeNull();
  expect(['queued', 'nextRound']).toContain(f.row('conversations.roundDelivery', delivery)?.state);
  expect(f.row('conversations.roundDelivery', delivery)).not.toHaveProperty('round');
  expect(f.row('execution.handOver', delivery)).toMatchObject({ fromAttemptId: id, count: 1, reason: 'Driver connection closed' });
  expect(f.wake()).toBe('pending');
  // What the lost round did outside stays unknown; checking it is the Agent's.
  expect(execute(f.writer, { protocolMajor: 1, target: editor, method: 'actions.reconcile', commandId: 'check',
    params: { round: lost.round, disposition: 'check', originalRequestId: id } }, owner, reconcileAction(f.db)))
    .toMatchObject({ result: { state: 'unknown', sourceRef: JSON.stringify(['execution.lostRound', id]) } });

  // The next round opens with the note, then the letter itself.
  const next = f.open(editor, scope, repo);
  expect(next.intent.messageIds).toEqual(['first-letter']);
  expect(next.frame.inputs).toHaveLength(2);
  expect(next.frame.inputs[0]).toMatchObject({ kind: 'occurrence', scope,
    prompt: expect.stringMatching(/^RawDesk 提示：下面这条消息之前已经交给过这个岗位.*\n- first-letter\n.*做过的不要重做，没做完的接着做。$/s) });
  expect(next.frame.inputs[1]).toMatchObject({ messageId: 'first-letter' });

  // Lost again, the letter goes back but no longer wakes the role by itself.
  f.write(tx => markUnconfirmed(tx, { attemptId: next.round.attemptId, reason: 'Driver connection closed' }));
  f.write(tx => handOverRound(f.db, tx, next.round.attemptId));
  expect(f.row('execution.handOver', delivery)).toMatchObject({ fromAttemptId: next.round.attemptId, count: 2 });
  expect(f.wake()).not.toBe('pending');
  // The role's next wake carries it again, with the note for it alone.
  f.post(scope, 'second-letter', repo, editor);
  const third = f.open(editor, scope, repo);
  expect(third.intent.messageIds).toEqual(['first-letter', 'second-letter']);
  const note = third.frame.inputs[0] as { kind: string; prompt: string };
  expect(note.kind).toBe('occurrence');
  expect(note.prompt).toContain('- first-letter');
  expect(note.prompt).not.toContain('second-letter');
  expect(f.cards()).toEqual([]);
});

it('carries the note again when the round that carried it never went out', () => {
  const f = setup();
  f.post(scope, 'letter', repo, editor);
  const lost = f.open(editor, scope, repo);
  f.write(tx => markUnconfirmed(tx, { attemptId: lost.round.attemptId, reason: 'Driver connection closed' }));
  f.write(tx => handOverRound(f.db, tx, lost.round.attemptId));
  const unsent = f.open(editor, scope, repo);
  expect(unsent.frame.inputs[0]).toMatchObject({ kind: 'occurrence' });
  // This round never used its permit, so it never reached the Agent: the letter and its note come back together.
  const use = { domain: 'budget.permitUse', id: unsent.frame.permit.permitId };
  f.write(tx => tx.apply({ deletes: [{ ref: use, expectedVersion: tx.readRow(use)!.version }] }));
  f.write(tx => markUnconfirmed(tx, { attemptId: unsent.round.attemptId, reason: 'socket refused' }));
  expect(f.row('occupancy.attempt', unsent.round.attemptId)).toMatchObject({ state: 'released' });
  const again = f.open(editor, scope, repo);
  expect(again.intent.messageIds).toEqual(['letter']);
  expect(again.frame.inputs[0]).toMatchObject({ kind: 'occurrence', prompt: expect.stringContaining('- letter') });
});

it('hands a round left starting by a reset to the incoming session', async () => {
  const f = setup(fixture(openWorldDatabase({ path: ':memory:', world })));
  const writer = worldTransactions(f.db, world, checkPlacementWrite);
  let accountRef = '';
  writer.commit({ protocolMajor: 1, commandId: 'register', method: 'test.register', target: world, params: {} }, owner, tx => {
    const registered = registerAccount(tx, { execution: host, driverId: 'claude', configRef: 'c', authMode: 'subscription' });
    tx.apply(registered.changes);
    accountRef = registered.result.accountRef;
    return { commandId: 'register', commitSequence: tx.commitSequence, result: {}, status: 'applied' };
  });
  const handlers = placementCommands(f.db, {
    resolveTarget: () => ({ ...account, accountRef, driverId: 'claude', workspace: repo,
      carry: { configurationDigest: 'c', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256, toolDescriptions: 'memory.graph' } }),
    canReadArtifact: () => true, closeWorker: async () => {},
  } as never);
  expect(execute(writer, { protocolMajor: 1, commandId: 'start', target: editor, method: 'occupancy.start',
    params: { occupancyGeneration: 0, selection: { accountRef, model: account.model } } }, owner, handlers['occupancy.start']!).status).toBe('applied');
  // The boss's letter went to the CLI, and the boss reset the session before the round reported back.
  f.post(scope, 'what-does-it-say', repo, editor);
  const starting = f.open(editor, scope, repo, false, { ...account, accountRef });
  expect(f.row('occupancy.attempt', starting.round.attemptId)).toMatchObject({ state: 'starting', inputState: 'possiblySent' });
  const reset = execute(writer, { protocolMajor: 1, commandId: 'reset', target: editor, method: 'occupancy.reset',
    params: { occupancyGeneration: starting.round.occupancyGeneration } }, owner, handlers['occupancy.reset']!);
  if ('error' in reset) throw reset.error;
  await placementWorker(f.db, worldCommit(writer, world, owner), async () => {}).resume((reset.result as { handoffId: string }).handoffId);
  // The engine closing the round's connection afterwards finds it already handed over: still no card.
  f.write(tx => markUnconfirmed(tx, { attemptId: starting.round.attemptId, reason: 'Driver connection closed' }));

  const delivery = deliveryRef('what-does-it-say', editor.roleId).id;
  expect(f.row('occupancy.attempt', starting.round.attemptId)).toMatchObject({ state: 'terminated' });
  expect(f.row('execution.mailInput', delivery)?.attemptId).toBeNull();
  expect(f.row('conversations.roundDelivery', delivery)).toMatchObject({ state: 'nextRound' });
  expect(f.cards()).toEqual([]);
  expect(f.wake()).toBe('pending');
  const incoming = f.open(editor, scope, repo, false, { ...account, accountRef });
  expect(incoming.round.occupancyGeneration).toBe(starting.round.occupancyGeneration + 1);
  expect(incoming.intent.messageIds).toEqual(['what-does-it-say']);
  expect(incoming.frame.inputs[0]).toMatchObject({ kind: 'occurrence', prompt: expect.stringContaining('- what-does-it-say') });
});

it('at start, hands over a round an earlier engine left unknown once its host is lost, and resolves its old card', () => {
  const f = setup();
  f.post(scope, 'orphan', repo, editor);
  const lost = f.open(editor, scope, repo);
  const id = lost.round.attemptId;
  f.write(tx => markUnconfirmed(tx, { attemptId: id, reason: 'Driver connection closed' }));
  // A card an earlier engine raised for this round.
  f.write(tx => tx.apply({ rows: [{ ref: { domain: 'owner-inbox.item', id: invalidReportItemId(id) }, expectedVersion: 0, next: { version: 1,
    value: { itemId: invalidReportItemId(id), kind: 'execution.invalidReport', status: 'open', visibility: 'owner', body: 'old', sourceId: id } } }] }));
  const commit = worldCommit(f.writer, world, owner);
  // The round's own connection could come back: nothing moves yet.
  handOverOrphanedRounds(f.db, commit);
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'needsReconciliation' });
  f.write(tx => tx.apply({ rows: [{ ref: { domain: 'execution.reconnect', id }, expectedVersion: 0, next: { version: 1, value: { hostLost: true } } }] }));
  handOverOrphanedRounds(f.db, commit);
  expect(f.row('occupancy.attempt', id)).toMatchObject({ state: 'terminated' });
  expect(f.row('execution.mailInput', deliveryRef('orphan', editor.roleId).id)?.attemptId).toBeNull();
  expect(f.row('owner-inbox.item', invalidReportItemId(id))).toMatchObject({ status: 'resolved' });
  expect(f.cards()).toEqual([]);
});
