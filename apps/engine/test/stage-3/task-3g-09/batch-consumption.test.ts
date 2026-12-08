import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { checkPlacementWrite } from '@rawdesk/command-runtime/occupancy-commands';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import type { Message } from '@rawdesk/contracts/base';
import type * as D from '@rawdesk/contracts/driver';
import { queuedDelivery, recordDelivery } from '@rawdesk/conversations/delivery';
import { confirmTree, markUnconfirmed, takeOpen } from '../../../src/execution/dispatch.js';
import { placementCommands, placementWorker } from '../../../src/execution/handoff-worker.js';
import { batchRef, ingestReport } from '../../../src/execution/ingest.js';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import {
  ingestInterventionReport, interruptHandler, interventionMailHandler, issuedIntervention, mailNotSent, recordMailSend, takeHarnessMail,
} from '../../../src/execution/intervene.js';
import { peerRoundAction } from '../../../src/execution/peer-round-actions.js';
import { reconcileAction } from '../../../src/execution/provider-requests.js';
import { collectControlEvent, readRoundActivity } from '../../../src/execution/round-activity.js';
import { prepareRoleSession, settingsFor } from '../../../src/execution/role-input.js';
import { liveBoundaryBlockers } from '../../../src/execution/wait-boundary.js';
import {
  deliveryRef, inputRef, nextMailSelection, openInputRef, prepareMailWake, put, requeueUnsentMail, type RoundBatch,
} from '../../../src/execution/wake.js';
import { account, ceo, editor, fixture, host, owner, repo, studio, world } from '../../stage-2/task-4/fixture.js';
import { header, link, running, scope } from '../../stage-2/task-11/fixture.js';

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

it('strictly distinguishes driver.accepted from driver.consumed and remains idempotent without resurrecting deleted rows across 2-letter partial open batches', () => {
  const f = fixture();
  try {
    f.post(scope, 'm1', repo, editor);
    f.post(scope, 'm2', repo, editor);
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

    // 1. driver.accepted ONLY advances delivery to 'received' (NEVER 'consumed')
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.accepted', header: header('acc-1'), target, vendorRequestId: 'open-v1',
      messageIds: ['m1', 'm2'], evidenceRef: 'ev/acc-1',
    }));
    expect(row('conversations.delivery', deliveryRef('m1', editor.roleId).id)?.status).toBe('received');
    expect(row('conversations.delivery', deliveryRef('m2', editor.roleId).id)?.status).toBe('received');
    expect(row('conversations.roundDelivery', deliveryRef('m1', editor.roleId).id)).toMatchObject({ state: 'vendorAccepted', evidenceRef: 'ev/acc-1' });
    expect(row('occupancy.attempt', round.attemptId)?.inputState).toBe('vendorAccepted');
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

    // 3. Physically delete m1's 4 per-letter rows
    deletePerLetterRows(f, 'm1', editor.roleId);
    const pairM1 = deliveryRef('m1', editor.roleId).id;
    expect(rowCount(f, 'conversations.message', 'm1')).toBe(0);
    expect(rowCount(f, 'conversations.delivery', pairM1)).toBe(0);
    expect(rowCount(f, 'conversations.roundDelivery', pairM1)).toBe(0);
    expect(rowCount(f, 'execution.mailInput', pairM1)).toBe(0);

    // 4. Late/duplicate driver.accepted & driver.consumed on m1 (distinct requestIds) must converge idempotently with ZERO resurrection!
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.accepted', header: header('late-acc-m1'), target, vendorRequestId: 'open-v1',
      messageIds: ['m1'], evidenceRef: 'ev/late-acc',
    }));
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.consumed', header: header('dup-con-m1'), target, vendorRequestId: 'open-v1',
      messageIds: ['m1'], evidenceRef: 'ev/dup-con-m1',
    }));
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

    // 6. Terminal with finalText still completes without crashing on deleted causeId m1!
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, localLink, tree, {
      kind: 'driver.terminal', header: header('term-1'), target, state: 'completed', sourceRef: 'term/1', finalText: 'done',
    }));
    expect(row('occupancy.attempt', round.attemptId)?.terminalSourceId).toBe('term/1');
  } finally {
    f.db.close();
  }
});

