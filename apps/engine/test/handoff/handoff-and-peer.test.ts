import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { workViews } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { requestApprovalHandler, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import { acknowledgePeerMail, enqueuePeerMail, type PeerMailIndex } from '@rawdesk/command-runtime/peer-outbox';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { issueSessionToken, sessionCaller, sessionDigest } from '@rawdesk/command-runtime/session-caller';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { Message, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import { peerOutboxKey, type PeerMailContent } from '@rawdesk/contracts/devices';
import type { Delivery, SessionToken } from '@rawdesk/contracts/work';
import { asMember } from '@rawdesk/conversations/members';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { applyPendingMemoryReconciliation, worldTransactions, type ReconcileMemoryEntry } from '@rawdesk/sqlite-store/writer';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { prepareHandoffMaterial } from '../../src/execution/handoff-material.js';
import { peerDeliveryStatus } from '../../src/execution/peer-mail-read.js';
import { readRoundActivity } from '../../src/execution/round-activity.js';
import { business, ceo, editor, fixture, host, owner, studio, world } from '../support/world.js';

const roleCaller = (role: RoleAddress): AuthenticatedCaller => ({ ...owner, principal: 'role', subjectId: role.roleId });
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const peerWorld = { deviceId: 'mac-peer', instanceId: 'inst-peer', worldId: 'peer-w' };
const peerIdentity = {
  mode: 'world' as const, worldId: peerWorld.worldId,
  address: peerWorld, fingerprint: 'f'.repeat(64),
};

function clearMailRows(db: DatabaseSync) {
  db.prepare("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery')").run();
}

function setupPeerMailboxFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g08-peer-'));
  const db = openWorldDatabase({ path: join(dir, 'world.db'), world, testSkipSync: true });
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const writer = worldTransactions(db, world);

  const link = { source: world, target: peerWorld, sourceGeneration: 1, connectionGeneration: 1 };
  const route = { source: world, target: peerWorld, sourceGeneration: 1 };
  const asset = {
    scope: { scope: 'world' as const, worldId: world.worldId },
    version: { holder: host, artifactId: 'art-1', version: 1, digest: 'a'.repeat(64) },
  };
  const mail: Message = {
    scope: 'world', worldId: world.worldId, messageId: 'peer-msg-1', conversationId: 'conv-peer', body: 'PRIVATE_PEER_BODY',
    recipients: [{ ...peerWorld, roleId: 'receiver' }], sender: ownerAuthor, memberVersion: 1, commandId: 'peer-send-1', commitSequence: 1,
  };
  const content: PeerMailContent = {
    kind: 'message',
    message: mail,
    attachments: [{
      asset, uploadId: 'up-1', byteLength: 1024,
      chunks: [{ offset: 0, length: 1024, digest: 'b'.repeat(64) }],
    }],
  };

  let outboxKey = '';
  const fakeIndex: PeerMailIndex = {
    lastSent: () => 0,
    receivedCommand: () => undefined,
    receivedPosition: () => ({ confirmedThrough: 0, gaps: [] }),
    intent: () => { throw new Error('acknowledgePeerMail must NOT read outbox via index.intent!'); },
  };

  writer.commit({ protocolMajor: 1, target: world, method: 'fixture.peer', commandId: 'cmd-enqueue', params: {} }, owner, tx => {
    tx.apply({
      rows: [
        { ref: { domain: 'organization.role', id: ceo.roleId }, expectedVersion: 0,
          next: { version: 1, value: { displayName: 'ceo', scope: 'world', worldId: world.worldId, organization: { archived: false, values: { displayName: 'ceo', executionScope: { scope: 'world', worldId: world.worldId } } } } } },
        { ref: { domain: 'organization.role', id: 'other' }, expectedVersion: 0,
          next: { version: 1, value: { displayName: 'other', scope: 'world', worldId: world.worldId, organization: { archived: false, values: { displayName: 'other', executionScope: { scope: 'world', worldId: world.worldId } } } } } },
        { ref: { domain: 'conversations.membership', id: 'conv-peer' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, asMember(ceo), asMember({ ...world, roleId: 'other' })] } } },
        { ref: trustRef(peerWorld), expectedVersion: 0,
          next: { version: 1, value: { peer: peerIdentity, paired: true, connectionGeneration: 1, decisionId: 'p1' } } },
        { ref: { domain: 'conversations.message', id: mail.messageId }, expectedVersion: 0, next: { version: 1, value: mail } },
      ],
    });
    const enq = enqueuePeerMail(tx, fakeIndex, route, content);
    outboxKey = peerOutboxKey(enq.result);
    const nodeEnq = enqueuePeerMail(tx, { ...fakeIndex, lastSent: () => enq.result.sourceSequence }, route, {
      ...content,
      message: { ...mail, ...business('a'), messageId: 'peer-msg-node', commandId: 'peer-send-node' },
    });
    tx.apply({
      ...enq.changes,
      rows: [
        ...enq.changes.rows!,
        ...nodeEnq.changes.rows!,
        { ref: { domain: 'devices.peerSendState', id: outboxKey }, expectedVersion: 1,
          next: { version: 2, value: { status: 'sent' } } },
      ],
    });
    return { commandId: 'cmd-enqueue', status: 'applied', result: { nodeKey: peerOutboxKey(nodeEnq.result) }, commitSequence: tx.commitSequence };
  });

  return { db, writer, link, asset, content, outboxKey, fakeIndex };
}

