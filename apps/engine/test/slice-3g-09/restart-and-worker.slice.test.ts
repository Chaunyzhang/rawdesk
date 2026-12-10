import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ledgerId } from '@rawdesk/budget/limits';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { originalId } from '@rawdesk/memory/originals';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { confirmTree, markUnconfirmed } from '../../src/execution/dispatch.js';
import { ingestInterventionReport } from '../../src/execution/intervene.js';
import { reconcileAction } from '../../src/execution/provider-requests.js';
import { collectControlEvent, readRoundActivity } from '../../src/execution/round-activity.js';
import { liveBoundaryBlockers } from '../../src/execution/wait-boundary.js';
import { available, deliveryRef, nextMailSelection, openInputRef, put, type RoundBatch } from '../../src/execution/wake.js';
import { applyPendingCollection, readPendingChanges, resolvePendingChange } from '../../src/memory/consume-final.js';
import { mailEvidence } from '../../src/memory/mail-evidence.js';
import { ceo, editor, fixture, host, owner, repo, studio, world } from '../stage-2/task-4/fixture.js';
import { header, scope } from '../stage-2/task-11/fixture.js';

function flushPendingMemory(f: ReturnType<typeof fixture>) {
  const unexpected = () => { throw new Error('Unexpected pending source'); };
  const evidence: Parameters<typeof resolvePendingChange>[2] = {
    mail: mailEvidence(f.db, world.worldId),
    round(source) {
      const row = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence' AND id=?")
        .get(source.sourceId) as { value_json?: unknown } | undefined;
      if (!row?.value_json) throw new Error('Missing finalEvidence for ' + source.sourceId);
      const { kind, body, scopeId, worldId, scope: s, occurredAtMs, conversationId, author, approvalAction } =
        JSON.parse(String(row.value_json)) as OriginalRecord & { approvalAction?: OriginalSource };
      if (kind !== 'result' && kind !== 'action') throw new Error('Invalid round source');
      return {
        kind,
        ...(approvalAction && { approvalAction }),
        context: {
          body,
          ...(scopeId !== undefined && { scopeId }),
          scope: s,
          worldId,
          occurredAtMs,
          ...(conversationId !== undefined && { conversationId }),
          author: author ?? { ...world, kind: 'role', subjectId: source.round.role.roleId },
        },
      };
    },
    owner: unexpected,
    approval: unexpected,
    event: () => [],
  };
  const pending = readPendingChanges(f.db);
  if (!pending.length) return;
  const entries = pending.map(change => resolvePendingChange(f.db, change, evidence));
  f.write(tx => applyPendingCollection(f.db, world, tx, entries));
}

function deleteConsumedOriginMail(f: ReturnType<typeof fixture>, tempWorker: RoleAddress) {
  const originPair = deliveryRef('w-origin', tempWorker.roleId).id;
  f.db.prepare("DELETE FROM current_rows WHERE domain='execution.mailInput' AND id=?").run(originPair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.roundDelivery' AND id=?").run(originPair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.delivery' AND id=?").run(originPair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.message' AND id=?").run('w-origin');
}

