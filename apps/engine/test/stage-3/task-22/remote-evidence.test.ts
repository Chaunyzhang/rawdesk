import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { archiveBinding } from '@rawdesk/artifact-store/raw-segments';
import { approvalIdFor } from '@rawdesk/approvals/decision';
import { peerSendHandler } from '@rawdesk/command-runtime/assignment-commands';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { canonicalJson, type ActivitySnapshot } from '@rawdesk/contracts/base';
import { peerCommandKey, peerParamsDigest, type PeerMailContent } from '@rawdesk/contracts/devices';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import { execute } from '@rawdesk/command-runtime/execute';
import { trustRef } from '@rawdesk/privacy/device-trust';
import { browserRuntimeReason, grantRef } from '@rawdesk/privacy/grant';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import type { RemoteStreamSegment } from '@rawdesk/contracts/tree';
import { peerId } from '@rawdesk/devices/routes';
import { localLog } from '@rawdesk/diagnostics/local-log';
import { worldCommit } from '../../../src/runtime/writer-commands.js';
import { roundWriterActions } from '../../../src/execution/reconnect-actions.js';
import { reconcileAction } from '../../../src/execution/provider-requests.js';
import { worldPeerMail } from '../../../src/execution/peer-receive.js';
import { put } from '../../../src/execution/wake.js';
import { readWorldActivity, readWorldView } from '../../../src/runtime/world-views.js';
import { world, editor, execution, host, fixture, owner, opened, route, peer, deliveryCommands } from '../task-21/fixture.js';

const ordinary = { ...owner, principal: 'role' as const, subjectId: 'ceo' };
function activity(db: ReturnType<typeof fixture>['db'], params: Record<string, unknown> = {}, caller = owner as typeof owner | typeof ordinary,
  trustedOwner = caller.principal === 'owner', after?: number) {
  const method = after === undefined ? 'activity.query' : 'activity.subscribe';
  const reqParams = after === undefined ? params : { ...params, after: { commitSequence: after, atCommitEnd: true } };
  return readWorldActivity(db, world, { request: { protocolMajor: 1, commandId: params.cursor ? 'next' : 'view', target: world,
    method, params: reqParams }, caller, trustedOwner },
  { connectionGeneration: 1 }) as ActivitySnapshot & { through: { commitSequence: number } };
}