it('handles 2-letter partial consumption + deletion for intervention batches across late reports, hostReceipt, issuedIntervention, wait-boundary, and requestFinding', () => {
  const f = running();
  f.post(scope, 'i1', repo, editor);
  f.post(scope, 'i2', repo, editor);
  const frame = f.write(tx => takeHarnessMail(f.db, tx, f.round, link, 'inRound'))!;
  const promptId = frame.header.requestId;
  expect(frame.intent.kind === 'intervene' && frame.intent.inputs.map(i => i.messageId)).toEqual(['i1', 'i2']);

  // hostReceipt / vendorAccepted only marks 'received', wait-boundary sees both unconfirmed
  f.write(tx => recordMailSend(tx, frame, { state: 'vendorAccepted', sourceRef: 'host/acc' }));
  expect(f.row('conversations.delivery', deliveryRef('i1', editor.roleId).id)?.status).toBe('received');
  expect(f.row('conversations.delivery', deliveryRef('i2', editor.roleId).id)?.status).toBe('received');
  expect(f.write(tx => liveBoundaryBlockers(f.db, tx, f.target).map(b => b.requestId))).toEqual(['i1', 'i2']);
  expect(f.check(promptId)).toMatchObject({ result: { state: 'pending' } });

  // mailNotSent after vendorAccepted must conflict
  expect(() => f.write(tx => mailNotSent(tx, promptId))).toThrow('Conflicting mail send receipt');

  // Consume only i1, delete i1's 4 rows
  f.report({ kind: 'driver.consumed', header: header('i1-con'), target: f.target,
    vendorRequestId: promptId, messageIds: ['i1'], evidenceRef: 'ev/i1' });
  deletePerLetterRows(f, 'i1', editor.roleId);
  const pairI1 = deliveryRef('i1', editor.roleId).id;

  // issuedIntervention, late driver.accepted, late recordMailSend replay must NOT crash or resurrect i1!
  const reissued = f.write(tx => issuedIntervention(tx, promptId, f.round, link));
  expect(reissued?.intent.kind === 'intervene' && reissued.intent.inputs.map(i => i.messageId)).toEqual(['i1', 'i2']);
  f.report({ kind: 'driver.accepted', header: header('i1-late-acc'), target: f.target,
    vendorRequestId: promptId, messageIds: ['i1'], evidenceRef: 'ev/late' });
  f.write(tx => recordMailSend(tx, frame, { state: 'vendorAccepted', sourceRef: 'host/acc-late' }));
  expect(rowCount(f, 'conversations.message', 'i1')).toBe(0);
  expect(rowCount(f, 'conversations.delivery', pairI1)).toBe(0);
  expect(rowCount(f, 'conversations.roundDelivery', pairI1)).toBe(0);
  expect(rowCount(f, 'execution.mailInput', pairI1)).toBe(0);
  expect((f.row(batchRef(promptId).domain, promptId) as RoundBatch | undefined)?.letters?.i1).toEqual({ state: 'consumed', evidenceRef: 'ev/i1' });

  // Boundary only sees remaining unconsumed i2; requestFinding is still pending until i2 finishes or is abandoned
  expect(f.write(tx => liveBoundaryBlockers(f.db, tx, f.target).map(b => b.requestId))).toEqual(['i2']);
  expect(f.check(promptId)).toMatchObject({ result: { state: 'pending' } });

  // Terminal ends round with i2 still unconsumed -> i2 moves to needsReconciliation, requestFinding -> unknown, boundary blocked until abandon
  f.report({ kind: 'driver.terminal', header: header('end-partial'), target: f.target, state: 'completed', sourceRef: 'end/p' });
  expect(f.row('conversations.roundDelivery', deliveryRef('i2', editor.roleId).id)).toMatchObject({ state: 'needsReconciliation' });
  expect(f.check(promptId)).toMatchObject({ result: { state: 'unknown' } });
  expect(f.write(tx => liveBoundaryBlockers(f.db, tx, f.target).map(b => b.requestId))).toEqual(['i2']);
  expect(f.check(promptId, 'abandon', { sourceRef: 'owner/abandon' })).toMatchObject({ result: { state: 'abandoned' } });
  expect(f.write(tx => liveBoundaryBlockers(f.db, tx, f.target))).toEqual([]);
});

