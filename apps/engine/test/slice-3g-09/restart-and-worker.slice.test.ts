import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { ledgerId } from '@rawdesk/budget/limits';
import { originalId } from '@rawdesk/memory/originals';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource } from '@rawdesk/contracts/round';
import type { AssignmentView } from '@rawdesk/contracts/work';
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
      return { kind, ...(approvalAction && { approvalAction }), context: {
        body, ...(scopeId !== undefined && { scopeId }), scope: s, worldId, occurredAtMs,
        ...(conversationId !== undefined && { conversationId }),
        author: author ?? { ...world, kind: 'role', subjectId: source.round.role.roleId },
      } };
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

it('survives world database restart with partial consumed deletion, temp Worker continuation workspace, control activity without copied body, sibling isolation, and budget exhaustion', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rawdesk-slice-3g09-'));
  const dbPath = join(dir, 'world.sqlite');
  let f = fixture(openWorldDatabase({ path: dbPath, world }));
  const tempWorker: RoleAddress = { ...world, roleId: 'slice-temp-worker' };
  const sibling: RoleAddress = { ...world, roleId: 'slice-sibling' };
  const checkout = { ...repo, relativePath: 'worktrees/slice-worker' };
  const originBody = '仅存记忆的正文-不得复制';

  try {
    const unused = () => { throw new Error('No external service expected'); };
    const assignments = assignmentHandlers({ settingsFor: unused, sessions: { revoke: unused }, artifacts: { registered: unused } });
    f.write(tx => {
      f.configure(tx, tempWorker, scope, '临时专家', 1);
      f.configure(tx, sibling, scope, '同僚', 1);
      put(tx, { domain: 'organization.worker', id: tempWorker.roleId }, {
        role: tempWorker, initiatorRole: ceo, commandId: 'spawn-temp', archived: false,
        version: 1, presetRoleKey: 'editor', ...scope, displayName: '临时专家',
      });
    });

    // Temp worker receives assignment origin (with unique secret body) + follow-up letter in the same scope/checkout before round opens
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

    // Accept both, consume ONLY w-origin (partial consumption!), collect control event
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link1, round1.frame.tree, {
      kind: 'driver.accepted', header: header('slice-acc'), target: target1, vendorRequestId: 'slice-open-req',
      messageIds: ['w-origin', 'w-batch-2'], evidenceRef: 'ev/slice-acc',
    }));
    f.write(tx => {
      ingestInterventionReport(f.db, tx, f.budget, link1, round1.frame.tree, {
        kind: 'driver.consumed', header: header('slice-con-1'), target: target1, vendorRequestId: 'slice-open-req',
        messageIds: ['w-origin'], evidenceRef: 'ev/slice-con-1',
      });
      collectControlEvent(f.db, tx, {
        eventId: 'slice-evt-1', kind: 'conversations.roundDelivery', target: tempWorker,
        commandId: 'w-origin', causeId: 'w-origin',
        data: { state: 'consumed', round: round1.round, evidenceRef: 'ev/slice-con-1' },
      }, owner, 2000);
    });
    flushPendingMemory(f);

    // Neither execution.openInput nor execution.finalEvidence may copy w-origin's mail body
    const openRow = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.openInput' AND id=?")
      .get(round1.round.attemptId) as { value_json: string };
    expect(openRow.value_json).not.toContain(originBody);
    const evRow = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='execution.finalEvidence' AND id='slice-evt-1'")
      .get() as { value_json: string };
    expect(evRow.value_json).not.toContain(originBody);
    expect(JSON.parse(JSON.parse(evRow.value_json).body)).toMatchObject({
      messageId: 'w-origin',
      recordId: originalId({ holder: ceo, sourceId: assignmentId }),
    });

    // Physically delete ALL 4 per-letter rows for w-origin BEFORE restart
    const originPair = deliveryRef('w-origin', tempWorker.roleId).id;
    f.db.prepare("DELETE FROM current_rows WHERE domain='execution.mailInput' AND id=?").run(originPair);
    f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.roundDelivery' AND id=?").run(originPair);
    f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.delivery' AND id=?").run(originPair);
    f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.message' AND id=?").run('w-origin');

    // Close and REOPEN database to simulate full engine restart!
    f.db.close();
    f = fixture(openWorldDatabase({ path: dbPath, world }));

    // Post-restart: duplicate w-origin reports must remain idempotent without resurrecting deleted rows
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link1, round1.frame.tree, {
      kind: 'driver.consumed', header: header('slice-dup-1'), target: target1, vendorRequestId: 'slice-open-req',
      messageIds: ['w-origin'], evidenceRef: 'ev/slice-dup-1',
    }));
    expect(Number(f.db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.delivery' AND id=?").get(originPair)?.n ?? 0)).toBe(0);
    expect((f.write(tx => tx.readRow(openInputRef(round1.round.attemptId))?.value) as RoundBatch | undefined)?.letters?.['w-origin'])
      .toEqual({ state: 'consumed', evidenceRef: 'ev/slice-con-1' });

    // Remaining input w-batch-2 still blocks boundary and reconciles to confirmed once consumed
    expect(f.write(tx => liveBoundaryBlockers(f.db, tx, target1).map(b => b.requestId))).toEqual(['w-batch-2']);
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link1, round1.frame.tree, {
      kind: 'driver.consumed', header: header('slice-con-2'), target: target1, vendorRequestId: 'slice-open-req',
      messageIds: ['w-batch-2'], evidenceRef: 'ev/slice-con-2',
    }));
    expect(execute(f.writer, {
      protocolMajor: 1, target: tempWorker, commandId: randomUUID(), method: 'actions.reconcile',
      params: { originalRequestId: 'slice-open-req', disposition: 'check', round: round1.round },
    }, owner, reconcileAction(f.db))).toMatchObject({ result: { state: 'confirmed', sourceRef: 'ev/slice-con-1' } });
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, link1, round1.frame.tree, {
      kind: 'driver.terminal', header: header('slice-term-1'), target: target1, state: 'completed', sourceRef: 'term/slice-1',
    }));

    // Post-restart activity still exposes non-body control event referencing w-origin + recordId without copying body text
    const act = readRoundActivity(f.db, {
      method: 'conversation.readRounds', commandId: 'act', protocolMajor: 1,
      target: tempWorker, params: { attemptId: round1.round.attemptId },
    }, owner);
    const evtItem = act.rounds[0]!.items.find(i => i.sourceId === 'slice-evt-1');
    expect(evtItem).toBeDefined();
    expect(evtItem!.body).not.toContain(originBody);
    expect(JSON.parse(evtItem!.body)).toMatchObject({
      messageId: 'w-origin',
      recordId: originalId({ holder: ceo, sourceId: assignmentId }),
    });

    // Temp Worker rootless continuation letter still uses original assignment workspace after restart & w-origin deletion!
    expect(f.post(scope, 'w-continue', undefined, tempWorker).status).toBe('received');
    expect(f.write(tx => nextMailSelection(f.db, tx, tempWorker))).toEqual({ scope, workspace: checkout });
    const round2 = f.open(tempWorker, scope, checkout);
    f.accept(round2.frame);
    expect(round2.intent.messageIds).toEqual(['w-continue']);

    // Unconfirmed attempt on editor does not block sibling role
    expect(f.post(scope, 'ed-lost', repo, editor).status).toBe('received');
    const edOpen = f.open(editor, scope, repo);
    f.write(tx => markUnconfirmed(tx, { attemptId: edOpen.round.attemptId, reason: 'restart unconfirmed' }));
    expect(f.post(scope, 'sib-msg', studio, sibling).status).toBe('received');
    const sibOpen = f.open(sibling, scope, studio);
    expect(sibOpen.intent.messageIds).toEqual(['sib-msg']);

    // Budget exhaustion still allows mail delivery to ceo without killing tempWorker's active round2
    const limitScope = { kind: 'node' as const, scopeId: 'a', currency: 'USD' };
    f.write(tx => put(tx, { domain: 'budget.limit', id: ledgerId(limitScope) }, { scope: limitScope, limit: 0 }));
    expect(f.post(scope, 'ceo-exhausted', studio, ceo).status).toBe('received');
    expect(available(f.db, ceo).map(m => m.messageId)).toEqual(['ceo-exhausted']);
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: round2.round.attemptId })?.value.state)).toBe('inRound');
  } finally {
    f.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
