import { expect, it, onTestFinished } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { settleRound } from '@rawdesk/command-runtime/admit-round';
import { priceTableRef } from '@rawdesk/command-runtime/pricing-ports';
import type { AccountingSnapshot } from '@rawdesk/contracts/accounting';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { UsageReading } from '@rawdesk/contracts/round';
import type { Assignment, Worktree } from '@rawdesk/contracts/work';
import { priceCatalog } from '@rawdesk/budget/prices';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { BUILTIN_RAW_ROLE_ID } from '@rawdesk/organization/world';
import { nextMailSelection } from '../../src/execution/wake.js';
import { worktrees } from '@rawdesk/workspaces/trees';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { applyPendingCollection, readPendingChanges, resolvePendingChange } from '../../src/memory/consume-final.js';
import { mailEvidence } from '../../src/memory/mail-evidence.js';
import { worldMutations } from '../../src/execution/world-commands.js';
import { letterCompletion } from '../../src/runtime/final-collection.js';
import { sessionReadContext, worldReaders } from '../../src/runtime/readers.js';
import { mailHandlers } from '../../src/server.js';
import { account, business, ceo, editor, fixture, host, owner, repo, shop, studio, world } from '../stage-2/task-4/fixture.js';

function createFrozenScopeHarness() {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  onTestFinished(() => db.close());
  const f = fixture(db);
  const mail = mailHandlers(world);
  const mutations = worldMutations(db, mail, caller => caller.principal === 'owner');
  const snap = snapshotReader(db);
  const budgetReader = worldReaders({ instance: host, launch: 'unit' } as never, { localOwner: () => true } as never, {} as never)['budget.read']!;

  let seq = 0;
  const cmdId = (prefix: string) => `${prefix}-${++seq}`;

  const roundAccount = f.write(tx => {
    f.configure(tx, { ...world, roleId: BUILTIN_RAW_ROLE_ID }, { scope: 'world', worldId: world.worldId }, 'RAW', 1);
    const reg = registerAccount(tx, { driverId: 'claude', authMode: 'subscription', configRef: 'cfg-local', execution: host });
    tx.apply(reg.changes);
    const table = {
      vendor: 'claude',
      currency: 'USD',
      version: 'v1',
      effectiveFromMs: 0,
      sourceRef: 'prices/v1',
      models: [{ model: account.model, rates: { input: 1000, output: 2000, cacheRead: 100, cacheCreation: 100 } }],
    };
    tx.apply({
      rows: [
        { ref: priceTableRef(table), expectedVersion: 0, next: { version: 1, value: table } },
        { ref: priceCatalog('claude', 'USD'), expectedVersion: 0, next: { version: 1, value: { tableIds: [priceTableRef(table).id] } } },
      ],
    });
    return { ...account, accountRef: reg.result.accountRef };
  });

  async function readNodeBudget(scopeId: string): Promise<AccountingSnapshot> {
    const cmd: WireCommandEnvelope = {
      protocolMajor: 1,
      commandId: cmdId('budget-read'),
      method: 'budget.read',
      target: world,
      params: { scope: 'node', worldId: world.worldId, scopeId },
    };
    const ctx = { ...sessionReadContext(world, async query => snap(query)), caller: owner };
    for await (const view of budgetReader(cmd, ctx)) return view as AccountingSnapshot;
    throw new Error(`No budget.read result for node ${scopeId}`);
  }

  async function readDomainRow<T>(domain: string, id: string): Promise<T | undefined> {
    const view = await snap({ domains: [domain] });
    return view.rows.find(row => row.ref.domain === domain && row.ref.id === id)?.row.value as T | undefined;
  }

  function reconcilePendingOriginals() {
    const pending = readPendingChanges(db);
    if (!pending.length) return;
    const unexpected = () => { throw new Error('Unexpected pending source handler'); };
    const entries = pending.map(item => resolvePendingChange(db, item, {
      mail: mailEvidence(db, world.worldId),
      round: unexpected,
      owner: () => ({ ...world, kind: 'owner', subjectId: 'owner' }),
      approval: unexpected,
      event: () => [],
    }));
    const outcome = f.write(tx => applyPendingCollection(db, world, tx, entries));
    expect(outcome.failed).toEqual([]);
  }

  function moveEditorToNodeB(expectedVersion = 1) {
    const res = execute(f.writer, {
      protocolMajor: 1,
      commandId: cmdId('move-editor'),
      method: 'organization.update',
      target: world,
      expectedVersion,
      params: {
        subject: { kind: 'role', id: editor.roleId },
        changes: { executionScope: business('b'), defaultRoot: shop },
      },
    }, owner, mutations['organization.update']);
    expect(res.status).toBe('applied');
  }

  function runRealLetterCompletion() {
    const letters = letterCompletion(db, world);
    const completed = [];
    while (letters.queued()) completed.push(...letters.complete(f.writer, owner).completed);
    return completed;
  }

  function startAndConsumeOpenRoundOnNodeA(messageId = 'open-msg') {
    expect(f.post(business('a'), messageId, studio, editor).status).toBe('received');
    const opened = f.open(editor, business('a'), studio, true, roundAccount);
    f.accept(opened.frame);
    return opened;
  }

  return {
    db, f, mutations, roundAccount, readNodeBudget, readDomainRow,
    reconcilePendingOriginals, moveEditorToNodeB, runRealLetterCompletion, startAndConsumeOpenRoundOnNodeA,
  };
}

