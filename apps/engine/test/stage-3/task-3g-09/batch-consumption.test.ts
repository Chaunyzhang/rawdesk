import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import type * as D from '@rawdesk/contracts/driver';
import type { OriginalRecord } from '@rawdesk/contracts/original';
import type { OriginalSource } from '@rawdesk/contracts/round';
import { confirmTree, markUnconfirmed, takeOpen } from '../../../src/execution/dispatch.js';
import { placementCommands, placementWorker } from '../../../src/execution/handoff-worker.js';
import { batchRef } from '../../../src/execution/ingest.js';
import {
  ingestInterventionReport, interruptHandler, interventionMailHandler, issuedIntervention, mailNotSent, recordMailSend, takeHarnessMail,
} from '../../../src/execution/intervene.js';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { launchRef, seatChange, type PeerExecutionPort } from '../../../src/execution/peer-placement.js';
import { peerRoundAction } from '../../../src/execution/peer-round-actions.js';
import { reconcileAction } from '../../../src/execution/provider-requests.js';
import { collectControlEvent, readRoundActivity } from '../../../src/execution/round-activity.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { reconcileRetiredLaunch } from '../../../src/execution/round-admission.js';
import { liveBoundaryBlockers } from '../../../src/execution/wait-boundary.js';
import {
  deliveryRef, inputRef, openInputRef, prepareMailWake, put, requeueUnsentMail, type RoundBatch,
} from '../../../src/execution/wake.js';
import { applyPendingCollection, readPendingChanges, resolvePendingChange } from '../../../src/memory/consume-final.js';
import { mailEvidence } from '../../../src/memory/mail-evidence.js';
import { mailHandlers } from '../../../src/server.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { account, editor, fixture, host, owner, repo, world } from '../../stage-2/task-4/fixture.js';
import { header, link, running, scope } from '../../stage-2/task-11/fixture.js';
import { execution as peerExec, link as peerLink, opened as openRemote, peer as peerDesc, route as peerRoute } from '../task-21/fixture.js';