it('freezes approval mailOrigin on initial request and ignores later report updates', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.write(tx => f.configure(tx, editor, business('a'), 'Edit', 1));
  expect(f.post(business('a'), 'wake-act', studio, editor).status).toBe('received');
  const { round, frame } = f.open(editor, business('a'), studio);
  f.accept(frame);
  const action: LiveManagedAction = {
    binding: {
      actionId: 'act-1', scope: 'node', worldId: world.worldId, scopeId: 'a', operation: 'git.merge',
      target: { kind: 'pullRequestMerge', pullRequest: { repository: 'repo', number: 8 }, targetBranch: 'main',
        headSha: 'a'.repeat(40), strategy: 'squash' },
      execution: host,
      originalAction: { sourceId: 'tool-src', commandId: 'tool-cmd', causeId: 'job-1', originalRef: 'ref/tool-src',
        scope: 'node', worldId: world.worldId, scopeId: 'a', round, holder: host, settingsVersion: frame.permit.binding.settingsVersion },
      mailbox: { role: editor, conversationId: 'owner/editor', messageId: 'act-msg-1' },
      parameterDigest: 'd'.repeat(64),
      request: { kind: 'session', requestId: 'req-1', connectionId: 'c1' },
      expiresAtMs: Date.now() + 60_000,
    },
    parameters: {}, coverage: [],
  };
  f.write(tx => {
    tx.apply({
      rows: [{ ref: { domain: 'approvals.rules', id: 'world' }, expectedVersion: 0,
        next: { version: 1, value: { version: 1, rules: [{ ruleId: 'r1', operation: 'git.merge', repository: 'repo', targetBranch: 'main' }] } } }],
    });
  });
  const reqHandler = requestApprovalHandler((_tx, id) => id === 'act-1' ? action : undefined, () => 4321);
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'approvals.request', target: world, commandId: 'cmd-open-act',
    params: { actionId: 'act-1', operation: 'git.merge', parameters: {}, target: action.binding.target },
  }, owner, reqHandler).status).toBe('applied');

  const savedMailOrigin = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.mailOrigin' AND id='act-1'")
    .get() as { value_json: string }).value_json));
  expect(savedMailOrigin).toMatchObject({ messageId: 'act-msg-1', occurredAtMs: 4321, commandId: 'cmd-open-act' });

  expect(execute(f.writer, {
    protocolMajor: 1, method: 'approvals.request', target: world, commandId: 'cmd-report-act',
    params: { actionId: 'act-1', operation: 'git.merge', parameters: {}, target: action.binding.target, report: 'Extra report' },
  }, owner, reqHandler).status).toBe('applied');
  const afterReport = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.mailOrigin' AND id='act-1'")
    .get() as { value_json: string }).value_json));
  expect(afterReport).toEqual(savedMailOrigin);
});