it('bills frozen nodeA on settlement and late cost correction after cross-node move and real letterCompletion mail deletion', async () => {
  const h = createFrozenScopeHarness();
  const opened = h.startAndConsumeOpenRoundOnNodeA('open-msg');

  h.reconcilePendingOriginals();
  h.moveEditorToNodeB();
  const deleted = h.runRealLetterCompletion();
  expect(deleted.map(c => c.messageId)).toContain('open-msg');
  expect(await h.readDomainRow('conversations.message', 'open-msg')).toBeUndefined();
  expect(await h.readDomainRow('conversations.delivery', JSON.stringify(['open-msg', editor.roleId]))).toBeUndefined();

  // Settle the in-flight round after editor moved to nodeB and its opening letter was purged.
  h.f.write(tx => {
    const { round } = opened.frame.permit.binding;
    const finishRef = 'finish/' + round.attemptId;
    tx.apply(settleRound(tx, h.f.budget, opened.frame.permit.consumptionId, {
      header: opened.frame.header,
      kind: 'driver.terminal',
      target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 },
      state: 'completed',
      sourceRef: finishRef,
      reading: {
        consumptionId: opened.frame.permit.consumptionId,
        sourceId: finishRef,
        sourceSequence: 1,
        model: account.model,
        pricingVersion: 'v1',
        tokens: { input: 20_000, output: 0, cacheRead: 0, cacheCreation: 0 },
        basis: { kind: 'reported', sourceRef: finishRef, observedAtMs: 1_000 },
      },
    }));
  });

  const nodeAAfterSettle = await h.readNodeBudget('a');
  const nodeBAfterSettle = await h.readNodeBudget('b');
  expect(nodeAAfterSettle.node).toMatchObject({ scope: { kind: 'node', scopeId: 'a' }, used: 20, reserved: 0, correction: 0 });
  expect(nodeBAfterSettle.node).toMatchObject({ scope: { kind: 'node', scopeId: 'b' }, used: 0, reserved: 0, correction: 0 });

  // Apply a post-settlement usage correction; billing delta must still land on frozen nodeA, never nodeB.
  const correctionReading: UsageReading = {
    consumptionId: opened.frame.permit.consumptionId,
    sourceId: 'finish/' + opened.frame.permit.binding.round.attemptId,
    sourceSequence: 2,
    model: account.model,
    pricingVersion: 'v1',
    tokens: { input: 100_000, output: 0, cacheRead: 0, cacheCreation: 0 },
    basis: { kind: 'reported', sourceRef: 'late-meter-corr', observedAtMs: 5_000 },
  };
  h.f.write(tx => tx.apply(h.f.budget.correct(tx, correctionReading)));

  const nodeAAfterCorr = await h.readNodeBudget('a');
  const nodeBAfterCorr = await h.readNodeBudget('b');
  expect(nodeAAfterCorr.node).toMatchObject({ scope: { kind: 'node', scopeId: 'a' }, used: 100, reserved: 0, correction: 80 });
  expect(nodeBAfterCorr.node).toMatchObject({ scope: { kind: 'node', scopeId: 'b' }, used: 0, reserved: 0, correction: 0 });
});