function deletePerLetterRows(f: ReturnType<typeof fixture>, messageId: string, roleId: string) {
  const pair = JSON.stringify([messageId, roleId]);
  f.db.prepare("DELETE FROM current_rows WHERE domain='execution.mailInput' AND id=?").run(pair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.roundDelivery' AND id=?").run(pair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.delivery' AND id=?").run(pair);
  f.db.prepare("DELETE FROM current_rows WHERE domain='conversations.message' AND id=?").run(messageId);
}

function rowCount(f: ReturnType<typeof fixture>, domain: string, id: string) {
  return Number(f.db.prepare('SELECT count(*) AS n FROM current_rows WHERE domain=? AND id=?').get(domain, id)?.n ?? 0);
}

function rowVersion(f: ReturnType<typeof fixture>, domain: string, id: string) {
  return Number((f.db.prepare('SELECT version FROM current_rows WHERE domain=? AND id=?').get(domain, id) as { version?: number } | undefined)?.version ?? 0);
}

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

it('strictly distinguishes driver.accepted from driver.consumed, avoids no-op rewrites, and remains idempotent without resurrecting deleted rows or storing body across 2-letter open batches', () => {
  const f = fixture();
  try {
    f.post(scope, 'm1', repo, editor);
    f.post(scope, 'm2', repo, editor);
    flushPendingMemory(f);
    const opened = f.open(editor, scope, repo);
    const { frame, round } = opened;
    const { tree } = frame;
    const target: D.VendorRoundRef = { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 };
    const localLink = { local: host, peer: host, ...frame.header };
    const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
    const check = (originalRequestId: string) => execute(f.writer, {
      protocolMajor: 1, target: editor, commandId: randomUUID(), method: 'actions.reconcile',
      params: { originalRequestId, disposition: 'check', round },
    }, owner, reconcileAction(f.db));

    f.write(tx => confirmTree(tx, round.attemptId, localLink, {
      kind: 'tree.identity', tree, header: frame.header, challenge: 'nonce',
      bootId: 'b', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
      agent: { pid: 10, parentPid: 1, processGroupId: 1, startedAtUnixMicros: 1 },
      proxy: { pid: 1, parentPid: 1, processGroupId: 1, startedAtUnixMicros: 1 },
    }));

    // 1. driver.accepted ONLY advances delivery to 'received' (NEVER 'consumed') and stores no redundant fields/bodies in openInput
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.accepted', header: header('acc-1'), target, vendorRequestId: 'open-v1',
      messageIds: ['m1', 'm2'], evidenceRef: 'ev/acc-1',
    }));
    expect(row('conversations.delivery', deliveryRef('m1', editor.roleId).id)?.status).toBe('received');
    expect(row('conversations.delivery', deliveryRef('m2', editor.roleId).id)?.status).toBe('received');
    expect(row('conversations.roundDelivery', deliveryRef('m1', editor.roleId).id)).toMatchObject({ state: 'vendorAccepted', evidenceRef: 'ev/acc-1' });
    expect(row('occupancy.attempt', round.attemptId)?.inputState).toBe('vendorAccepted');
    const openRow = row(openInputRef(round.attemptId).domain, round.attemptId) as Record<string, unknown>;
    expect(openRow).not.toHaveProperty('inputs');
    expect(openRow).not.toHaveProperty('attemptId');
    expect(openRow).not.toHaveProperty('causeReplyTo');
    expect(check('open-v1')).toMatchObject({ result: { state: 'pending' } });

    // 2. Partial driver.consumed ONLY marks m1 consumed, leaving m2 received/vendorAccepted
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.consumed', header: header('con-m1'), target, vendorRequestId: 'open-v1',
      messageIds: ['m1'], evidenceRef: 'ev/con-m1',
    }));
    expect(row('conversations.delivery', deliveryRef('m1', editor.roleId).id)?.status).toBe('consumed');
    expect(row('conversations.delivery', deliveryRef('m2', editor.roleId).id)?.status).toBe('received');
    expect(row('occupancy.attempt', round.attemptId)?.inputState).toBe('vendorAccepted');
    expect(check('open-v1')).toMatchObject({ result: { state: 'pending' } });

    // 3. Physically delete m1's 4 per-letter rows after memory mapping exists
    deletePerLetterRows(f, 'm1', editor.roleId);
    const pairM1 = deliveryRef('m1', editor.roleId).id;
    expect(rowCount(f, 'conversations.message', 'm1')).toBe(0);
    expect(rowCount(f, 'conversations.delivery', pairM1)).toBe(0);
    expect(rowCount(f, 'conversations.roundDelivery', pairM1)).toBe(0);
    expect(rowCount(f, 'execution.mailInput', pairM1)).toBe(0);

    // 4. Late/duplicate driver.accepted & driver.consumed on m1 must NOT resurrect rows or bump openInput version
    const versionBeforeDup = rowVersion(f, openInputRef(round.attemptId).domain, round.attemptId);
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.accepted', header: header('late-acc-m1'), target, vendorRequestId: 'open-v1',
      messageIds: ['m1'], evidenceRef: 'ev/late-acc',
    }));
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.consumed', header: header('dup-con-m1'), target, vendorRequestId: 'open-v1',
      messageIds: ['m1'], evidenceRef: 'ev/dup-con-m1',
    }));
    expect(rowVersion(f, openInputRef(round.attemptId).domain, round.attemptId)).toBe(versionBeforeDup);
    expect(rowCount(f, 'conversations.message', 'm1')).toBe(0);
    expect(rowCount(f, 'conversations.delivery', pairM1)).toBe(0);
    expect(rowCount(f, 'conversations.roundDelivery', pairM1)).toBe(0);
    expect(rowCount(f, 'execution.mailInput', pairM1)).toBe(0);
    expect((row(openInputRef(round.attemptId).domain, round.attemptId) as RoundBatch | undefined)?.letters?.m1).toEqual({ state: 'consumed', evidenceRef: 'ev/con-m1' });
    expect(check('open-v1')).toMatchObject({ result: { state: 'pending' } });

    // 5. Combined retry driver.consumed([m1, m2]) consumes m2 cleanly without resurrecting m1, converges requestFinding & attempt.inputState!
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.consumed', header: header('con-both'), target, vendorRequestId: 'open-v1',
      messageIds: ['m1', 'm2'], evidenceRef: 'ev/con-m2',
    }));
    expect(rowCount(f, 'conversations.delivery', pairM1)).toBe(0);
    expect(row('conversations.delivery', deliveryRef('m2', editor.roleId).id)?.status).toBe('consumed');
    expect(row('occupancy.attempt', round.attemptId)?.inputState).toBe('consumed');
    expect(check('open-v1')).toMatchObject({ result: { state: 'confirmed', sourceRef: 'ev/con-m1' } });

    // 6. Terminal with finalText resolves causeId m1 directly through memory_message_map without causeReplyTo fallback
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.terminal', header: header('term-1'), target, state: 'completed', sourceRef: 'term/1', finalText: 'done',
    }));
    expect(row('occupancy.attempt', round.attemptId)?.terminalSourceId).toBe('term/1');
  } finally {
    f.db.close();
  }
});