it('preserves handoff material and remote delivery view after live mail rows are cleared', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.write(tx => f.configure(tx, editor, business('a'), 'Edit', 1));
  expect(f.post(business('a'), 'wake-handoff', studio, editor).status).toBe('received');
  const { frame } = f.open(editor, business('a'), studio);
  f.accept(frame);

  const offer = f.offer(business('a'), 'offer-msg', studio, editor, ceo);
  const assignmentId = (offer as unknown as { result: { assignment: { assignmentId: string } } }).result.assignment.assignmentId;
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'assignments.claim', target: editor, commandId: 'claim-cmd', expectedVersion: 1,
    params: { assignmentId },
  }, roleCaller(editor), f.assignments['assignments.claim']).status).toBe('applied');
  const delRcpt = execute(f.writer, {
    protocolMajor: 1, method: 'assignments.deliver', target: editor, commandId: 'del-cmd',
    params: { assignmentId, messageId: 'del-msg-2', body: 'delivery body', artifacts: [] },
  }, roleCaller(editor), f.assignments['assignments.deliver']);
  expect(delRcpt.status).toBe('applied');
  const deliveryId = (delRcpt as unknown as { result: Delivery }).result.deliveryId;

  f.write(tx => {
    tx.apply({
      rows: [{
        ref: { domain: 'assignments.remoteDelivery', id: deliveryId }, expectedVersion: 0,
        next: { version: 1, value: { assignmentId, deliveryId, remoteSource: { role: ceo, conversationId: 'offers', messageId: 'remote-del' } } },
      }],
    });
  });
  expect(f.post(business('a'), 'chat-note', studio, editor).status).toBe('received');
  f.finish(frame);
  const read = f.open(editor, business('a'), studio);
  expect(read.intent.messageIds).toEqual(['offer-msg', 'chat-note']);
  f.accept(read.frame);
  clearMailRows(f.db);

  const mat = prepareHandoffMaterial(f.db, { world, commitSequence: 999, findReceipt: () => undefined, readRow: (ref) => {
    const r = f.db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
    return r && { version: r.version, value: JSON.parse(r.value_json) };
  } }, {
    mode: 'carry', handoffId: 'ho-1', role: editor, sourceWatermark: watermark(f.db),
    selection: { scope: business('a'), workspace: studio },
    target: { configurationDigest: 'cfg', contextTokens: 8000, outputReserveTokens: 512, estimateMarginTokens: 256, toolDescriptions: 'none' },
    canReadArtifact: () => true,
  });
  const encoded = JSON.stringify(mat);
  expect(encoded).toContain('offer-msg');
  expect(encoded).toContain('delivery body');
  expect(encoded).toContain('chat-note');

  const allRows = (f.db.prepare('SELECT domain, id, version, value_json, commit_sequence FROM current_rows').all() as Array<{
    domain: string; id: string; version: number; value_json: string; commit_sequence: number;
  }>).map(r => ({ ref: { domain: r.domain, id: r.id }, row: { version: r.version, value: JSON.parse(r.value_json) }, commitSequence: r.commit_sequence }));
  const readView = workViews({ watermark: 999, rows: allRows }, () => undefined)['assignments.read']({
    protocolMajor: 1, method: 'assignments.read', target: ceo, commandId: 'view-1', params: { assignmentId },
  });
  expect(readView.deliveries[0]?.remoteSource).toMatchObject({ messageId: 'remote-del' });
});

it('records devices.peerSentLetter without body and serves peerDeliveryStatus after outbox and mail clear', () => {
  const { db, asset, outboxKey } = setupPeerMailboxFixture();
  const sentLetter = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerSentLetter' AND id=?")
    .get(outboxKey) as { value_json: string }).value_json));
  expect(sentLetter).not.toHaveProperty('body');
  expect(sentLetter.messageId).toBe('peer-msg-1');
  expect(sentLetter.scope).toBe('world');
  expect(sentLetter.scopeId).toBeUndefined();
  const sentNode = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerSentLetter' AND id!=? LIMIT 1")
    .get(outboxKey) as { value_json: string }).value_json));
  expect(sentNode).toMatchObject({ messageId: 'peer-msg-node', scope: 'node', scopeId: 'a' });

  db.prepare("DELETE FROM outbox WHERE kind='devices.peerMail'").run();
  clearMailRows(db);

  const otherRole: RoleAddress = { ...world, roleId: 'other' };
  expect(peerDeliveryStatus(
    db, { author: { ...world, kind: 'role', subjectId: 'other' } }, otherRole, { commandId: 'peer-send-1' }, () => true,
  ).peerDeliveries).toBeUndefined();
  const status = peerDeliveryStatus(
    db, { author: ownerAuthor, trustedOwner: true }, ceo, { commandId: 'peer-send-1' }, () => true,
  );
  expect(status.peerDeliveries).toHaveLength(1);
  expect(status.peerDeliveries![0]?.attachments).toEqual([{ asset, state: 'pending' }]);
});

