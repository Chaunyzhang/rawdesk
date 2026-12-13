import { expect, it } from 'vitest';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { execute } from '@rawdesk/command-runtime/execute';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { MessageAuthor, RoleAddress, WireCommandEnvelope, WorkspaceRef } from '@rawdesk/contracts/base';
import { readGroupMailbox } from '../../src/group-read.js';
import { snapshotReader } from '../../src/read-worker.js';
import { openRoleActivityRead } from '../../src/role-activity-read.js';
import { blindReplies, canReadMailSource, createSourceAccess, derivedOriginalsWatermark, readBlindReply } from '../../src/source-visibility.js';
import { openWorldDatabase, watermark } from '../../src/world-db.js';
import { applyPendingMemoryReconciliation, worldTransactions } from '../../src/writer.js';

const world = { deviceId: 'mac', instanceId: 'g06-vis', worldId: 'world-vis' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
const authorRole: RoleAddress = { ...world, roleId: 'editor' };
const collectorRole: RoleAddress = { ...world, roleId: 'collector' };
const recipientA: RoleAddress = { ...world, roleId: 'alpha' };
const recipientB: RoleAddress = { ...world, roleId: 'beta' };
const outsiderRole: RoleAddress = { ...world, roleId: 'outsider' };
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const roleAuthor = (role: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: role.roleId });
const ownerCaller: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const callerOf = (role: RoleAddress): AuthenticatedCaller => ({ source: host, principal: 'role', subjectId: role.roleId, sourceGeneration: 1 });
const trustedOwner = (c: AuthenticatedCaller) => c.principal === 'owner' && c.sourceGeneration === 1;
const viewerOf = (role: RoleAddress) => ({ author: roleAuthor(role) });

function wire(method: string, commandId: string, params: Record<string, unknown>, expectedVersion?: number): WireCommandEnvelope {
  return { protocolMajor: 1, target: world, method, commandId, params, ...(expectedVersion !== undefined && { expectedVersion }) };
}

function seedRoles(db: ReturnType<typeof openWorldDatabase>) {
  const w = worldTransactions(db, world);
  w.commit(wire('fixture.org', 'org-vis', {}), ownerCaller, (tx) => {
    tx.apply({
      rows: [
        { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
          next: { version: 1, value: { office: workspace, roleIds: ['editor', 'collector', 'alpha', 'beta', 'outsider'] } } },
        ...[authorRole, collectorRole, recipientA, recipientB, outsiderRole].map(r => ({
          ref: { domain: 'organization.role', id: r.roleId }, expectedVersion: 0,
          next: { version: 1, value: { displayName: r.roleId, scope: 'world', worldId: world.worldId } },
        })),
      ],
    });
    return { status: 'applied', commandId: 'org-vis', result: {}, commitSequence: tx.commitSequence };
  });
}