it('handles intervention batches without copying bodies, blocks post-send reissue, preserves needsReconciliation and evidenceRef under late replays, and supports partial consumption', () => {
  const f = running();
  f.post(scope, 'i1', repo, editor);
  f.post(scope, 'i2', repo, editor);
  const frame = f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))!;
  const promptId = frame.header.requestId;
  expect(frame.intent.kind === 'intervene' && frame.intent.inputs.map(i => i.messageId)).toEqual(['i1', 'i2']);

  // execution.mailBatch never stores inputs/body or redundant top-level attemptId; attemptBatch index row exists
  const storedBatch = f.row(batchRef(promptId).domain, promptId) as Record<string, unknown>;
  expect(storedBatch).not.toHaveProperty('inputs');
  expect(storedBatch).not.toHaveProperty('attemptId');
  expect(f.row('execution.attemptBatch', JSON.stringify([f.round.attemptId, promptId]))).toEqual({ promptId });

  // While unsent and in-flight, issuedIntervention succeeds by reading live conversations.message
  const beforeSend = f.write(tx => issuedIntervention(tx, promptId, f.round, link));
  expect(beforeSend?.intent.kind === 'intervene' && beforeSend.intent.inputs.map(i => i.messageId)).toEqual(['i1', 'i2']);

  // hostReceipt / vendorAccepted only marks 'received', wait-boundary sees both unconfirmed
  f.write(tx => recordMailSend(tx, frame, { state: 'vendorAccepted', sourceRef: 'host/acc' }));
  expect(f.row('conversations.delivery', deliveryRef('i1', editor.roleId).id)?.status).toBe('received');
  expect(f.row('conversations.delivery', deliveryRef('i2', editor.roleId).id)?.status).toBe('received');
  expect(f.write(tx => liveBoundaryBlockers(f.db, tx, f.target).map(b => b.requestId))).toEqual(['i1', 'i2']);
  expect(f.check(promptId)).toMatchObject({ result: { state: 'pending' } });

  // mailNotSent after vendorAccepted must conflict; issuedIntervention must refuse once sendEvidence exists
  expect(() => f.write(tx => mailNotSent(tx, promptId))).toThrow('Conflicting mail send receipt');
  expect(() => f.write(tx => issuedIntervention(tx, promptId, f.round, link))).toThrow('No issued intervention on this connection');

  // Consume only i1, delete i1's 4 rows
  f.report({ kind: 'driver.consumed', header: header('i1-con'), target: f.target,
    vendorRequestId: promptId, messageIds: ['i1'], evidenceRef: 'ev/i1' });
  deletePerLetterRows(f, 'i1', editor.roleId);
  const pairI1 = deliveryRef('i1', editor.roleId).id;

  // Late driver.accepted & late recordMailSend replay must NOT crash, resurrect i1, or bump mailBatch version
  const batchVersionBeforeReplay = rowVersion(f, batchRef(promptId).domain, promptId);
  f.report({ kind: 'driver.accepted', header: header('i1-late-acc'), target: f.target,
    vendorRequestId: promptId, messageIds: ['i1'], evidenceRef: 'ev/late' });
  f.write(tx => recordMailSend(tx, frame, { state: 'vendorAccepted', sourceRef: 'host/acc-late' }));
  expect(rowVersion(f, batchRef(promptId).domain, promptId)).toBe(batchVersionBeforeReplay);
  expect(rowCount(f, 'conversations.message', 'i1')).toBe(0);
  expect(rowCount(f, 'conversations.delivery', pairI1)).toBe(0);
  expect(rowCount(f, 'conversations.roundDelivery', pairI1)).toBe(0);
  expect(rowCount(f, 'execution.mailInput', pairI1)).toBe(0);
  expect((f.row(batchRef(promptId).domain, promptId) as RoundBatch | undefined)?.letters?.i1).toEqual({ state: 'consumed', evidenceRef: 'ev/i1' });

  // Rejection preserves needsReconciliation & first evidenceRef across late vendorAccepted/driver.accepted while round is still inRound
  f.post(scope, 'r1', repo, editor);
  const rFrame = f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))!;
  const rPrompt = rFrame.header.requestId;
  f.report({ kind: 'driver.vendorReply', header: header('r1-rej'), target: f.target, vendorRequestId: rPrompt, outcome: 'rejected', sourceRef: 'vendor/rejected' });
  f.write(tx => recordMailSend(tx, rFrame, { state: 'vendorAccepted', sourceRef: 'host/late-r1' }));
  f.report({ kind: 'driver.accepted', header: header('r1-late-acc'), target: f.target, vendorRequestId: rPrompt, messageIds: ['r1'], evidenceRef: 'vendor/late-r1' });
  expect(f.row('conversations.roundDelivery', deliveryRef('r1', editor.roleId).id)).toMatchObject({ state: 'needsReconciliation', evidenceRef: 'vendor/rejected' });
  expect((f.row(batchRef(rPrompt).domain, rPrompt) as RoundBatch | undefined)?.letters?.r1).toEqual({ state: 'needsReconciliation', evidenceRef: 'vendor/rejected' });

  // Terminal ends round with i2 still unconsumed -> i2 moves to needsReconciliation, requestFinding -> unknown, boundary blocked until abandon
  f.report({ kind: 'driver.terminal', header: header('end-partial'), target: f.target, state: 'completed', sourceRef: 'end/p' });
  expect(f.row('conversations.roundDelivery', deliveryRef('i2', editor.roleId).id)).toMatchObject({ state: 'needsReconciliation' });
  expect(f.check(promptId)).toMatchObject({ result: { state: 'unknown' } });
  expect(f.write(tx => liveBoundaryBlockers(f.db, tx, f.target).map(b => b.requestId)).sort()).toEqual(['i2', 'r1']);
  expect(f.check(promptId, 'abandon', { sourceRef: 'owner/abandon' })).toMatchObject({ result: { state: 'abandoned' } });
  expect(f.check(rPrompt, 'abandon', { sourceRef: 'owner/abandon-r1' })).toMatchObject({ result: { state: 'abandoned' } });
  expect(f.write(tx => liveBoundaryBlockers(f.db, tx, f.target))).toEqual([]);
});