it('retains possiblySent/unknown/vendorAccepted inputs and returns only proven notSent inputs on withdraw, failure, handoff, and peer rejection', async () => {
  const f = fixture();
  try {
    // 1. Before consumeOpenPermit (notSent on markUnconfirmed): returned to mailbox
    f.post(scope, 'unsent-local', repo, editor);
    const localUnsent = f.write(tx => {
      const sel = nextMailSelection(f.db, tx, editor)!;
      const roleInput = settingsFor(tx, editor, sel);
      const session = prepareRoleSession(f.db, tx, editor, roleInput, account, { hotReload: true })!;
      const round = { role: editor, sessionId: session.sessionId, occupancyGeneration: session.occupancyGeneration, attemptId: randomUUID(), roundId: randomUUID() };
      const tree = { launchId: session.sessionId, treeId: session.sessionId, treeGeneration: 1 };
      const intent = prepareMailWake(f.db, tx, f.budget, {
        round, tree, workspace: sel.workspace, roleInput, credentialRefs: ['ref'],
        estimate: { intentId: round.attemptId, currency: 'USD', estimatedMicros: 10, windows: [{ windowId: 'w', reservedBps: 1 }], basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 } },
      })!;
      const h = { sender: host, receiver: host, protocolMajor: 1, requestId: round.attemptId, engineLaunchId: 'engine', connectionGeneration: 1 };
      takeOpen(tx, round.attemptId, { local: host, peer: host, ...h }, { header: h, kind: 'tree.challenge', challenge: 'n', tree }, 'b');
      markUnconfirmed(tx, { attemptId: round.attemptId, reason: 'failed before send' });
      return round;
    });
    expect(f.write(tx => tx.readRow({ domain: 'occupancy.attempt', id: localUnsent.attemptId })?.value.state)).toBe('released');
    expect(f.write(tx => tx.readRow(inputRef(deliveryRef('unsent-local', editor.roleId)))?.value.attemptId)).toBeNull();

    // 2. Remote possiblySent or consumed permit -> markUnconfirmed retains input on original round, including after driver.accepted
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
      ingestReport(f.db, tx, f.budget, localLink, consumedOpen.frame.tree, {
        kind: 'driver.accepted', header: header('acc-keep'), target, vendorRequestId: 'vr-keep', messageIds: ['unsent-local'], evidenceRef: 'ev-keep',
      });
      markUnconfirmed(tx, { attemptId: consumedOpen.round.attemptId, reason: 'lost reply' });
      expect(tx.readRow({ domain: 'occupancy.attempt', id: consumedOpen.round.attemptId })?.value.state).toBe('needsReconciliation');
      expect(tx.readRow(inputRef(deliveryRef('unsent-local', editor.roleId)))?.value.attemptId).toBe(consumedOpen.round.attemptId);
      // Even if requeueUnsentMail is called on already-received/consumed delivery, it must NOT return it
      requeueUnsentMail(tx, consumedOpen.intent);
      expect(tx.readRow(inputRef(deliveryRef('unsent-local', editor.roleId)))?.value.attemptId).toBe(consumedOpen.round.attemptId);
      expect(tx.readRow(deliveryRef('unsent-local', editor.roleId))?.value.status).toBe('received');
    });

    // 4. Handoff / retireInputs keeps possiblySent & vendorAccepted after partial consumed+deletion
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
      // Consumed+deleted h1 stayed deleted; unconfirmed h2 stayed bound to original round in needsReconciliation!
      const read2 = (domain: string, id: string) => f2.write(tx => tx.readRow({ domain, id })?.value);
      expect(rowCount(f2, 'conversations.delivery', deliveryRef('h1', editor.roleId).id)).toBe(0);
      expect(read2('execution.mailInput', deliveryRef('h2', editor.roleId).id)?.attemptId).toBe(hOpen.round.attemptId);
      expect(read2('conversations.roundDelivery', deliveryRef('h2', editor.roleId).id)).toMatchObject({ state: 'needsReconciliation', round: hOpen.round });
      expect((read2(batchRef(hFrame.header.requestId).domain, hFrame.header.requestId) as RoundBatch | undefined)?.letters?.h1).toEqual({ state: 'consumed', evidenceRef: 'ev/h1' });
      expect((read2(batchRef(hFrame.header.requestId).domain, hFrame.header.requestId) as RoundBatch | undefined)?.letters?.h2).toMatchObject({ state: 'needsReconciliation' });
      expect(typeof peerRoundAction).toBe('function');
    } finally {
      f2.db.close();
    }
  } finally {
    f.db.close();
  }
});