function createRestartHarness(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const dbPath = join(dir, 'world.sqlite');
  let f = fixture(openWorldDatabase({ path: dbPath, world }));
  const tempWorker: RoleAddress = { ...world, roleId: 'slice-temp-worker' };
  const sibling: RoleAddress = { ...world, roleId: 'slice-sibling' };
  const checkout = { ...repo, relativePath: 'worktrees/slice-worker' };
  const originBody = '仅存记忆的正文-不得复制';

  const unused = () => { throw new Error('No external service expected'); };
  const assignments = assignmentHandlers({ settingsFor: unused, sessions: { revoke: unused }, artifacts: { registered: unused } });
  f.write(tx => {
    f.configure(tx, tempWorker, scope, '临时专家', 1);
    f.configure(tx, sibling, scope, '同僚', 1);
    put(tx, { domain: 'organization.worker', id: tempWorker.roleId }, {
      role: tempWorker, initiatorRole: ceo, commandId: 'spawn-temp', archived: false,
      version: 1, baseRoleId: 'editor', ...scope, displayName: '临时专家',
    });
  });

  const offer = execute(f.writer, {
    commandId: 'w-origin', protocolMajor: 1, method: 'assignments.dispatch', target: ceo,
    params: { ...scope, conversationId: 'offers', offeredTo: tempWorker, messageId: 'w-origin', body: originBody, workspace: checkout },
  }, owner, assignments['assignments.dispatch']);
  expect(offer.status).toBe('applied');
  if (!('result' in offer)) throw offer.error;
  const assignmentId = (offer.result as AssignmentView).assignment.assignmentId;
  expect(f.post(scope, 'w-batch-2', checkout, tempWorker).status).toBe('received');
  flushPendingMemory(f);

  const round1 = f.open(tempWorker, scope, checkout);
  expect(round1.intent.messageIds).toEqual(['w-origin', 'w-batch-2']);
  const target1: D.VendorRoundRef = { round: round1.round, vendorSessionId: round1.round.sessionId, vendorConnectionGeneration: 1 };
  const link1 = { local: host, peer: host, ...round1.frame.header };
  f.write(tx => confirmTree(tx, round1.round.attemptId, link1, {
    kind: 'tree.identity', tree: round1.frame.tree, header: round1.frame.header, challenge: 'nonce',
    bootId: 'b', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
    agent: { pid: 41, parentPid: 1, processGroupId: 1, startedAtUnixMicros: 1 },
    proxy: { pid: 1, parentPid: 1, processGroupId: 1, startedAtUnixMicros: 1 },
  }));

  f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link1, round1.frame.tree, {
    kind: 'driver.accepted', header: header('slice-acc'), target: target1, vendorRequestId: 'slice-open-req',
    messageIds: ['w-origin', 'w-batch-2'], evidenceRef: 'ev/slice-acc',
  }));

  return {
    get f() { return f; },
    reopen() {
      f.db.close();
      f = fixture(openWorldDatabase({ path: dbPath, world }));
      return f;
    },
    tempWorker,
    sibling,
    checkout,
    originBody,
    assignmentId,
    round1,
    target1,
    link1,
    cleanup() {
      f.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

it('keeps duplicate consumed reports idempotent after reopen with deleted mail rows', () => {
  const h = createRestartHarness('rawdesk-slice-3g09-reopen-');
  try {
    h.f.write(tx => ingestInterventionReport(h.f.db, tx, h.f.budget, h.link1, h.round1.frame.tree, {
      kind: 'driver.consumed', header: header('slice-con-1'), target: h.target1, vendorRequestId: 'slice-open-req',
      messageIds: ['w-origin'], evidenceRef: 'ev/slice-con-1',
    }));
    deleteConsumedOriginMail(h.f, h.tempWorker);

    const reopened = h.reopen();
    reopened.write(tx => ingestInterventionReport(reopened.db, tx, reopened.budget, h.link1, h.round1.frame.tree, {
      kind: 'driver.consumed', header: header('slice-dup-1'), target: h.target1, vendorRequestId: 'slice-open-req',
      messageIds: ['w-origin'], evidenceRef: 'ev/slice-dup-1',
    }));

    expect(available(reopened.db, h.tempWorker)).toEqual([]);
    expect((reopened.write(tx => tx.readRow(openInputRef(h.round1.round.attemptId))?.value) as RoundBatch | undefined)?.letters?.['w-origin'])
      .toEqual({ state: 'consumed', evidenceRef: 'ev/slice-con-1' });
    expect(reopened.write(tx => liveBoundaryBlockers(reopened.db, tx, h.target1).map(b => b.requestId))).toEqual(['w-batch-2']);

    reopened.write(tx => ingestInterventionReport(reopened.db, tx, reopened.budget, h.link1, h.round1.frame.tree, {
      kind: 'driver.consumed', header: header('slice-con-2'), target: h.target1, vendorRequestId: 'slice-open-req',
      messageIds: ['w-batch-2'], evidenceRef: 'ev/slice-con-2',
    }));
    expect(execute(reopened.writer, {
      protocolMajor: 1, target: h.tempWorker, commandId: randomUUID(), method: 'actions.reconcile',
      params: { originalRequestId: 'slice-open-req', disposition: 'check', round: h.round1.round },
    }, owner, reconcileAction(reopened.db))).toMatchObject({ result: { state: 'confirmed', sourceRef: 'ev/slice-con-1' } });
    reopened.write(tx => ingestInterventionReport(reopened.db, tx, reopened.budget, h.link1, h.round1.frame.tree, {
      kind: 'driver.terminal', header: header('slice-term-1'), target: h.target1, state: 'completed', sourceRef: 'term/slice-1',
    }));
  } finally {
    h.cleanup();
  }
});

it('exhausts budget without killing active rounds after reopen', () => {
  const h = createRestartHarness('rawdesk-slice-3g09-budget-');
  try {
    h.f.write(tx => ingestInterventionReport(h.f.db, tx, h.f.budget, h.link1, h.round1.frame.tree, {
      kind: 'driver.consumed', header: header('slice-con-all'), target: h.target1, vendorRequestId: 'slice-open-req',
      messageIds: ['w-origin', 'w-batch-2'], evidenceRef: 'ev/slice-con-all',
    }));
    h.f.write(tx => ingestInterventionReport(h.f.db, tx, h.f.budget, h.link1, h.round1.frame.tree, {
      kind: 'driver.terminal', header: header('slice-term-1'), target: h.target1, state: 'completed', sourceRef: 'term/slice-1',
    }));

    const reopened = h.reopen();
    expect(reopened.post(scope, 'w-active-2', undefined, h.tempWorker).status).toBe('received');
    const round2 = reopened.open(h.tempWorker, scope, h.checkout);
    reopened.accept(round2.frame);

    const limitScope = { kind: 'node' as const, scopeId: 'a', currency: 'USD' };
    reopened.write(tx => put(tx, { domain: 'budget.limit', id: ledgerId(limitScope) }, { scope: limitScope, limit: 0 }));
    expect(reopened.post(scope, 'ceo-exhausted', studio, ceo).status).toBe('received');
    expect(available(reopened.db, ceo).map(m => m.messageId)).toEqual(['ceo-exhausted']);
    expect(reopened.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: round2.round.attemptId })?.value.state)).toBe('inRound');
  } finally {
    h.cleanup();
  }
});