it('follows the original round, settlement and delivery without substituting the host archive ACK for executor release', async () => {
  const f = fixture();
  try {
    const { round, tree, launch, permit, budget, assignmentId, caller } = opened(f);
    const original = { round, tree, execution };
    const commandId = 'return-from-executor';
    const content = 'the retained revision';
    const commit = createHash('sha256').update(content).digest('hex');
    const ref = 'refs/heads/rawdesk-delivery/' +
      createHash('sha256').update(canonicalJson([world, assignmentId, round.attemptId, commandId])).digest('hex');
    const { run } = deliveryCommands(f, '', async () => ({ commit, ref }));
    expect(await run({ protocolMajor: 1, method: 'assignments.deliver', commandId, target: editor,
      params: { assignmentId, messageId: 'host-copy', body: '已交货', reported: { commit }, artifacts: [] } }, caller))
      .toMatchObject({ status: 'applied' });
    const header = { ...launch.header, sender: execution, receiver: host };
    const segment: RemoteStreamSegment = { kind: 'execution.segment', header, origin: original, stream: 'rawOutput',
      first: 2, last: 2, byteLength: 18, digest: 'b'.repeat(64) };
    const postMessage = vi.fn((sequence: number) => {
      expect(sequence).toBe(watermark(f.db));
      expect(f.db.prepare("SELECT id FROM current_rows WHERE domain='artifacts.remoteArchive'").get()).toBeDefined();
    });
    const commitFor = worldCommit(f.writer, world, owner);
    const actions = roundWriterActions({ db: f.db, commit: commitFor, identity: { world, engineLaunchId: 'writer' },
      committed: { postMessage }, liveControls: new Map() } as unknown as Parameters<typeof roundWriterActions>[0]);
    function archive(first: number) {
      return actions.peerRound!({ method: 'archiveSegment', peer: route(1, 'writer', permit.binding.accountRef), params: {
        segment: { ...segment, first, last: first },
        archived: { ...archiveBinding(permit.binding, tree), stream: 'rawOutput', first, last: first, bytes: 18,
          sha256: segment.digest, file: 'internal/archive/path' },
      } });
    }
    expect(archive(2)).toMatchObject({ contiguousThrough: 0, gaps: [{ first: 1, last: 1 }] });
    expect(postMessage).toHaveBeenCalledTimes(1);
    f.write(tx => {
      const target = { round, vendorSessionId: 'fixture', vendorConnectionGeneration: 1 };
      tx.apply(budget.settle(tx, permit.consumptionId, {
        kind: 'driver.terminal', header, target, state: 'completed', sourceRef: 'end',
        reading: { consumptionId: permit.consumptionId, sourceId: 'use', model: 'base', tokens: { input: 6 },
          accountWindows: [{ accountRef: permit.binding.accountRef, windowId: 'w', usedBps: 14,
            basis: { kind: 'reported', sourceRef: 'provider-window', observedAtMs: 1 } }],
          basis: { kind: 'reported', sourceRef: 'meter', observedAtMs: 1 } },
      }));
      put(tx, { domain: 'devices.observation', id: peerId(execution) }, { peer, state: 'offline', observedAtMs: 3,
        connectionGeneration: 1, trustVersion: 1 });
      put(tx, { domain: 'privacy.injectionAudit', id: 'audit' }, { attemptId: round.attemptId, auditId: 'audit',
        result: 'notGranted', scope: { credentialRef: 'test-resource-reference', resourceKind: 'credential' }, authorizationVersion: 0,
        value: 'dummy-secret' });
    });
    const snapshot = activity(f.db, { roleId: editor.roleId });
    const dispatch = snapshot.events.find(event => event.kind === 'round.dispatch')!;
    expect(dispatch).toMatchObject({ data: { remoteExecution: {
      commandId: dispatch.commandId, lookup: { method: 'activity.query', params: { roleId: editor.roleId }, eventCommandId: dispatch.commandId },
      round, tree, world, execution, connection: { state: 'offline' },
      segmentRelease: 'unknown',
      archives: [{ stream: 'rawOutput', contiguousThrough: 0, gaps: [{ first: 1, last: 1 }] }],
      billing: { consumptionId: 'round/attempt', netMicros: 6 },
      deliveries: [{ assignmentId, originalRequestId: commandId, received: { commit, ref } }],
      audits: [{ auditId: 'audit', result: 'notGranted', credentialRef: 'test-resource-reference' }],
    } } });
    const view = dispatch.data.remoteExecution as { billing: { postings: { scope: { kind: string }; amount: number }[] } };
    expect(view.billing.postings.filter(post => post.amount === 6).map(post => post.scope.kind).sort())
      .toEqual(['node', 'world']);
    expect(view.billing.postings).toContainEqual(expect.objectContaining({ scope: expect.objectContaining({ kind: 'accountWindow', windowId: 'w' }) }));
    const roleEvidence = activity(f.db, { roleId: editor.roleId }, ordinary).events.find(event => event.kind === 'round.dispatch')?.data.remoteExecution;
    expect(roleEvidence).toMatchObject({ audits: [{ result: 'notGranted' }] });
    expect(JSON.stringify(roleEvidence)).not.toContain('test-resource-reference');
    expect(JSON.stringify(snapshot)).not.toMatch(/internal\/archive\/path|dummy-secret/);
    expect(archive(1)).toMatchObject({ contiguousThrough: 2, gaps: [] });
    expect(postMessage).toHaveBeenCalledTimes(2);
    const updated = activity(f.db, { roleId: editor.roleId }, owner, true, snapshot.position.watermark);
    expect(updated.events.find(event => event.kind === 'activity.roleSnapshot')?.data.remoteExecution)
      .toMatchObject({ archives: [{ contiguousThrough: 2, executorMayReclaimThrough: 2, gaps: [] }], segmentRelease: 'unknown' });
  } finally { f.db.close(); }
});