it('keeps pre-move nodeA assignment and worktree isolated from post-move nodeB work after mail deletion', async () => {
  const h = createFrozenScopeHarness();
  const opened = h.startAndConsumeOpenRoundOnNodeA('open-work');
  const offerRes = h.f.offer(business('a'), 'assn-msg-a', repo, editor, ceo);
  expect(offerRes.status).toBe('applied');
  const offered = (offerRes as unknown as { result: { assignment: Assignment } }).result.assignment;

  const treeA: Worktree = {
    worktreeId: 'wt-node-a',
    assignmentId: offered.assignmentId,
    state: 'active',
    version: 1,
    worker: editor,
    holder: host,
    baseCommit: 'a'.repeat(40),
    checkout: { workspace: { ...repo, relativePath: '.wt-a' }, volumeId: 'vol-a', fileId: 'f-wt-a' },
    repository: { workspace: repo, volumeId: 'vol-a', fileId: 'f-repo-a' },
  };
  h.f.write(tx => tx.apply(worktrees.record(tx, treeA, 0)));

  h.reconcilePendingOriginals();
  h.moveEditorToNodeB();
  const completed = h.runRealLetterCompletion();
  expect(completed.map(c => c.messageId)).toContain('open-work');
  expect(await h.readDomainRow('conversations.message', 'open-work')).toBeUndefined();

  // Frozen round settlement still bills nodeA, while pre-move assignment and worktree stay pinned to nodeA/repo
  // and even executing the queued pre-move offer resolves to frozen nodeA/repo after the move.
  h.f.finish(opened.frame);
  const storedAssn = await h.readDomainRow<Assignment>('assignments.assignment', offered.assignmentId);
  const storedTree = await h.readDomainRow<Worktree>('workspaces.worktree', 'wt-node-a');
  expect(storedAssn).toMatchObject({ scope: 'node', scopeId: 'a', workspace: repo });
  expect(storedTree).toMatchObject({ repository: { workspace: repo }, state: 'active' });

  const queuedOfferRound = h.f.open(editor, business('a'), repo, true, h.roundAccount);
  h.f.accept(queuedOfferRound.frame);
  h.f.finish(queuedOfferRound.frame);

  // New mail and round for the moved role resolve cleanly to nodeB/shop without touching nodeA's ledger or assignment.
  expect(h.f.post(business('b'), 'post-move-msg', shop, editor).status).toBe('received');
  const selectionAfterMove = h.f.write(tx => nextMailSelection(h.db, tx, editor));
  expect(selectionAfterMove).toEqual({ scope: business('b'), workspace: shop });
  const movedRound = h.f.open(editor, business('b'), shop, true, h.roundAccount);
  h.f.accept(movedRound.frame);
  h.f.finish(movedRound.frame);

  expect((await h.readNodeBudget('a')).node).toMatchObject({ used: 40, reserved: 0 });
  expect((await h.readNodeBudget('b')).node).toMatchObject({ used: 20, reserved: 0 });
});

it('preserves historical nodeA budget.read figures after nodeA is archived post-move and mail deletion', async () => {
  const h = createFrozenScopeHarness();
  const opened = h.startAndConsumeOpenRoundOnNodeA('open-archive');

  h.reconcilePendingOriginals();
  h.moveEditorToNodeB();
  const completed = h.runRealLetterCompletion();
  expect(completed.map(c => c.messageId)).toContain('open-archive');

  h.f.finish(opened.frame);
  expect((await h.readNodeBudget('a')).node).toMatchObject({ used: 20, reserved: 0 });

  const archiveRes = execute(h.f.writer, {
    protocolMajor: 1,
    commandId: 'archive-node-a',
    method: 'organization.archive',
    target: world,
    expectedVersion: 1,
    params: { subject: { kind: 'node', id: 'a' } },
  }, owner, h.mutations['organization.archive']);
  expect(archiveRes.status).toBe('applied');

  // Historical readings remain queryable through production budget.read after nodeA is archived,
  // while new dispatches targeting archived nodeA are rejected.
  expect((await h.readNodeBudget('a')).node).toMatchObject({ scope: { kind: 'node', scopeId: 'a' }, used: 20, reserved: 0 });
  expect(h.f.offer(business('a'), 'assn-after-archive', studio, editor, ceo)).toMatchObject({
    status: 'failed',
    error: { code: 'INVALID_ARGUMENT', location: 'params.scope.scopeId' },
  });
});