it('keeps letters and roundDelivery consistent when driver.accepted recovers an active needsReconciliation round vs leaving a detached round unconfirmed', () => {
  const peerHdr = (requestId: string): D.FrameHeader => ({
    protocolMajor: 1, sender: peerExec, receiver: host,
    engineLaunchId: peerLink.engineLaunchId, connectionGeneration: peerLink.connectionGeneration, requestId,
  });
  const f = fixture();
  try {
    const rem = openRemote(f);
    const { round, tree, permit, launch } = rem;
    const target: D.VendorRoundRef = { round, vendorSessionId: 'vendor-r2', vendorConnectionGeneration: 1 };
    const row = (domain: string, id: string) => f.write(tx => tx.readRow({ domain, id })?.value);
    const report = (data: Parameters<typeof ingestInterventionReport>[5]) =>
      f.write(tx => ingestInterventionReport(f.db, tx, rem.budget, peerLink, tree, data, 1000));

    // Move active remote round into needsReconciliation while reservation stays 'reserved' and occupancy.current holds round
    f.write(tx => markUnconfirmed(tx, { attemptId: round.attemptId, reason: 'lost remote open ACK' }));
    expect(row('occupancy.attempt', round.attemptId)?.state).toBe('needsReconciliation');

    // driver.accepted recovers attempt.state to 'inRound'; BOTH openInput.letters and roundDelivery must become 'vendorAccepted'
    report({ kind: 'driver.accepted', header: peerHdr('rec-open'), target, vendorRequestId: 'open-rec', messageIds: ['original'], evidenceRef: 'ev/rec-open' });
    expect(row('occupancy.attempt', round.attemptId)?.state).toBe('inRound');
    expect((row(openInputRef(round.attemptId).domain, round.attemptId) as RoundBatch | undefined)?.letters?.original)
      .toEqual({ state: 'vendorAccepted', evidenceRef: 'ev/rec-open' });
    expect(row('conversations.roundDelivery', deliveryRef('original', editor.roleId).id))
      .toMatchObject({ state: 'vendorAccepted', evidenceRef: 'ev/rec-open' });

    // Also verify active intervention batch during needsReconciliation recovers both batch.letters and roundDelivery together
    report({
      kind: 'driver.roundOpenedV2', header: peerHdr('opened-r2'), target,
      session: { tree, driverLaunchId: 'fixture-driver', vendorInstanceId: 'vendor-r2' },
      openRequestId: launch.header.requestId, sourceRef: 'raw/open-r2',
      runtime: {
        execution: peerExec, authMode: 'subscription', accountRef: permit.binding.accountRef,
        accountConfigVersion: permit.binding.accountConfigVersion, driverId: 'codex',
        platform: process.platform, configurationDigest: 'cfg', actualDriverVersion: '1',
      },
      workspaceIdentity: { workspace: launch.workspace, volumeId: 'volume', fileId: '.' },
    });
    expect(f.post(scope, 'rec-iv', undefined, editor).status).toBe('received');
    const ivFrame = f.write(tx => takeHarnessMail(f.db, tx, round, peerLink, 'inRound'))!;
    f.write(tx => markUnconfirmed(tx, { attemptId: round.attemptId, reason: 'lost remote iv ACK' }));
    expect(row('occupancy.attempt', round.attemptId)?.state).toBe('needsReconciliation');
    report({ kind: 'driver.accepted', header: peerHdr('rec-iv-acc'), target, vendorRequestId: ivFrame.header.requestId, messageIds: ['rec-iv'], evidenceRef: 'ev/rec-iv' });
    expect(row('occupancy.attempt', round.attemptId)?.state).toBe('inRound');
    expect((row(batchRef(ivFrame.header.requestId).domain, ivFrame.header.requestId) as RoundBatch | undefined)?.letters?.['rec-iv'])
      .toEqual({ state: 'vendorAccepted', evidenceRef: 'ev/rec-iv' });
    expect(row('conversations.roundDelivery', deliveryRef('rec-iv', editor.roleId).id))
      .toMatchObject({ state: 'vendorAccepted', evidenceRef: 'ev/rec-iv' });
  } finally {
    f.db.close();
  }

  // Conversely, when remote attempt is detached from occupancy.current and stays needsReconciliation, BOTH sides are written as needsReconciliation
  const det = fixture();
  try {
    const remDet = openRemote(det);
    const { round: detRound, tree: detTree } = remDet;
    const detTarget: D.VendorRoundRef = { round: detRound, vendorSessionId: 'vendor-det', vendorConnectionGeneration: 1 };
    det.write(tx => {
      markUnconfirmed(tx, { attemptId: detRound.attemptId, reason: 'superseded holder' });
      put(tx, { domain: 'occupancy.current', id: editor.roleId }, {
        ...tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value,
        attemptId: 'other-attempt',
      });
    });
    det.write(tx => ingestInterventionReport(det.db, tx, remDet.budget, peerLink, detTree, {
      kind: 'driver.accepted', header: peerHdr('det-open'), target: detTarget,
      vendorRequestId: 'det-req', messageIds: ['original'], evidenceRef: 'ev/det-open',
    }, 1000));
    expect(det.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: detRound.attemptId })?.value.state)).toBe('needsReconciliation');
    expect((det.write(tx => tx.readRow(openInputRef(detRound.attemptId))?.value) as RoundBatch | undefined)?.letters?.original)
      .toEqual({ state: 'needsReconciliation', evidenceRef: 'ev/det-open' });
    expect(det.write(tx => tx.readRow({ domain: 'conversations.roundDelivery', id: deliveryRef('original', editor.roleId).id })?.value))
      .toMatchObject({ state: 'needsReconciliation', evidenceRef: 'ev/det-open' });
  } finally {
    det.db.close();
  }
});