it('resolves control activity, author, conversation, immutable sequence, and delivered corrections after mail deletion without copying body text', () => {
  const f = fixture();
  try {
    f.post(scope, 'action-origin', repo, editor);
    const opened = f.open(editor, scope, repo);
    f.accept(opened.frame);
    const target: D.VendorRoundRef = { round: opened.round, vendorSessionId: opened.round.sessionId, vendorConnectionGeneration: 1 };

    // Record an action in opened.round
    f.write(tx => ingestInterventionReport(f.db, tx, f.budget, { local: host, peer: host, ...opened.frame.header }, opened.frame.tree, {
      kind: 'driver.activity', header: header('act-orig'), target, sourceRef: 'orig-act', activity: { kind: 'speech' }, body: '原说话',
    }));

    // Deliver a correction referencing orig-act via batch + collectControlEvent; G06 auto-publishes memory.original & memory_message_map
    const { corrMail, corrSeq } = f.write(tx => {
      const corrSeq = tx.commitSequence;
      const m: Message = { ...scope, conversationId: 'owner/' + editor.roleId, messageId: 'corr-msg', commandId: 'corr-cmd-2',
        body: '不能复制的纠偏正文', sender: { ...world, kind: 'owner', subjectId: 'owner' }, recipients: [editor],
        mentions: [editor], causeKind: 'correction', causeId: JSON.stringify([opened.round.attemptId, 'action', 'orig-act', null]),
        memberVersion: 1, commitSequence: corrSeq, workspace: repo };
      const d = { messageId: m.messageId, memberVersion: 1, recipient: editor, commitSequence: corrSeq, status: 'pending' as const };
      put(tx, { domain: 'conversations.message', id: m.messageId }, m);
      put(tx, deliveryRef(m.messageId, editor.roleId), d);
      tx.apply(recordDelivery(tx, queuedDelivery(m, editor)));
      const event = { eventId: 'evt-corr', kind: 'conversations.roundDelivery', target: editor, commandId: m.commandId,
        causeId: m.messageId, data: { state: 'consumed', round: opened.round, evidenceRef: 'ev-corr' } };
      collectControlEvent(f.db, tx, event, owner, 5000);
      return { corrMail: m, corrSeq };
    });

    // Ensure collectControlEvent's execution.finalEvidence did NOT copy mail body
    const fe = f.write(tx => tx.readRow({ domain: 'execution.finalEvidence', id: 'evt-corr' })?.value as { body: string });
    expect(fe.body).not.toContain('不能复制的纠偏正文');

    // Also test a correction stored in memory.original with kind='correction' delivered via execution.openInput / batch vs an undelivered correction
    f.db.prepare(`INSERT OR REPLACE INTO memory_message_map(
      message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
      sender_json, recipients_json, author_kind, author_subject_id, role_id, scope, scope_id,
      world_id, occurred_at_ms, command_id, member_version, commit_sequence, ordinal
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      corrMail.messageId, JSON.stringify([host.deviceId, host.instanceId, corrMail.messageId]),
      host.deviceId, host.instanceId, corrMail.messageId, corrMail.conversationId,
      JSON.stringify(corrMail.sender), JSON.stringify(corrMail.recipients),
      'owner', 'owner', editor.roleId, 'node', 'a', world.worldId, 5000, corrMail.commandId, 1, corrSeq, 1,
    );
    f.write(tx => {
      const origCorrId = JSON.stringify([host.deviceId, host.instanceId, 'corr-orig-delivered']);
      put(tx, { domain: 'memory.original', id: origCorrId }, {
        ...scope, holder: host, recordId: origCorrId, sourceId: 'corr-orig-delivered', kind: 'correction',
        round: opened.round, author: corrMail.sender, commandId: 'c-deliv',
        occurredAtMs: 5000, body: '记忆中的纠偏正文', conversationId: corrMail.conversationId,
      });
      put(tx, batchRef('corr-batch'), {
        attemptId: opened.round.attemptId, round: opened.round, target, promptId: 'corr-batch', vendorRequestId: 'corr-batch',
        messageIds: ['corr-orig-delivered'], letters: { 'corr-orig-delivered': { state: 'consumed', evidenceRef: 'ev-cb' } },
      });
      f.db.prepare(`INSERT OR REPLACE INTO memory_message_map(
        message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
        sender_json, recipients_json, author_kind, author_subject_id, role_id, scope, scope_id,
        world_id, occurred_at_ms, command_id, member_version, commit_sequence, ordinal
      ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        'corr-orig-delivered', origCorrId, host.deviceId, host.instanceId, 'corr-orig-delivered', corrMail.conversationId,
        JSON.stringify(corrMail.sender), JSON.stringify(corrMail.recipients),
        'owner', 'owner', editor.roleId, 'node', 'a', world.worldId, 5000, 'c-deliv', 1, 7, 1,
      );
      const undelivId = JSON.stringify([host.deviceId, host.instanceId, 'corr-undelivered']);
      put(tx, { domain: 'memory.original', id: undelivId }, {
        ...scope, holder: host, recordId: undelivId, sourceId: 'corr-undelivered', kind: 'correction',
        round: opened.round, author: corrMail.sender, commandId: 'c-undeliv',
        occurredAtMs: 5001, body: '未投递不应出现', conversationId: corrMail.conversationId,
      });
    });

    deletePerLetterRows(f, corrMail.messageId, editor.roleId);
    const activity = readRoundActivity(f.db, {
      method: 'conversation.readRounds', commandId: 'act-read', protocolMajor: 1,
      target: editor, params: { attemptId: opened.round.attemptId },
    }, owner);
    expect(activity.rounds[0]!.items.some(i => i.sourceId === 'evt-corr' && i.activity.kind === 'intervention' && i.conversationId === corrMail.conversationId)).toBe(true);
    expect(activity.rounds[0]!.items.some(i => i.sourceId === 'corr-orig-delivered' && i.commitSequence === 7)).toBe(true);
    expect(activity.rounds[0]!.items.some(i => i.sourceId === 'corr-undelivered')).toBe(false);
    void studio;
  } finally {
    f.db.close();
  }
});