it('routes temp Worker rootless continuation mail to its original assignment checkout without blocking siblings', () => {
  const h = createRestartHarness('rawdesk-slice-3g09-worker-');
  try {
    h.f.write(tx => ingestInterventionReport(h.f.db, tx, h.f.budget, h.link1, h.round1.frame.tree, {
      kind: 'driver.consumed', header: header('slice-con-all'), target: h.target1, vendorRequestId: 'slice-open-req',
      messageIds: ['w-origin', 'w-batch-2'], evidenceRef: 'ev/slice-con-all',
    }));
    deleteConsumedOriginMail(h.f, h.tempWorker);
    h.f.write(tx => ingestInterventionReport(h.f.db, tx, h.f.budget, h.link1, h.round1.frame.tree, {
      kind: 'driver.terminal', header: header('slice-term-w'), target: h.target1, state: 'completed', sourceRef: 'term/slice-w',
    }));

    const reopened = h.reopen();
    expect(reopened.post(scope, 'w-continue', undefined, h.tempWorker).status).toBe('received');
    expect(reopened.write(tx => nextMailSelection(reopened.db, tx, h.tempWorker))).toEqual({ scope, workspace: h.checkout });
    const round2 = reopened.open(h.tempWorker, scope, h.checkout);
    reopened.accept(round2.frame);
    expect(round2.intent.messageIds).toEqual(['w-continue']);

    expect(reopened.post(scope, 'ed-lost', repo, editor).status).toBe('received');
    const edOpen = reopened.open(editor, scope, repo);
    reopened.write(tx => markUnconfirmed(tx, { attemptId: edOpen.round.attemptId, reason: 'restart unconfirmed' }));
    expect(reopened.post(scope, 'sib-msg', studio, h.sibling).status).toBe('received');
    const sibOpen = reopened.open(h.sibling, scope, studio);
    expect(sibOpen.intent.messageIds).toEqual(['sib-msg']);
  } finally {
    h.cleanup();
  }
});

it('records control round activity with recordId instead of copying mail bodies before and after reopen', () => {
  const h = createRestartHarness('rawdesk-slice-3g09-ctrl-');
  try {
    h.f.write(tx => {
      ingestInterventionReport(h.f.db, tx, h.f.budget, h.link1, h.round1.frame.tree, {
        kind: 'driver.consumed', header: header('slice-con-1'), target: h.target1, vendorRequestId: 'slice-open-req',
        messageIds: ['w-origin'], evidenceRef: 'ev/slice-con-1',
      });
      collectControlEvent(h.f.db, tx, {
        eventId: 'slice-evt-1', kind: 'conversations.roundDelivery', target: h.tempWorker,
        commandId: 'w-origin', causeId: 'w-origin',
        data: { state: 'consumed', round: h.round1.round, evidenceRef: 'ev/slice-con-1' },
      }, owner, 2000);
    });
    flushPendingMemory(h.f);

    const openBatch = h.f.write(tx => tx.readRow(openInputRef(h.round1.round.attemptId))?.value);
    expect(JSON.stringify(openBatch)).not.toContain(h.originBody);

    deleteConsumedOriginMail(h.f, h.tempWorker);
    const reopened = h.reopen();
    const act = readRoundActivity(reopened.db, {
      method: 'conversation.readRounds', commandId: 'act', protocolMajor: 1,
      target: h.tempWorker, params: { attemptId: h.round1.round.attemptId },
    }, owner);
    const evtItem = act.rounds[0]!.items.find(i => i.sourceId === 'slice-evt-1');
    expect(evtItem?.sourceId).toBe('slice-evt-1');
    expect(evtItem!.body).not.toContain(h.originBody);
    expect(JSON.parse(evtItem!.body)).toEqual({
      state: 'consumed',
      round: h.round1.round,
      messageId: 'w-origin',
      recordId: originalId({ holder: ceo, sourceId: h.assignmentId }),
      evidenceRef: 'ev/slice-con-1',
    });
  } finally {
    h.cleanup();
  }
});