it('exercises interrupt withdrawnBeforeSend, markUnconfirmed, handoff retireInputs, peerRoundAction failed, and peerOpenRecovery', async () => {
  const f = fixture();
  try {
    // 1. interruptHandler (withdrawnBeforeSend) before open send -> returns mail & releases attempt
    f.post(scope, 'withdraw-msg', repo, editor);
    const withdrawnRound = f.write(tx => {
      const sel = nextMailSelectionForWithdraw(f, tx);
      const roleInput = settingsFor(tx, editor, sel);
      const session = prepareRoleSession(f.db, tx, editor, roleInput, account, { hotReload: true })!;
      const round = { role: editor, sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: session.sessionId, treeId: session.sessionId, treeGeneration: 1 };
      prepareMailWake(f.db, tx, f.budget, {
        round, tree, workspace: sel.workspace, roleInput, credentialRefs: ['ref'],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 } },
      });
      return round;
    });
    const interruptRes = execute(f.writer, {
      protocolMajor: 1, commandId: 'withdraw-int', target: editor, method: 'occupancy.interrupt',
      params: { round: withdrawnRound },
    }, owner, interruptHandler);
    expect(interruptRes).toMatchObject({ status: 'applied', result: { cancelState: 'withdrawnBeforeSend' } });
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: withdrawnRound.attemptId })?.value.state)).toBe('released');
    expect(f.write(tx => tx.readRow(inputRef(deliveryRef('withdraw-msg', editor.roleId)))?.value.attemptId)).toBeNull();

    // 2. Before consumeOpenPermit (notSent on markUnconfirmed): returned to mailbox
    const localUnsent = f.write(tx => {
      const sel = nextMailSelectionForWithdraw(f, tx);
      const roleInput = settingsFor(tx, editor, sel);
      const session = prepareRoleSession(f.db, tx, editor, roleInput, account, { hotReload: true })!;
      const round = { role: editor, sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: session.sessionId, treeId: session.sessionId, treeGeneration: 1 };
      prepareMailWake(f.db, tx, f.budget, {
        round, tree, workspace: sel.workspace, roleInput, credentialRefs: ['ref'],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 } },
      });
      const h = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'engine', connectionGeneration: 1 };
      takeOpen(tx, round.attemptId, { local: host, peer: host, ...h }, { header: h, kind: 'tree.challenge', challenge: 'n', tree }, 'b');
      markUnconfirmed(tx, { attemptId: round.attemptId, reason: 'failed before send' });
      return round;
    });
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: localUnsent.attemptId })?.value.state)).toBe('released');
    expect(f.write(tx => tx.readRow(inputRef(deliveryRef('withdraw-msg', editor.roleId)))?.value.attemptId)).toBeNull();

    // 3. driver.accepted retains input across markUnconfirmed & requeueUnsentMail
    const consumedOpen = f.open(editor, scope, repo);
    f.write(tx => {
      const target: D.VendorRoundRef = { round: consumedOpen.round, vendorSessionId: consumedOpen.round.sessionId, vendorConnectionGeneration: 1 };
      const localLink = { local: host, peer: host, ...consumedOpen.frame.header };
      confirmTree(tx, consumedOpen.round.attemptId, localLink, {
        kind: 'tree.identity', tree: consumedOpen.frame.tree, header: consumedOpen.frame.header, challenge: 'nonce',
        bootId: 'b', executableDigest: 'a'.repeat(64), fileDescriptorLimit: 1024, unconfirmedBytes: 0, positions: [],
        agent: { pid: 11, parentPid: 1, processGroupId: 1, startedAtUnixMicros: 1 },
        proxy: { pid: 1, parentPid: 1, processGroupId: 1, startedAtUnixMicros: 1 },
      });
      ingestInterventionReport(f.db, tx, f.budget, localLink, consumedOpen.frame.tree, {
        kind: 'driver.accepted', header: header('acc-keep'), target, vendorRequestId: 'vr-keep', messageIds: ['withdraw-msg'], evidenceRef: 'ev-keep',
      });
      markUnconfirmed(tx, { attemptId: consumedOpen.round.attemptId, reason: 'lost reply' });
      expect(tx.readRow({ domain: 'occupancy.attempt', id: consumedOpen.round.attemptId })?.value.state).toBe('needsReconciliation');
      expect(tx.readRow(inputRef(deliveryRef('withdraw-msg', editor.roleId)))?.value.attemptId).toBe(consumedOpen.round.attemptId);
      requeueUnsentMail(tx, consumedOpen.intent);
      expect(tx.readRow(inputRef(deliveryRef('withdraw-msg', editor.roleId)))?.value.attemptId).toBe(consumedOpen.round.attemptId);
      expect(tx.readRow(deliveryRef('withdraw-msg', editor.roleId))?.value.status).toBe('received');
    });

    // 4. peerRoundAction ('failed' both unused -> releases & with openInput -> needsReconciliation) and peerOpenRecovery ('rejected' with openInput -> needsReconciliation)
    for (const hasOpenInput of [false, true]) {
      const fp = fixture();
      try {
        fp.post(scope, 'peer-m', repo, editor);
        const { round: pRound, launch, pRoute } = fp.write(tx => {
          const workspace = { ...repo, ownerDeviceId: peerExec.deviceId };
          const reg = registerAccount(tx, { execution: peerExec, driverId: 'codex', configRef: 'c', authMode: 'subscription' });
          tx.apply(reg.changes);
          put(tx, trustRef(peerExec), { peer: peerDesc, paired: true, decisionId: 'paired', connectionGeneration: 1 });
          const roleInput = settingsFor(tx, editor, { scope, workspace });
          const seat = prepareRoleSession(fp.db, tx, editor, roleInput, { ...account, accountRef: reg.result.accountRef, execution: peerExec }, { hotReload: true })!;
          tx.apply(seatChange(tx, editor, seat.occupancyGeneration, peerExec, workspace));
          const round = { role: editor, sessionId: seat.sessionId, occupancyGeneration: seat.occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
          const tree = { treeId: 't-' + round.attemptId, treeGeneration: 1, launchId: seat.sessionId };
          prepareMailWake(fp.db, tx, fp.budget, {
            round, tree, workspace, roleInput, credentialRefs: [],
            estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 } },
          });
          const pRoute = peerRoute(1, link.engineLaunchId, reg.result.accountRef);
          const h = { sender: host, receiver: peerExec, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: pRoute.engineLaunchId, connectionGeneration: 1 };
          const open = takeOpen(tx, round.attemptId, { local: host, peer: peerExec, ...h }, { kind: 'tree.challenge', challenge: 'n', tree, header: h }, 'b')!;
          const launch = { tree, header: h, permit: open.permit, parameterDigest: openRoundDigest(open), workspace: open.workspace };
          put(tx, launchRef(round.attemptId), launch);
          put(tx, { domain: 'execution.peerOpenContext', id: round.attemptId }, { open, account: reg.result, challenge: { kind: 'tree.challenge', challenge: 'n', tree, header: h }, credentialNames: {} });
          if (hasOpenInput) {
            put(tx, openInputRef(round.attemptId), { vendorRequestId: 'v-open', target: { round, vendorSessionId: round.sessionId, vendorConnectionGeneration: 1 }, messageIds: ['peer-m'] });
          }
          return { round, launch, pRoute };
        });

        fp.write(tx => peerRoundAction(tx, fp.db, pRoute, launch, 'failed', { uncertain: false }));
        const afterFailed = fp.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: pRound.attemptId })?.value.state);
        const boundAfterFailed = fp.write(tx => tx.readRow(inputRef(deliveryRef('peer-m', editor.roleId)))?.value.attemptId);
        if (!hasOpenInput) {
          expect(afterFailed).toBe('released');
          expect(boundAfterFailed).toBeNull();
        } else {
          expect(afterFailed).toBe('needsReconciliation');
          expect(boundAfterFailed).toBe(pRound.attemptId);

          // Also exercise peerOpenRecovery (reconcileRetiredLaunch) returning 'rejected' while openInput exists
          const rejection: D.OpenRoundRejected = {
            kind: 'driver.openRejected', attemptId: pRound.attemptId, permitId: launch.permit.permitId,
            dispatch: 'notSent',
            header: { ...launch.header, sender: peerExec, receiver: host },
            error: { code: 'HOST_OFFLINE', retry: 'none', location: 'execution.openRound', correlationId: launch.header.requestId },
          };
          const peerPort: PeerExecutionPort = {
            connect: async () => ({ ...pRoute, estimate: pRoute.estimate }),
            open: async () => { throw new Error('unused'); },
            lookup: async () => ({ launch, state: 'rejected', rejection }),
            release: async () => { throw new Error('unused'); },
          };
          await reconcileRetiredLaunch({
            options: { buildId: 'build' },
            world, db: fp.db, commit: (m, fn) => worldCommit(fp.writer, world, owner)(m, fn), peer: peerPort,
            state: { active: true, closing: false, relinquished: false }, prepareWake: prepareMailWake,
          }, launch);
          expect(fp.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: pRound.attemptId })?.value.state)).toBe('needsReconciliation');
          expect(fp.write(tx => tx.readRow(inputRef(deliveryRef('peer-m', editor.roleId)))?.value.attemptId)).toBe(pRound.attemptId);
        }
      } finally {
        fp.db.close();
      }
    }

    // 5. Handoff / retireInputs keeps possiblySent & vendorAccepted after partial consumed+deletion
    const f2 = fixture(openWorldDatabase({ path: ':memory:', world }));
    try {
      const writer2 = worldTransactions(f2.db, world, checkPlacementWrite);
      let accRef = '';
      writer2.commit({ protocolMajor: 1, commandId: 'reg', method: 'test.reg', target: world, params: {} }, owner, tx => {
        const reg = registerAccount(tx, { execution: host, driverId: 'claude', configRef: 'c', authMode: 'subscription' });
        tx.apply(reg.changes);
        accRef = reg.result.accountRef;
        return { commandId: 'reg', commitSequence: tx.commitSequence, result: {}, status: 'applied' };
      });
      const services = {
        resolveTarget: () => ({ ...account, accountRef: accRef, driverId: 'claude', workspace: repo,
          carry: { configurationDigest: 'c', contextTokens: 16000, outputReserveTokens: 256, estimateMarginTokens: 256, toolDescriptions: 'memory.graph' } }),
        canReadArtifact: () => true,
        closeWorker: async () => {},
      };
      const handlers = placementCommands(f2.db, services as any);
      expect(execute(writer2, {
        protocolMajor: 1, commandId: 'start-seat', target: editor, method: 'occupancy.start',
        params: { occupancyGeneration: 0, selection: { accountRef: accRef, model: account.model } },
      }, owner, handlers['occupancy.start']!).status).toBe('applied');

      f2.post(scope, 'h-open', repo, editor);
      const hOpen = f2.open(editor, scope, repo, false, { ...account, accountRef: accRef });
      f2.accept(hOpen.frame);
      const hTarget: D.VendorRoundRef = { round: hOpen.round, vendorSessionId: hOpen.round.sessionId, vendorConnectionGeneration: 1 };

      f2.post(scope, 'h1', repo, editor);
      f2.post(scope, 'h2', repo, editor);
      const hFrame = f2.write(tx => takeHarnessMail(f2.db, tx, hOpen.round, link, 'inRound'))!;
      f2.write(tx => recordMailSend(tx, hFrame, { state: 'possiblySent', sourceRef: 'wire/p' }));
      f2.write(tx => ingestInterventionReport(f2.db, tx, f2.budget, link, hOpen.frame.tree, {
        kind: 'driver.consumed', header: header('h1-con'), target: hTarget,
        vendorRequestId: hFrame.header.requestId, messageIds: ['h1'], evidenceRef: 'ev/h1',
      }));
      deletePerLetterRows(f2, 'h1', editor.roleId);
      const reset = execute(writer2, {
        protocolMajor: 1, commandId: 'reset-role', target: editor, method: 'occupancy.reset',
        params: { occupancyGeneration: hOpen.round.occupancyGeneration },
      }, owner, handlers['occupancy.reset']!);
      expect(reset.status).toBe('received');
      if ('error' in reset) throw reset.error;
      const handoffId = (reset.result as { handoffId: string }).handoffId;
      const worker = placementWorker(f2.db, worldCommit(writer2, world, owner), async () => {});
      await worker.resume(handoffId);
      const read2 = (domain: string, id: string) => f2.write(tx => tx.readRow({ domain, id })?.value);
      expect(rowCount(f2, 'conversations.delivery', deliveryRef('h1', editor.roleId).id)).toBe(0);
      // The possibly sent h2 goes to the incoming session with a note, not left on the old attempt (boss 2026-12-09).
      expect(read2('execution.mailInput', deliveryRef('h2', editor.roleId).id)?.attemptId).toBeNull();
      expect(read2('conversations.roundDelivery', deliveryRef('h2', editor.roleId).id)).toEqual(expect.objectContaining({ state: 'nextRound' }));
      expect(read2('execution.handOver', deliveryRef('h2', editor.roleId).id)).toMatchObject({ fromAttemptId: hOpen.round.attemptId, count: 1 });
      expect(read2('occupancy.attempt', hOpen.round.attemptId)).toMatchObject({ state: 'terminated' });
      expect((read2(batchRef(hFrame.header.requestId).domain, hFrame.header.requestId) as RoundBatch | undefined)?.letters?.h1).toEqual({ state: 'consumed', evidenceRef: 'ev/h1' });
      expect((read2(batchRef(hFrame.header.requestId).domain, hFrame.header.requestId) as RoundBatch | undefined)?.letters?.h2).toMatchObject({ state: 'needsReconciliation' });
    } finally {
      f2.db.close();
    }
  } finally {
    f.db.close();
  }
});