it('keeps a cursor on its original commit and reapplies blind-reply visibility on subsequent pages and updates', () => {
  const f = fixture();
  try {
    const { launch } = opened(f);
    const cause = f.db.prepare("SELECT value_json->>'$.causeId' AS id FROM current_rows WHERE domain='execution.mailIntent' AND id=?")
      .get(launch.permit.binding.round.attemptId)?.id;
    expect(typeof cause).toBe('string');
    f.write(tx => tx.apply({ events: Array.from({ length: 104 }, (_, index) => ({
      eventId: 'filler-' + index.toString().padStart(3, '0'), kind: 'fixture.progress', target: editor, commandId: 'filler', data: {},
    })) }));
    const page = activity(f.db, { roleId: editor.roleId }, ordinary);
    expect(page.position.nextCursor).toBeTruthy();
    const author = { ...world, kind: 'role' as const, subjectId: 'reviewer' };
    f.write(tx => {
      put(tx, { domain: 'conversations.membership', id: 'blind' },
        { kind: 'blind', collector: { ...author, subjectId: 'collector' }, members: [author, { ...author, subjectId: 'collector' }] });
      const result = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'blind', replyId: 'test-hidden',
        body: 'blind-answer-marker', sourceRefs: [{ holder: host, sourceId: String(cause) }] }, author, 'blind-submit');
      if ('error' in result) throw result.error;
      tx.apply(result.changes);
    });
    const delta = activity(f.db, { roleId: editor.roleId }, ordinary, false, page.position.watermark);
    expect(delta.through.commitSequence).toBeGreaterThan(page.position.watermark);
    expect(JSON.stringify(delta)).not.toMatch(/remoteExecution|blind-answer-marker/);
    const rest = activity(f.db, { roleId: editor.roleId, cursor: page.position.nextCursor }, ordinary);
    expect(rest.position).toMatchObject({ snapshotId: page.position.snapshotId, watermark: page.position.watermark });
    expect(rest.events.some(event => event.kind === 'round.dispatch')).toBe(false);
  } finally { f.db.close(); }
});