it('acknowledges peer mail from peerSentLetter after outbox clear and rejects missing sent letters', () => {
  const { db, writer, link, asset, content, outboxKey, fakeIndex } = setupPeerMailboxFixture();
  db.prepare("DELETE FROM outbox WHERE kind='devices.peerMail'").run();
  clearMailRows(db);

  writer.commit({ protocolMajor: 1, target: world, method: 'devices.acknowledgeMail', commandId: 'cmd-ack-ready', params: {} }, owner, tx => {
    const record = tx.readRow({ domain: 'devices.peerOutbox', id: outboxKey })!.value as import('@rawdesk/contracts/devices').PeerMailRecord;
    const ackMail = { ...record, targetCommitSequence: 10 };
    acknowledgePeerMail(tx, fakeIndex, link, {
      protocolMajor: 1, connectionGeneration: 1, confirmedThrough: 1, gaps: [], mail: ackMail, state: 'inFlight',
      roles: [{ messageId: 'peer-msg-1', recipient: { ...peerWorld, roleId: 'receiver' }, memberVersion: 1, status: 'consumed', commitSequence: 10 }],
      attachments: [{ asset, state: 'ready', readyReceipt: { commandId: 'ready-1', commitSequence: 10 } }],
    });
    return { commandId: 'cmd-ack-ready', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });
  const finalState = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerSendState' AND id=?")
    .get(outboxKey) as { value_json: string }).value_json));
  expect(finalState).toMatchObject({ status: 'confirmed', attachments: [{ asset, state: 'ready' }] });

  db.prepare("DELETE FROM current_rows WHERE domain='devices.peerSentLetter' AND id=?").run(outboxKey);
  expect(() => writer.commit({ protocolMajor: 1, target: world, method: 'devices.acknowledgeMail', commandId: 'cmd-ack-fail', params: {} }, owner, tx => {
    const ackMail = { ...(tx.readRow({ domain: 'devices.peerOutbox', id: outboxKey })!.value as import('@rawdesk/contracts/devices').PeerMailRecord), targetCommitSequence: 10 };
    acknowledgePeerMail(tx, { ...fakeIndex, intent: () => ({ mail: ackMail, content }) }, link, {
      protocolMajor: 1, connectionGeneration: 1, confirmedThrough: 1, gaps: [], mail: ackMail, state: 'inFlight',
    });
    return { commandId: 'cmd-ack-fail', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  })).toThrow(/peer\.outbox/);
});

