import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { expect, it, onTestFinished } from 'vitest';
import { assignmentHandlers, workViews } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import { requestApprovalHandler, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import { acknowledgePeerMail, enqueuePeerMail, type PeerMailIndex } from '@rawdesk/command-runtime/peer-outbox';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { Message, MessageAuthor, RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { peerOutboxKey, type PeerMailContent } from '@rawdesk/contracts/devices';
import type { ArtifactVersion, Delivery } from '@rawdesk/contracts/work';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { prepareHandoffMaterial } from '../../../src/execution/handoff-material.js';
import { peerDeliveryStatus } from '../../../src/execution/peer-mail-read.js';
import { business, ceo, editor, fixture, host, office, owner, repo, studio, world } from '../../stage-2/task-4/fixture.js';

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

it('freezes approvals.mailOrigin via noteMemoryContext and keeps handoff material intact after mail clear & SAVEPOINT pending', () => {
  const f = fixture();
  onTestFinished(() => f.db.close());
  f.write(tx => {
    f.configure(tx, editor, business('a'), 'Edit', 1);
  });

  // 1. Open approval request and verify immutable approvals.mailOrigin (kept intact when report updates & after clear).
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

  // Second report updates approval without clobbering approvals.mailOrigin.
  expect(execute(f.writer, {
    protocolMajor: 1, method: 'approvals.request', target: world, commandId: 'cmd-report-act',
    params: { actionId: 'act-1', operation: 'git.merge', parameters: {}, target: action.binding.target, report: 'Extra report' },
  }, owner, reqHandler).status).toBe('applied');
  const afterReport = JSON.parse(String((f.db.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.mailOrigin' AND id='act-1'")
    .get() as { value_json: string }).value_json));
  expect(afterReport).toEqual(savedMailOrigin);

  // 2. Dispatch + deliver assignment, add remoteDelivery, clear mail rows, check handoff material & workViews.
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
  clearMailRows(f.db);

  // Handoff carry collects cleared dispatch, delivery, and chat original without requiring conversations.message!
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

  // Direct assignment-commands workViews preserves remoteSource even without live message row.
  const allRows = (f.db.prepare("SELECT domain, id, version, value_json, commit_sequence FROM current_rows").all() as Array<{
    domain: string; id: string; version: number; value_json: string; commit_sequence: number;
  }>).map(r => ({ ref: { domain: r.domain, id: r.id }, row: { version: r.version, value: JSON.parse(r.value_json) }, commitSequence: r.commit_sequence }));
  const readView = workViews({ watermark: 999, rows: allRows }, () => undefined)['assignments.read']({
    protocolMajor: 1, method: 'assignments.read', target: ceo, commandId: 'view-1', params: { assignmentId },
  });
  expect(readView.deliveries[0]?.remoteSource).toMatchObject({ messageId: 'remote-del' });
});

it('switches peer-outbox and peer-mail-read to devices.peerSentLetter without body and rejects missing origin with zero outbox fallback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g08-peer-'));
  const db = openWorldDatabase({ path: join(dir, 'world.db'), world, testSkipFullfsync: true });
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
          next: { version: 1, value: { displayName: 'ceo', scope: 'world', worldId: world.worldId } } },
        { ref: trustRef(peerWorld), expectedVersion: 0,
          next: { version: 1, value: { peer: peerIdentity, paired: true, connectionGeneration: 1, decisionId: 'p1' } } },
        { ref: { domain: 'conversations.message', id: mail.messageId }, expectedVersion: 0, next: { version: 1, value: mail } },
      ],
    });
    const enq = enqueuePeerMail(tx, fakeIndex, route, content);
    outboxKey = peerOutboxKey(enq.result);
    tx.apply({
      ...enq.changes,
      rows: [
        ...enq.changes.rows!,
        { ref: { domain: 'devices.peerSendState', id: outboxKey }, expectedVersion: 1,
          next: { version: 2, value: { status: 'sent' } } },
      ],
    });
    return { commandId: 'cmd-enqueue', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });

  // Verify devices.peerSentLetter contains NO body field.
  const sentLetter = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerSentLetter' AND id=?")
    .get(outboxKey) as { value_json: string }).value_json));
  expect(sentLetter).not.toHaveProperty('body');
  expect(sentLetter.messageId).toBe('peer-msg-1');

  // Clear outbox (devices.peerMail) AND conversations.message/delivery!
  db.prepare("DELETE FROM outbox WHERE kind='devices.peerMail'").run();
  clearMailRows(db);

  // peerDeliveryStatus works after outbox + conversations.message cleared!
  const status = peerDeliveryStatus(
    db, { author: ownerAuthor, trustedOwner: true }, ceo, { commandId: 'peer-send-1' }, () => true,
  );
  expect(status.peerDeliveries).toHaveLength(1);
  expect(status.peerDeliveries![0]?.attachments).toEqual([{ asset, state: 'pending' }]);

  // acknowledgePeerMail works after outbox cleared, transitioning pending -> ready!
  writer.commit({ protocolMajor: 1, target: world, method: 'devices.acknowledgeMail', commandId: 'cmd-ack-ready', params: {} }, owner, tx => {
    const record = tx.readRow({ domain: 'devices.peerOutbox', id: outboxKey })!.value as import('@rawdesk/contracts/devices').PeerMailRecord;
    const ackMail = { ...record, targetCommitSequence: 10 };
    acknowledgePeerMail(tx, fakeIndex, link, {
      protocolMajor: 1, connectionGeneration: 1, confirmedThrough: 1, gaps: [], mail: ackMail,
      roles: [{ messageId: 'peer-msg-1', recipient: { ...peerWorld, roleId: 'receiver' }, memberVersion: 1, status: 'consumed', commitSequence: 10 }],
      attachments: [{ asset, state: 'ready', readyReceipt: { commandId: 'ready-1', commitSequence: 10 } }],
    });
    return { commandId: 'cmd-ack-ready', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  });
  const finalState = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerSendState' AND id=?")
    .get(outboxKey) as { value_json: string }).value_json));
  expect(finalState).toMatchObject({ status: 'confirmed', attachments: [{ asset, state: 'ready' }] });

  // Negative boundary: deleting devices.peerSentLetter MUST reject acknowledgePeerMail even if index.intent would succeed.
  db.prepare("DELETE FROM current_rows WHERE domain='devices.peerSentLetter' AND id=?").run(outboxKey);
  expect(() => writer.commit({ protocolMajor: 1, target: world, method: 'devices.acknowledgeMail', commandId: 'cmd-ack-fail', params: {} }, owner, tx => {
    const ackMail = { ...(tx.readRow({ domain: 'devices.peerOutbox', id: outboxKey })!.value as import('@rawdesk/contracts/devices').PeerMailRecord), targetCommitSequence: 10 };
    acknowledgePeerMail(tx, { ...fakeIndex, intent: () => ({ mail: ackMail, content }) }, link, {
      protocolMajor: 1, connectionGeneration: 1, confirmedThrough: 1, gaps: [], mail: ackMail,
    });
    return { commandId: 'cmd-ack-fail', status: 'applied', result: {}, commitSequence: tx.commitSequence };
  })).toThrow(/peer\.outbox/);
});