it('isolates pending blind replies, blocks collector reveal with WRITE_CONFLICT and outsider reveal with ACCESS_DENIED, then reveals after reconcile', () => {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    seedRoles(db);
    let injectBlindFault = true;
    const faulty = worldTransactions(db, world, undefined, {
      now: () => 4000,
      onMemoryStage(ev) {
        if (ev.stage === 'blindReply' && injectBlindFault) {
          injectBlindFault = false;
          throw new Error('Injected blindReply SAVEPOINT fault');
        }
      },
    });
    const safe = worldTransactions(db, world, undefined, { now: () => 4100 });
    const groups = groupHandlers({ readBlindReply: (v, c, r) => readBlindReply(db, v, c, r), trustedOwner, now: () => 4000 });

    expect(execute(safe, wire('conversation.open', 'cmd-open-blind', {
      conversationId: 'panel', members: [authorRole, collectorRole, recipientA, recipientB].map(roleAuthor), collector: roleAuthor(collectorRole),
    }), ownerCaller, groups['conversation.open']).status).toBe('applied');

    // Post a source message authored by authorRole and cited by the blind reply.
    expect(execute(safe, wire('conversation.send', 'cmd-cit', {
      kind: 'post', conversationId: 'panel', messageId: 'cited-msg', body: 'cited draft',
    }), callerOf(authorRole), groups['conversation.send']).status).toBe('received');

    // File blind reply under injected SAVEPOINT fault.
    const blindCmd = wire('conversation.send', 'cmd-br-pending', {
      kind: 'blindReply', conversationId: 'panel', replyId: 'br-1', body: 'PRIVATE_BLIND_BODY',
      sourceRefs: [{ holder: host, sourceId: 'cited-msg' }],
    });
    const brRcpt = execute(faulty, blindCmd, callerOf(authorRole), groups['conversation.send']);
    expect(brRcpt.status).toBe('received');
    const brSeq = 'commitSequence' in brRcpt ? brRcpt.commitSequence : 0;

    // Pending blind reply is isolated from current_rows, receipts, chat, and direct record probes.
    expect(db.prepare('SELECT count(*) AS n FROM memory_blind_originals').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM memory_pending_blind_replies').get()).toEqual({ n: 1 });
    const snap = snapshotReader(db);
    expect(snap({ domains: ['conversations.message', 'conversations.delivery', 'memory.original'], eventsAfter: 0 }).rows
      .map(r => r.ref.id)).not.toContain('br-1');
    expect(readGroupMailbox(db, viewerOf(outsiderRole), { role: outsiderRole }).entries).toEqual([]);
    expect(readBlindReply(db, viewerOf(collectorRole), 'panel', 'br-1')?.body).toBe('PRIVATE_BLIND_BODY');
    expect(readBlindReply(db, viewerOf(outsiderRole), 'panel', 'br-1')).toBeUndefined();
    const blindRecordKey = JSON.stringify(['panel', 'br-1']);
    const blindRecId = originalId({ holder: host, sourceId: blindRecordKey });
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: blindRecordKey, recordId: blindRecId })).toBe(false);
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: blindRecordKey, recordId: blindRecId })).toBe(false);
    // Probe with arbitrary sourceId but pending blind recordId must also be blocked.
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: 'probe-id', recordId: blindRecId })).toBe(false);
    expect(canReadMailSource(db, viewerOf(collectorRole), { holder: host, sourceId: blindRecordKey, recordId: blindRecId })).toBe(true);
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: 'cited-msg' })).toBe(false);

    // Seed toolCall + paired toolResult + pending action referencing the blind reply & restricted cited-msg while pending!
    safe.commit(wire('fixture.pendingAction', 'cmd-act-pending', {}), ownerCaller, (tx) => {
      const round = { role: authorRole, attemptId: 'att-p', sessionId: 'sess-p', occupancyGeneration: 1, roundId: 'r-p' };
      tx.apply({
        rows: [
          {
            ref: { domain: 'occupancy.attempt', id: 'att-p' }, expectedVersion: 0,
            next: { version: 1, value: { binding: { scope: 'world', worldId: world.worldId, round, settingsVersion: 'v1' }, tree: { treeId: 't-p', treeGeneration: 1, launchId: 'l-p' } } },
          },
          {
            ref: { domain: 'execution.finalEvidence', id: 'tc-blind' }, expectedVersion: 0,
            next: { version: 1, value: {
              holder: host, sourceId: 'tc-blind', round, originalRef: 'ref-blind-tool', commandId: 'cmd-tc', causeId: 'cited-msg',
              settingsVersion: 'v1', scope: 'world', worldId: world.worldId, occurredAtMs: 4005, kind: 'action',
              activity: { kind: 'toolCall', toolCallId: 'call-br', toolName: 'conversation_send' },
              body: JSON.stringify({ kind: 'driver.toolRequest', toolName: 'conversation_send',
                input: { params: { kind: 'blindReply', conversationId: 'panel', replyId: 'br-1' } } }),
            } },
          },
          {
            ref: { domain: 'execution.finalEvidence', id: 'tr-blind' }, expectedVersion: 0,
            next: { version: 1, value: {
              holder: host, sourceId: 'tr-blind', round, originalRef: 'ref-blind-tool', commandId: 'cmd-tr', causeId: 'cited-msg',
              settingsVersion: 'v1', scope: 'world', worldId: world.worldId, occurredAtMs: 4006, kind: 'result',
              activity: { kind: 'toolResult', toolCallId: 'call-br', toolName: 'conversation_send' },
              body: JSON.stringify({ blindReplies: [{ conversationId: 'panel', replyId: 'br-1' }], cited: { sourceId: 'cited-msg' } }),
            } },
          },
          {
            ref: { domain: 'approvals.action', id: 'act-pending-cited' }, expectedVersion: 0,
            next: { version: 1, value: { binding: { actionId: 'act-pending-cited', scope: 'world', worldId: world.worldId,
              execution: host, operation: 'op', target: {}, parameterDigest: 'b'.repeat(64), expiresAtMs: 999999,
              originalAction: { holder: host, sourceId: 'cited-msg', round: { ...round, role: collectorRole }, settingsVersion: 'v1' },
              mailbox: { role: collectorRole, conversationId: 'panel', messageId: 'cited-msg' },
              request: { kind: 'session', connectionId: 'c0', requestId: 'r0' } } } },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-act-pending', result: {}, commitSequence: tx.commitSequence };
    });
    // Both canReadMailSource and openRoleActivityRead.canReadSourceRef hide blind toolCall/toolResult from unauthorized readers while visible to collector/author.
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: 'tc-blind' })).toBe(false);
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: 'tr-blind' })).toBe(false);
    expect(canReadMailSource(db, viewerOf(recipientA), { holder: host, sourceId: 'tr-blind' })).toBe(false);
    expect(canReadMailSource(db, viewerOf(collectorRole), { holder: host, sourceId: 'tc-blind' })).toBe(true);
    expect(canReadMailSource(db, viewerOf(collectorRole), { holder: host, sourceId: 'tr-blind' })).toBe(true);

    for (const role of [collectorRole, recipientA, outsiderRole]) {
      const snapshot = createSourceAccess(db, world, viewerOf(role), { staticSnapshot: true });
      const prefetched = createSourceAccess(db, world, viewerOf(role), { staticSnapshot: true });
      expect(prefetched.roundSources!(['att-p']).filter(row => row.parsed)).toHaveLength(2);
      for (const sourceId of ['tc-blind', 'tr-blind']) {
        expect(snapshot.canReadId(sourceId)).toBe(role === collectorRole);
        expect(prefetched.canReadId(sourceId)).toBe(role === collectorRole);
      }
    }
    const actPendingCollector = openRoleActivityRead(db, { world, roleId: collectorRole.roleId }, viewerOf(collectorRole));
    expect(actPendingCollector.mailIsVisible('cited-msg')).toBe(true);
    expect(actPendingCollector.canReadAction('act-pending-cited')).toBe(true);
    expect(actPendingCollector.canReadSourceRef('att-p', 'ref-blind-tool')).toBe(true);
    const actPendingOutsider = openRoleActivityRead(db, { world, roleId: outsiderRole.roleId }, viewerOf(outsiderRole));
    expect(actPendingOutsider.mailIsVisible('cited-msg')).toBe(false);
    expect(actPendingOutsider.canReadAction('act-pending-cited')).toBe(false);
    expect(actPendingOutsider.canReadSourceRef('att-p', 'ref-blind-tool')).toBe(false);
    expect(actPendingOutsider.canReadId(blindRecId)).toBe(false);

    // Collector reveal while pending -> WRITE_CONFLICT (retry: reconcileFirst), zero deliveries written.
    const revealCmd = wire('conversation.send', 'cmd-rev-pending', {
      kind: 'reveal', conversationId: 'panel', replyId: 'br-1', messageId: 'shown-br', recipients: [recipientA, recipientB], memberVersion: 1,
    });
    expect(execute(safe, revealCmd, callerOf(collectorRole), groups['conversation.send'])).toEqual({
      commandId: 'cmd-rev-pending',
      status: 'failed',
      error: { code: 'WRITE_CONFLICT', location: 'params.replyId', correlationId: 'cmd-rev-pending', retry: 'reconcileFirst' },
    });
    // Unauthorized role reveal while pending -> ACCESS_DENIED (NOT WRITE_CONFLICT).
    expect(execute(safe, { ...revealCmd, commandId: 'cmd-rev-unauth' }, callerOf(outsiderRole), groups['conversation.send'])).toEqual({
      commandId: 'cmd-rev-unauth',
      status: 'failed',
      error: { code: 'ACCESS_DENIED', location: 'params.replyId', correlationId: 'cmd-rev-unauth', retry: 'none' },
    });
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.revealDelivery'").get()).toEqual({ n: 0 });

    // Derived watermark lags ONLY affected parties (author/collector/trusted owner), while unaffected outsider sees full W.
    expect(derivedOriginalsWatermark(db, watermark(db), { roleId: collectorRole.roleId, viewer: viewerOf(collectorRole) })).toBe(brSeq - 1);
    expect(derivedOriginalsWatermark(db, watermark(db), { roleId: outsiderRole.roleId, viewer: viewerOf(outsiderRole) })).toBe(watermark(db));

    // Reconcile pending blind reply and verify preserved created_* vs updated published_*.
    const pendingBlind = db.prepare('SELECT * FROM memory_pending_blind_replies').get() as Record<string, unknown>;
    const recRcpt = safe.commit(wire('memory.reconcile', 'cmd-rec-br', {}), ownerCaller, (tx) => {
      const outcome = applyPendingMemoryReconciliation(db, world, tx, [{
        pendingId: JSON.stringify(['blindReply', 'panel', 'br-1']),
        category: 'blindReply',
        createdCommitSequence: Number(pendingBlind.created_commit_sequence),
        createdOrdinal: Number(pendingBlind.created_ordinal),
        conversationId: 'panel',
        occurredAtMs: Number(pendingBlind.occurred_at_ms),
        blindReply: {
          conversationId: 'panel', replyId: 'br-1', holder: host, worldId: world.worldId, scope: 'world',
          memberVersion: 1, author: roleAuthor(authorRole), collector: roleAuthor(collectorRole),
          body: 'PRIVATE_BLIND_BODY', sourceRefs: [{ holder: host, sourceId: 'cited-msg' }],
          commandId: String(pendingBlind.command_id), occurredAtMs: Number(pendingBlind.occurred_at_ms),
        },
      }]);
      expect(outcome.failed).toEqual([]);
      expect(outcome.publishedIds).toHaveLength(1);
      return { status: 'applied', commandId: 'cmd-rec-br', result: {}, commitSequence: tx.commitSequence };
    });
    expect(recRcpt.status).toBe('applied');
    expect(db.prepare('SELECT count(*) AS n FROM memory_pending_blind_replies').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT count(*) AS n FROM memory_pending_sources').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT created_commit_sequence, published_commit_sequence FROM memory_blind_originals WHERE reply_id=?').get('br-1'))
      .toEqual({ created_commit_sequence: brSeq, published_commit_sequence: watermark(db) });

    // Collector reveal now succeeds!
    expect(execute(safe, { ...revealCmd, commandId: 'cmd-rev-ok' }, callerOf(collectorRole), groups['conversation.send']).status).toBe('applied');
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='conversations.revealDelivery'").get()).toEqual({ n: 2 });

    // Seed assignment, delivery, and managed action pointing to shown-br to verify workIsVisible & canReadAction pre/post deletion.
    safe.commit(wire('fixture.work', 'cmd-work-link', {}), ownerCaller, (tx) => {
      const round = { role: recipientA, attemptId: 'att-w', sessionId: 'sess-w', occupancyGeneration: 1, roundId: 'r-w' };
      tx.apply({
        rows: [
          {
            ref: { domain: 'assignments.assignment', id: 'assign-1' }, expectedVersion: 0,
            next: { version: 1, value: { assignmentId: 'assign-1', scope: 'world', worldId: world.worldId, workspace,
              dispatchCommandId: 'cmd-disp-w', origin: { role: recipientA, conversationId: 'panel', messageId: 'shown-br' } } },
          },
          {
            ref: { domain: 'assignments.delivery', id: 'deliv-1' }, expectedVersion: 0,
            next: { version: 1, value: { deliveryId: 'deliv-1', assignmentId: 'assign-1', commandId: 'cmd-deliv-w',
              sender: { role: recipientA }, initiator: roleAuthor(recipientA),
              mail: { role: recipientA, conversationId: 'panel', messageId: 'shown-br' }, artifacts: [] } },
          },
          {
            ref: { domain: 'approvals.action', id: 'act-1' }, expectedVersion: 0,
            next: { version: 1, value: { binding: { actionId: 'act-1', scope: 'world', worldId: world.worldId,
              execution: host, operation: 'op', target: {}, parameterDigest: 'a'.repeat(64), expiresAtMs: 999999,
              originalAction: { holder: host, sourceId: 'cited-msg', round, settingsVersion: 'v1' },
              mailbox: { role: recipientA, conversationId: 'panel', messageId: 'shown-br' },
              request: { kind: 'session', connectionId: 'c1', requestId: 'r1' } } } },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-work-link', result: {}, commitSequence: tx.commitSequence };
    });

    // Pre-deletion and post-deletion visibility checks across recipientA, recipientB, collector, and outsider.
    const sampleAssign = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.assignment' AND id='assign-1'").get() as { value_json: string }).value_json));
    const sampleDeliv = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.delivery' AND id='deliv-1'").get() as { value_json: string }).value_json));
    const checkAccess = () => {
      for (const viewer of [viewerOf(recipientA), viewerOf(recipientB), viewerOf(collectorRole), { author: ownerAuthor, trustedOwner: true }]) {
        expect(canReadMailSource(db, viewer, { holder: host, sourceId: 'shown-br' })).toBe(true);
        const access = createSourceAccess(db, world, viewer);
        expect(access.mailIsVisible('shown-br')).toBe(true);
        expect(access.workIsVisible(sampleAssign)).toBe(true);
        expect(access.workIsVisible(sampleDeliv)).toBe(true);
        expect(access.messageLink('shown-br')).toMatchObject({ sourceId: 'shown-br' });
      }
      expect(createSourceAccess(db, world, viewerOf(collectorRole)).canReadAction('act-1')).toBe(true);
      expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: host, sourceId: 'shown-br' })).toBe(false);
      const outAccess = createSourceAccess(db, world, viewerOf(outsiderRole));
      expect(outAccess.mailIsVisible('shown-br')).toBe(false);
      expect(outAccess.workIsVisible(sampleAssign)).toBe(false);
      expect(outAccess.workIsVisible(sampleDeliv)).toBe(false);
      expect(outAccess.canReadAction('act-1')).toBe(false);
    };
    checkAccess();

    // Seed foreign cross-world message restricted via remote holder ref, plus an action-caused message NOT directly in source_refs,
    // then verify all 4 security/visibility guarantees AFTER deleting mail rows!
    const remoteHost = { deviceId: 'remote-dev', instanceId: 'remote-inst' };
    const foreignSender: MessageAuthor = { ...remoteHost, worldId: 'foreign-w', kind: 'role', subjectId: 'foreign-sender' };
    safe.commit(wire('fixture.sec', 'cmd-sec-links', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'conversations.message', id: 'msg-foreign-cit' }, expectedVersion: 0,
            next: { version: 1, value: { conversationId: 'panel', messageId: 'msg-foreign-cit', commandId: 'cmd-fcit',
              body: 'foreign body', scope: 'world', worldId: world.worldId, workspace, sender: foreignSender, recipients: [collectorRole], memberVersion: 1, commitSequence: tx.commitSequence } },
          },
          {
            ref: { domain: 'conversations.message', id: 'msg-act-caused' }, expectedVersion: 0,
            next: { version: 1, value: { conversationId: 'panel', messageId: 'msg-act-caused', commandId: 'cmd-acaused',
              body: 'action triggered mail', scope: 'world', worldId: world.worldId, workspace, sender: ownerAuthor, recipients: [recipientA],
              memberVersion: 1, causeKind: 'action', causeId: 'act-1', commitSequence: tx.commitSequence } },
          },
        ],
      });
      return { status: 'applied', commandId: 'cmd-sec-links', result: {}, commitSequence: tx.commitSequence };
    });
    // Restrict foreign citation via remote sender holder key as a second blind reply reference.
    const foreignBlindRcpt = safe.commit(wire('conversation.send', 'cmd-br-foreign', {}), callerOf(authorRole), (tx) => {
      const filed = fileBlindReply(tx, {
        kind: 'blindReply', conversationId: 'panel', replyId: 'br-2', body: 'PRIVATE_2',
        sourceRefs: [{ holder: remoteHost, sourceId: 'msg-foreign-cit' }],
      }, roleAuthor(authorRole), 'cmd-br-foreign', 2900);
      if ('error' in filed) throw new Error(JSON.stringify(filed.error));
      tx.apply(filed.changes);
      return { status: 'received', commandId: 'cmd-br-foreign', result: filed.result, commitSequence: tx.commitSequence };
    });
    expect(foreignBlindRcpt.status).toBe('received');

    // Delete conversations.message and conversations.delivery rows -> openRoleActivityRead & provenance remain exact.
    db.exec("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery') AND (id IN ('shown-br','msg-foreign-cit','msg-act-caused') OR id LIKE '[\"shown-br\",%')");
    checkAccess();
    const actCollector = openRoleActivityRead(db, { world, roleId: collectorRole.roleId }, viewerOf(collectorRole));
    expect(actCollector.mailIsVisible('shown-br')).toBe(true);
    expect(actCollector.canReadAction('act-1')).toBe(true);
    expect(actCollector.workIsVisible(sampleAssign)).toBe(true);
    expect(actCollector.workIsVisible(sampleDeliv)).toBe(true);
    expect(actCollector.mailIsVisible('msg-foreign-cit')).toBe(true);
    const actA = openRoleActivityRead(db, { world, roleId: recipientA.roleId }, viewerOf(recipientA));
    expect(actA.mailIsVisible('shown-br')).toBe(true);
    expect(actA.workIsVisible(sampleAssign)).toBe(true);
    expect(actA.canReadAction('act-1')).toBe(false);
    const actOut = openRoleActivityRead(db, { world, roleId: outsiderRole.roleId }, viewerOf(outsiderRole));
    expect(actOut.mailIsVisible('shown-br')).toBe(false);
    expect(actOut.workIsVisible(sampleAssign)).toBe(false);
    expect(actOut.canReadAction('act-1')).toBe(false);
    // Deleted action-caused message cannot leak via canReadId or causeId!
    expect(actOut.mailIsVisible('msg-act-caused')).toBe(false);
    expect(actOut.canReadId('msg-act-caused')).toBe(false);
    // Deleted cross-world incoming message retains remote-holder restriction check!
    expect(actOut.mailIsVisible('msg-foreign-cit')).toBe(false);
    // directMailSource holder disambiguation: querying remote host with coinciding sourceId 'shown-br' does not confuse with local revealed 'shown-br'.
    expect(canReadMailSource(db, viewerOf(outsiderRole), { holder: { deviceId: 'other', instanceId: 'remote' }, sourceId: 'shown-br' })).toBe(true);

    // Nested/interleaved blindReplies() iteration over cached StatementSync must not invalidate outer cursor.
    const ownerView = { author: ownerAuthor, trustedOwner: true };
    const outerIds: string[] = [];
    const nestedSnapshots: string[][] = [];
    for (const outer of blindReplies(db, ownerView, 0)) {
      outerIds.push(outer.replyId);
      nestedSnapshots.push([...blindReplies(db, ownerView, 0)].map(r => r.replyId));
    }
    expect(outerIds).toEqual(['br-1', 'br-2']);
    expect(nestedSnapshots).toEqual([['br-1', 'br-2'], ['br-1', 'br-2']]);
  } finally {
    db.close();
  }
});