function nextMailSelectionForWithdraw(f: ReturnType<typeof fixture>, tx: Parameters<Parameters<typeof f.write>[0]>[0]) {
  return { scope, workspace: repo, ...tx.readRow({ domain: 'organization.role', id: editor.roleId })?.value && {} };
}

it('resolves control activity, real G06 corrections, and excludes mailNotSent dispatching corrections from readRoundActivity', () => {
  const f = fixture();
  try {
    const presetsDir = fileURLToPath(new URL('../../../../../presets', import.meta.url));
    const sendMail = interventionMailHandler(mailHandlers(presetsDir, world)('conversation.send'));

    f.post(scope, 'action-origin', repo, editor);
    flushPendingMemory(f);
    const opened = f.open(editor, scope, repo);
    f.accept(opened.frame);
    const target: D.VendorRoundRef = { round: opened.round, vendorSessionId: opened.round.sessionId, vendorConnectionGeneration: 1 };

    // Record a real speech activity in opened.round and publish via G06
    const origSourceId = JSON.stringify([opened.round.attemptId, 'action', 'orig-act', null]);
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...opened.frame.header }, opened.frame.tree, {
      kind: 'driver.activity', header: header('act-orig'), target, sourceRef: 'orig-act', activity: { kind: 'speech' }, body: '原说话',
    }));
    flushPendingMemory(f);

    // 1. Send a real correction mail that gets delivered and consumed in opened.round
    const corrDelivBody = '已投递的纠偏正文';
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'cmd-corr-deliv', target: world, method: 'conversation.send',
      params: { ...scope, conversationId: 'owner/' + editor.roleId, messageId: 'corr-deliv', body: corrDelivBody,
        causeKind: 'correction', causeId: origSourceId, recipients: [editor], workspace: repo },
    }, owner, sendMail).status).toBe('received');
    const delivFrame = f.write(tx => {
      const taken = takeHarnessMail(f.db, tx, opened.round, link, 'inRound')!;
      collectControlEvent(f.db, tx, {
        eventId: 'evt-corr-disp', kind: 'conversations.roundDelivery', target: editor,
        commandId: 'cmd-corr-deliv', causeId: 'corr-deliv',
        data: { state: 'dispatching', round: opened.round },
      }, owner, 5000);
      return taken;
    });
    expect(delivFrame.intent.kind === 'intervene' && delivFrame.intent.inputs.map(i => i.messageId)).toEqual(['corr-deliv']);
    f.write(tx => {
      ingestInterventionReport(f.db, tx, f.budget, link, opened.frame.tree, {
        kind: 'driver.consumed', header: header('con-corr-deliv'), target,
        vendorRequestId: delivFrame.header.requestId, messageIds: ['corr-deliv'], evidenceRef: 'ev-corr-deliv',
      });
      collectControlEvent(f.db, tx, {
        eventId: 'evt-corr-con', kind: 'conversations.roundDelivery', target: editor,
        commandId: 'cmd-corr-deliv', causeId: 'corr-deliv',
        data: { state: 'consumed', round: opened.round, evidenceRef: 'ev-corr-deliv' },
      }, owner, 5001);
    });

    // 2. Send a second real correction mail, dispatch to host (dispatching control event collected!), then prove mailNotSent returns it!
    const corrReturnedBody = '已撤回不应展示的纠偏正文';
    expect(execute(f.writer, {
      protocolMajor: 1, commandId: 'cmd-corr-ret', target: world, method: 'conversation.send',
      params: { ...scope, conversationId: 'owner/' + editor.roleId, messageId: 'corr-returned', body: corrReturnedBody,
        causeKind: 'correction', causeId: origSourceId, recipients: [editor], workspace: repo },
    }, owner, sendMail).status).toBe('received');
    const retFrame = f.write(tx => {
      const taken = takeHarnessMail(f.db, tx, opened.round, link, 'inRound')!;
      collectControlEvent(f.db, tx, {
        eventId: 'evt-corr-ret-disp', kind: 'conversations.roundDelivery', target: editor,
        commandId: 'cmd-corr-ret', causeId: 'corr-returned',
        data: { state: 'dispatching', round: opened.round },
      }, owner, 5002);
      return taken;
    });
    expect(retFrame.intent.kind === 'intervene' && retFrame.intent.inputs.map(i => i.messageId)).toEqual(['corr-returned']);
    f.write(tx => mailNotSent(tx, retFrame.header.requestId, 'not-sent-src'));

    // Reconcile REAL G06 memory for both corrections + events, then delete transport rows of corr-deliv!
    flushPendingMemory(f);
    const feCon = f.write(tx => tx.readRow({ domain: 'execution.finalEvidence', id: 'evt-corr-con' })?.value as { body: string });
    expect(feCon.body).not.toContain(corrDelivBody);
    deletePerLetterRows(f, 'corr-deliv', editor.roleId);

    const activity = readRoundActivity(f.db, {
      method: 'conversation.readRounds', commandId: 'act-read', protocolMajor: 1,
      target: editor, params: { attemptId: opened.round.attemptId },
    }, owner);
    expect(activity.rounds[0]!.items.some(i => i.sourceId === 'evt-corr-con' && i.activity.kind === 'intervention' && i.conversationId === 'owner/' + editor.roleId)).toBe(true);
    expect(activity.rounds[0]!.items.some(i => i.sourceId === 'corr-deliv' && i.body === corrDelivBody)).toBe(true);
    expect(activity.rounds[0]!.items.some(i => i.sourceId === 'corr-returned')).toBe(false);
  } finally {
    f.db.close();
  }
});