it('links a positioned peer-mail receipt and pending attachment to its original command', () => {
  const f = fixture();
  try {
    const other = { deviceId: 'other-device', instanceId: 'other-instance', worldId: 'other-world' };
    const mail = { source: other, target: world, sourceGeneration: 1, sourceSequence: 2, sourceCommitSequence: 8,
      commandId: 'original-send', paramsDigest: 'a'.repeat(64) };
    const asset = { version: { holder: { deviceId: other.deviceId, instanceId: other.instanceId }, artifactId: 'brief', version: 1, digest: 'b'.repeat(64) },
      scope: { worldId: other.worldId, scope: 'world' } };
    // The receipt marker is for a real locally filed message.
    expect(f.post(undefined, 'local-copy', { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' }, editor))
      .toMatchObject({ status: 'received' });
    f.write(tx => {
      const id = peerCommandKey(mail);
      const confirmed = { ...mail, targetCommitSequence: tx.commitSequence };
      put(tx, { domain: 'devices.peerInbox', id }, confirmed);
      put(tx, { domain: 'devices.peerLetter', id },
        { messageId: 'local-copy', sourceMessageId: 'remote-original', attachments: [{ asset, state: 'pending' }] });
      tx.apply({ events: [{ eventId: 'peer-mail-marker', kind: 'devices.deliveryChanged', target: world,
        commandId: mail.commandId, data: { mail: confirmed } }] });
    });
    const snapshot = activity(f.db, { roleId: editor.roleId }, ordinary);
    const receipt = snapshot.events.find(event => event.eventId === 'peer-mail-marker');
    const lookup = readWorldView(f.db, { world, readRow: () => undefined }, { caller: ordinary, trustedOwner: false,
      request: { method: 'conversation.deliveryStatus', commandId: 'lookup', protocolMajor: 1, target: editor,
        params: { commandId: mail.commandId, source: mail.source, sourceGeneration: 1 } } });
    const evidence = { mail: { ...mail, targetCommitSequence: expect.any(Number) }, confirmedThrough: 0,
      gaps: [{ first: 1, last: 1 }], attachments: [{ asset, state: 'pending' }],
      roles: [{ messageId: 'remote-original', recipient: editor, status: 'pending' }] };
    expect(receipt).toMatchObject({ commandId: mail.commandId, data: evidence });
    const validate = getValidator('#/definitions/DeliveryChanged');
    expect(validate(receipt), JSON.stringify(validate.errors)).toBe(true);
    expect(lookup).toMatchObject({ peerDeliveries: [evidence] });
  } finally { f.db.close(); }
});

it('writes only diagnostic identifiers and each host’s own elapsed time', () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-s3-22-log-'));
  try {
    const log = localLog(root, 'fixture', 'engine', 'local-launch');
    const marker = randomUUID();
    const sample = { commandId: 'original-send', result: 'received' as const, durationMs: 7,
      arguments: { secret: marker, body: 'blind-answer-marker' } };
    log(sample);
    const line = readFileSync(join(root, 'logs', 'engine.jsonl'), 'utf8');
    expect(JSON.parse(line)).toMatchObject({ commandId: 'original-send', result: 'received', durationMs: 7 });
    expect(line).not.toContain(marker);
    expect(line).not.toContain('blind-answer-marker');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

type Fixture = ReturnType<typeof fixture>;
const dispatchEvidence = (f: Fixture, caller = owner as typeof owner | typeof ordinary) =>
  activity(f.db, { roleId: editor.roleId }, caller).events.find(event => event.kind === 'round.dispatch')?.data.remoteExecution;
const other = { deviceId: 'peer-device', instanceId: 'peer-instance', worldId: 'peer-world' };

function hideSources(f: Fixture, sourceRefs: { holder: { deviceId: string; instanceId: string }; sourceId: string }[]) {
  const author = { ...world, kind: 'role' as const, subjectId: 'reviewer' };
  const collector = { ...author, subjectId: 'collector' };
  const conversationId = randomUUID();
  f.write(tx => {
    put(tx, { domain: 'conversations.membership', id: conversationId }, { kind: 'blind', collector, members: [author, collector] });
    const result = fileBlindReply(tx, { kind: 'blindReply', conversationId, replyId: 'blind', body: 'hidden', sourceRefs },
      author, conversationId);
    if ('error' in result) throw result.error;
    tx.apply(result.changes);
  });
}

function receive(f: Fixture, id: string, recipients: PeerMailContent['message']['recipients']) {
  const content: PeerMailContent = { kind: 'message', attachments: [], message: { scope: 'world',
    worldId: other.worldId, conversationId: 'inbox', messageId: id, commandId: id, commitSequence: 3,
    memberVersion: 1, recipients, body: 'peer message', sender: { ...other, kind: 'owner', subjectId: 'owner' } } };
  const link = { source: other, target: world, sourceGeneration: id === 'boss-only' ? 2 : 1, connectionGeneration: 1 };
  const mail = { source: other, target: world, sourceGeneration: link.sourceGeneration, sourceSequence: 1, sourceCommitSequence: 3,
    commandId: id, paramsDigest: peerParamsDigest(content) };
  return worldPeerMail(f.db, world, f.writer, worldCommit(f.writer, world, owner)).receive(link, {
    protocolMajor: 1, connectionGeneration: 1, mail, content,
  }).then(receipt => {
    const row = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='devices.peerLetter' AND id=?").get(peerCommandKey(mail))!;
    return { receipt, messageId: JSON.parse(String(row.value_json)).messageId as string };
  });
}

it('includes owner-to-owner and owner-to-role events and rechecks incoming mail on an older page', async () => {
  const f = fixture();
  try {
    const boss = await receive(f, 'boss-only', []);
    const scoped = await receive(f, 'scoped', [editor]);
    const { index } = worldPeerMail(f.db, world, f.writer, worldCommit(f.writer, world, owner));
    const send = peerSendHandler({ index, route: () => ({ source: world, target: other, sourceGeneration: 1 }) });
    for (const [commandId, caller] of [['owner-to-peer-role', owner], ['role-to-peer-role', ordinary]] as const) {
      expect(execute(f.writer, { protocolMajor: 1, method: 'conversation.send', commandId, target: world,
        params: { destination: other, message: { scope: 'world', worldId: world.worldId,
          conversationId: 'peer-desk', messageId: commandId, body: 'peer message', recipients: [{ ...other, roleId: 'peer-role' }] } } },
      caller, send)).toMatchObject({ status: 'received' });
    }
    const events = (snapshot: ActivitySnapshot) => snapshot.events.filter(event => event.kind === 'devices.deliveryChanged');
    const validate = getValidator('#/definitions/DeliveryChanged');
    expect(events(activity(f.db)).find(event => event.commandId === 'boss-only')?.data.mail).toEqual(boss.receipt.mail);
    const worldEvents = events(activity(f.db, {}, ordinary));
    expect(worldEvents.map(event => event.commandId)).toContain('owner-to-peer-role');
    expect(worldEvents.every(event => validate(event))).toBe(true);
    const editorCommands = events(activity(f.db, { roleId: editor.roleId }, ordinary)).map(event => event.commandId);
    expect(editorCommands).toEqual(['scoped']);
    expect(events(activity(f.db, { roleId: ordinary.subjectId }, ordinary)).map(event => event.commandId)).toEqual(['role-to-peer-role']);

    f.write(tx => tx.apply({ events: Array.from({ length: 104 }, (_, i) => ({
      kind: 'fixture.progress', eventId: 'peer-fill-' + i, target: editor, commandId: 'filler', data: {},
    })) }));
    const first = activity(f.db, { roleId: editor.roleId }, ordinary);
    const cursor = first.position.nextCursor!;
    expect(cursor).toBeTruthy();
    const older = () => activity(f.db, { roleId: editor.roleId, cursor }, ordinary);
    const previous = events(older()).find(event => event.commandId === 'scoped');
    expect(validate(previous)).toBe(true);
    expect(previous?.data.mail).toEqual(scoped.receipt.mail);
    expect(previous?.data).not.toHaveProperty('confirmedThrough');
    hideSources(f, [{ holder: other, sourceId: scoped.messageId }]);
    expect(events(older()).map(event => event.commandId)).not.toContain('scoped');
    expect(events(activity(f.db, {}, ordinary)).map(event => event.commandId)).not.toContain('scoped');
  } finally { f.db.close(); }
});

it('uses the original cause and hides linked approvals and file proofs at their blind sources', async () => {
  const f = fixture();
  const root = mkdtempSync(join(tmpdir(), 'rd-s3-22-file-'));
  try {
    const { round, caller, assignmentId } = opened(f);
    const bytes = Buffer.from('file');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const executionFile = { location: { holder: execution, rootId: 'repo', relativePath: 'result.bin' }, digest };
    const scope = { worldId: world.worldId, scope: 'node' as const, scopeId: 'a' };
    const artifactId = createHash('sha256').update(canonicalJson([scope, assignmentId, execution, executionFile])).digest('hex');
    const asset = { scope, version: { holder: host, artifactId, version: 1, digest } };
    const contentRef = 'chunks/upload-' + 'f'.repeat(64) + '/' + digest;
    const path = join(root, 'worlds', 'world-' + encodeURIComponent(world.worldId), 'artifacts', contentRef);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    const proof = { asset, byteLength: bytes.length, contentRef };
    const { run } = deliveryCommands(f, root, async () => proof);
    expect(await run({ protocolMajor: 1, method: 'artifacts.register', commandId: 'file', target: editor,
      params: { assignmentId, executionFile } }, caller)).toMatchObject({ status: 'applied', result: asset });
    expect(await run({ protocolMajor: 1, target: editor, commandId: 'file-delivery', method: 'assignments.deliver',
      params: { assignmentId, messageId: 'delivery', body: 'file', artifacts: [], attachments: [asset] } }, caller))
      .toMatchObject({ status: 'applied' });
    const actionId = 'approval-action', actionSource = 'approval-source';
    const approvalId = approvalIdFor(actionId), itemId = 'approval-item', decisionId = 'decision';
    const deliveryId = String(f.db.prepare("SELECT id FROM current_rows WHERE domain='assignments.remoteDelivery'").get()?.id);
    f.write(tx => {
      const receipt = { domain: 'artifacts.deliveryReceipt', id: deliveryId };
      put(tx, receipt, { ...tx.readRow(receipt)!.value, received: proof });
      const mailbox = { role: editor, conversationId: 'work', messageId: 'delivery' };
      for (const [id, originalRound, vendorRequestId] of [
        [actionId, round, 'approval-request'], ['different-round', { ...round, roundId: 'other' }, 'different'],
      ] as const) {
        put(tx, { domain: 'approvals.action', id }, { binding: { actionId: id, scope: 'node', worldId: world.worldId, scopeId: 'a', execution, mailbox,
          originalAction: { round: originalRound, holder: host, sourceId: actionSource }, ruleVersion: 3, expiresAtMs: 100,
          request: { kind: 'vendor', vendorRequestId,
            target: { round: originalRound, vendorSessionId: 'vendor', vendorConnectionGeneration: 1 } } } });
      }
      put(tx, { domain: 'owner-inbox.item', id: itemId }, { itemId, kind: 'approval', sourceId: actionId,
        scope: 'node', worldId: world.worldId, scopeId: 'a', sourceRole: editor, conversationId: mailbox.conversationId });
      const approval = { approvalId, actionId, itemId };
      put(tx, { domain: 'approvals.approval', id: approvalId }, { ...approval, state: 'pending' });
      const request = { operation: 'approvals.approve', targetId: approvalId, targetVersion: 1, operationDigest: digest };
      const challengeId = 'challenge', controlId = 'control';
      put(tx, { domain: 'owner.challenge', id: challengeId }, { challengeId, controlId, request, expiresAtMs: 100 });
      put(tx, { domain: 'owner.decision', id: decisionId }, { decisionId, challengeId, controlId, ...request, decidedAtMs: 1 });
      put(tx, { domain: 'approvals.decision', id: decisionId }, { decisionId, approvalId, actionId, outcome: 'approved' });
      put(tx, { domain: 'approvals.approval', id: approvalId }, { ...approval, state: 'approved', decisionId, consumptionId: 'one' });
      put(tx, { domain: 'approvals.consumption', id: 'one' }, { consumptionId: 'one', approvalId, decisionId, actionId,
        commandId: 'use', consumedAtMs: 2, dispatchState: 'possiblySent' });
      put(tx, { domain: 'approvals.result', id: actionId }, { actionId, consumptionId: 'one', state: 'unknown' });
    });
    const visible = dispatchEvidence(f);
    expect(visible).toMatchObject({ approvals: [{ actionId, originalRequestId: 'approval-request', approvalState: 'approved',
      effect: 'unknown', decisionId: 'decision', consumptionId: 'one', ruleVersion: 3 }],
      deliveries: [{ deliveryId, attachments: [asset], received: { asset, byteLength: 4 } }] });
    expect(JSON.stringify(visible)).not.toContain(contentRef);
    expect(dispatchEvidence(f, ordinary)).toMatchObject({ approvals: [{ actionId, effect: 'unknown' }] });
    hideSources(f, [{ holder: host, sourceId: actionSource }, { holder: host, sourceId: asset.version.artifactId }]);
    const concealed = dispatchEvidence(f, ordinary);
    expect(concealed).toMatchObject({ approvals: [], deliveries: [{ deliveryId }] });
    expect(JSON.stringify(concealed)).not.toContain(artifactId);
    expect(JSON.stringify(concealed)).not.toMatch(/received|attachments|approval-source/);

    const inbound = await receive(f, 'opening-cause', [editor]);
    function useCause(causeId: string) {
      f.write(tx => {
        const ref = { domain: 'execution.mailIntent', id: round.attemptId };
        put(tx, ref, { ...tx.readRow(ref)!.value, causeId, messageIds: [] });
      });
    }
    useCause(inbound.messageId);
    const roleSnapshot = () => activity(f.db, { roleId: editor.roleId }, ordinary).events.find(event => event.kind === 'activity.roleSnapshot');
    expect(roleSnapshot()?.data.remoteExecution).toMatchObject({ deliveries: [{ deliveryId }] });
    const assignment = f.db.prepare("SELECT value_json FROM current_rows WHERE domain='assignments.assignment' AND id=?").get(assignmentId);
    hideSources(f, [{ holder: host, sourceId: JSON.parse(String(assignment?.value_json)).origin.messageId }]);
    expect(roleSnapshot()?.data.remoteExecution).toMatchObject({ deliveries: [] });

    hideSources(f, [{ holder: other, sourceId: inbound.messageId }]);
    for (const causeId of [inbound.messageId, actionId]) {
      useCause(causeId);
      const role = roleSnapshot();
      expect(role).toBeDefined();
      expect(role?.data).not.toHaveProperty('remoteExecution');
    }
  } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
});

it('distinguishes current capacity, missing or changed browser grants and an abandoned round', () => {
  const f = fixture();
  try {
    const { round, permit } = opened(f);
    const id = round.attemptId;
    const resourceKind = 'browserIdentity';
    const observe = { domain: 'devices.observation', id: peerId(execution) };
    const trust = trustRef(execution);
    const browser = grantRef({ resourceKind, credentialRef: 'browser-ref', execution, scope: 'node', worldId: world.worldId, scopeId: 'a' });
    expect(dispatchEvidence(f)).toMatchObject({ connection: { state: 'unknown', reason: 'connectionNotObserved' },
      billing: { state: 'reserved', reservedMicros: 20 } });
    f.write(tx => {
      put(tx, observe, { peer, trustVersion: tx.readRow(trust)!.version, connectionGeneration: 1, state: 'online',
        observedAtMs: 10, activeSessions: 2, queuedLaunchIds: ['queued'], availableMemoryBytes: 31, reservedBytes: 18 });
      put(tx, { domain: 'execution.peerGrantSelection', id }, { world, execution, round, scope: 'node', worldId: world.worldId, scopeId: 'a', resources: [
        { resourceKind, credentialRef: 'missing', version: 0 }, { resourceKind, credentialRef: 'browser-ref', version: 1 },
        { resourceKind, credentialRef: 'changed', version: 1 },
      ] });
      put(tx, browser, { granted: true });
    });
    expect(dispatchEvidence(f)).toMatchObject({ connection: { state: 'online', activeSessions: 2, queuedLaunchIds: ['queued'],
      availableMemoryBytes: 31, reservedBytes: 18 }, audits: [
      { credentialRef: 'missing', result: 'notGranted' }, { credentialRef: 'browser-ref', result: browserRuntimeReason },
      { credentialRef: 'changed', result: 'grantChanged' },
    ] });
    const agent = dispatchEvidence(f, ordinary);
    expect(agent).toMatchObject({ connection: { state: 'online' }, audits: [
      { resourceKind, result: 'notGranted' }, { resourceKind, result: browserRuntimeReason }, { resourceKind, result: 'grantChanged' },
    ] });
    expect(JSON.stringify(agent)).not.toMatch(/browser-ref|queuedLaunchIds/);

    f.write(tx => {
      const wrongPeer = { address: execution, mode: 'world', fingerprint: peer.fingerprint, worldId: world.worldId };
      put(tx, trust, { ...tx.readRow(trust)!.value, peer: wrongPeer });
      put(tx, observe, { ...tx.readRow(observe)!.value, peer: wrongPeer, trustVersion: tx.readRow(trust)!.version });
    });
    expect(dispatchEvidence(f)).toMatchObject({ connection: { state: 'unknown', reason: 'connectionNotObserved' } });
    f.write(tx => put(tx, trust, { ...tx.readRow(trust)!.value, peer, paired: false }));
    const command = { protocolMajor: 1, commandId: 'abandon', method: 'actions.reconcile', target: editor,
      params: { originalRequestId: permit.intentId, round, disposition: 'abandon' } };
    expect(execute(f.writer, command, owner, reconcileAction(f.db))).toMatchObject({ status: 'applied', result: { state: 'abandoned' } });
    expect(dispatchEvidence(f)).toMatchObject({ connection: { state: 'unknown', reason: 'trustRevoked' },
      reconciliation: { state: 'abandoned', effect: 'unknown' } });
    f.write(tx => {
      const ref = { domain: 'execution.reconciliation', id: JSON.stringify([id, permit.intentId, null]) };
      const saved = tx.readRow(ref)!.value;
      put(tx, ref, { ...saved, decision: { ...saved.decision as object, round: { ...round, roundId: 'other' } } });
    });
    expect(dispatchEvidence(f)).not.toHaveProperty('reconciliation');
  } finally { f.db.close(); }
});