it('recovers pre-cut pending originals into carry handoff after mail clear while excluding post-cut entries', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g08-late-'));
  const db = openWorldDatabase({ path: join(dir, 'world.db'), world, testSkipSync: true });
  onTestFinished(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  let failOrigin = true;
  const writer = worldTransactions(db, world, undefined, {
    onMemoryStage(ev) { if (failOrigin && ev.stage === 'original') throw new Error('simulated disk failure'); },
  });
  writer.commit({ protocolMajor: 1, target: world, method: 'fixture.seed', commandId: 'seed-late', params: {} }, owner, tx => {
    tx.apply({
      rows: [
        { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
          next: { version: 1, value: { roleIds: [editor.roleId], organization: { archived: false, values: { executionScope: { scope: 'world', worldId: world.worldId } } } } } },
        { ref: { domain: 'organization.role', id: editor.roleId }, expectedVersion: 0,
          next: { version: 1, value: { displayName: 'editor', scope: 'world', worldId: world.worldId, organization: { archived: false, values: { displayName: 'editor', executionScope: { scope: 'world', worldId: world.worldId } } } } } },
        { ref: { domain: 'conversations.membership', id: 'room-late' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, asMember(editor)] } } },
      ],
    });
    return { commandId: 'seed-late', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });

  writer.commit({ protocolMajor: 1, target: world, method: 'fixture.pre', commandId: 'cmd-pre', params: {} }, owner, tx => {
    const m: Message = {
      ...business('a'), messageId: 'm-late', conversationId: 'room-late', body: 'late constraint body',
      recipients: [editor], sender: ownerAuthor, memberVersion: 1, commandId: 'cmd-pre', commitSequence: tx.commitSequence,
    };
    tx.apply({
      rows: [
        { ref: { domain: 'conversations.message', id: 'm-late' }, expectedVersion: 0, next: { version: 1, value: m } },
        { ref: { domain: 'conversations.delivery', id: JSON.stringify(['m-late', editor.roleId]) }, expectedVersion: 0,
          next: { version: 1, value: { messageId: 'm-late', recipient: editor, memberVersion: 1, status: 'pending', commitSequence: tx.commitSequence } } },
      ],
    });
    return { commandId: 'cmd-pre', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });
  // Memory publication can lag behind the recipient's confirmed consumption.
  writer.commit({ protocolMajor: 1, target: world, method: 'fixture.read', commandId: 'read-late', params: {} }, owner, tx => {
    const id = JSON.stringify(['m-late', editor.roleId]);
    const readRound = { role: editor, sessionId: 's', occupancyGeneration: 1, roundId: 'r', attemptId: 'a' };
    const reading = { readRound, readMode: 'start', commitSequence: tx.commitSequence };
    tx.apply({ rows: [
      { ref: { domain: 'conversations.readInput', id }, expectedVersion: 0, next: { version: 1, value: reading } },
      { ref: { domain: 'conversations.delivery', id }, expectedVersion: 1, next: { version: 2,
        value: { messageId: 'm-late', recipient: editor, memberVersion: 1, status: 'consumed', ...reading } } },
    ] });
    return { commandId: 'read-late', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });
  const cutWatermark = watermark(db);

  failOrigin = false;
  writer.commit({ protocolMajor: 1, target: world, method: 'fixture.after', commandId: 'cmd-after', params: {} }, owner, tx => {
    const m: Message = {
      ...business('a'), messageId: 'm-after', conversationId: 'room-late', body: 'after cut body',
      recipients: [editor], sender: ownerAuthor, memberVersion: 1, commandId: 'cmd-after', commitSequence: tx.commitSequence,
    };
    tx.apply({
      rows: [
        { ref: { domain: 'conversations.message', id: 'm-after' }, expectedVersion: 0, next: { version: 1, value: m } },
        { ref: { domain: 'conversations.delivery', id: JSON.stringify(['m-after', editor.roleId]) }, expectedVersion: 0,
          next: { version: 1, value: { messageId: 'm-after', recipient: editor, memberVersion: 1, status: 'pending', commitSequence: tx.commitSequence } } },
      ],
    });
    return { commandId: 'cmd-after', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });
  const pending = db.prepare("SELECT pending_id, created_commit_sequence, created_ordinal, role_id FROM memory_pending_sources WHERE message_id='m-late'")
    .get() as { pending_id: string; created_commit_sequence: number; created_ordinal: number; role_id: string };
  const lateRecId = originalId({ holder: host, sourceId: 'm-late' });
  const entry: ReconcileMemoryEntry = {
    pendingId: pending.pending_id, category: 'message',
    createdCommitSequence: pending.created_commit_sequence, createdOrdinal: pending.created_ordinal,
    conversationId: 'room-late', roleId: pending.role_id, occurredAtMs: 500,
    record: { holder: host, sourceId: 'm-late', recordId: lateRecId, kind: 'message', ...business('a'),
      role: editor, author: ownerAuthor, commandId: 'cmd-pre', occurredAtMs: 500, body: 'late constraint body', conversationId: 'room-late' },
    message: { messageId: 'm-late', sender: ownerAuthor, recipients: [editor], authorKind: 'owner', authorSubjectId: 'owner',
      ...business('a'), commandId: 'cmd-pre', memberVersion: 1, occurredAtMs: 500 },
  };
  writer.commit({ protocolMajor: 1, target: world, method: 'fixture.rec', commandId: 'cmd-rec-late', params: {} }, owner, tx => {
    expect(applyPendingMemoryReconciliation(db, world, tx, [entry]).failed).toEqual([]);
    return { commandId: 'cmd-rec-late', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });
  clearMailRows(db);

  const txReader = {
    world, commitSequence: watermark(db), findReceipt: () => undefined,
    readRow: (ref: { domain: string; id: string }) => {
      const r = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
      return r && { version: r.version, value: JSON.parse(r.value_json) };
    },
  };
  const common = {
    mode: 'carry' as const, handoffId: 'ho-late', role: editor, sourceWatermark: cutWatermark,
    selection: { scope: business('a'), workspace: studio },
    target: { configurationDigest: 'cfg', contextTokens: 8000, outputReserveTokens: 512, estimateMarginTokens: 256, toolDescriptions: 'none' as const },
    canReadArtifact: () => true,
  };
  const lateMat = prepareHandoffMaterial(db, txReader, {
    ...common, blocks: [{ kind: 'constraint', sources: [{ kind: 'original', holder: host, sourceId: 'm-late' }] }],
  });
  expect(lateMat).toMatchObject({ ok: true });
  expect(JSON.stringify(lateMat)).toContain('late constraint body');

  const postMat = prepareHandoffMaterial(db, txReader, {
    ...common, blocks: [{ kind: 'constraint', sources: [{ kind: 'original', holder: host, sourceId: 'm-after' }] }],
  });
  expect(postMat).toMatchObject({ ok: false, code: 'INVALID_ARGUMENT', reason: 'unavailable' });
});

it('attaches active round context on assignments.dispatch so round activity surfaces dispatch speech', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.write(tx => f.configure(tx, editor, business('a'), 'Edit', 1));
  expect(f.post(business('a'), 'wake-dsp', studio, editor).status).toBe('received');
  const { round, frame } = f.open(editor, business('a'), studio);
  f.accept(frame);

  const issued = issueSessionToken({
    role: editor, execution: host, ...business('a'),
    occupancyGeneration: round.occupancyGeneration, sessionId: round.sessionId, tree: frame.tree,
  });
  f.write(tx => tx.apply(issued.changes));
  const session: SessionToken = {
    role: editor, execution: host, ...business('a'),
    occupancyGeneration: round.occupancyGeneration, sessionId: round.sessionId, tree: frame.tree,
    tokenDigest: sessionDigest(issued.secret), revoked: false,
  };

  expect(f.offer(business('a'), 'dsp-owner-only', studio, ceo, editor).status).toBe('applied');

  const dispatched = execute(f.writer, {
    protocolMajor: 1, method: 'assignments.dispatch', target: editor, commandId: 'cmd-dsp-round',
    params: { ...business('a'), offeredTo: ceo, messageId: 'dsp-in-round', body: 'dispatch offer inside active round', workspace: studio },
  }, sessionCaller(session), f.assignments['assignments.dispatch']);
  expect(dispatched.status).toBe('applied');

  const expectSpeech = (cmdId: string) => {
    const snap = readRoundActivity(f.db, {
      protocolMajor: 1, method: 'conversation.readRounds', target: editor, commandId: cmdId, params: {},
    }, owner);
    const view = snap.rounds.find(r => r.round.attemptId === round.attemptId);
    expect(view?.items).toContainEqual(expect.objectContaining({
      activity: { kind: 'speech', speechSource: 'message' },
      messageId: 'dsp-in-round',
      conversationId: 'direct/["ceo","editor"]',
      recipients: [ceo],
      body: 'dispatch offer inside active round',
      round,
    }));
    expect(view?.items.map(i => (i as { messageId?: string }).messageId)).not.toContain('dsp-owner-only');
  };

  expectSpeech('rd-live');
  clearMailRows(f.db);
  expectSpeech('rd-cleared');
});
