import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { archiveBinding } from '@rawdesk/artifact-store/raw-segments';
import { fileBlindReply } from '@rawdesk/command-runtime/collaboration-ports';
import { canonicalJson, type ActivitySnapshot } from '@rawdesk/contracts/base';
import type { RemoteStreamSegment } from '@rawdesk/contracts/tree';
import { peerId } from '@rawdesk/devices/routes';
import { localLog } from '@rawdesk/diagnostics/local-log';
import { archiveRemote } from '../../../src/execution/peer-archive.js';
import { put } from '../../../src/execution/wake.js';
import { readCompanyActivity, readCompanyView } from '../../../src/runtime/company-views.js';
import { company, editor, execution, host, fixture, owner, opened, route, peer, deliveryCommands } from '../task-21/fixture.js';

const ordinary = { ...owner, principal: 'role' as const, subjectId: 'ceo' };
function activity(db: ReturnType<typeof fixture>['db'], params: Record<string, unknown> = {}, caller = owner as typeof owner | typeof ordinary,
  trustedOwner = caller.principal === 'owner', after?: number) {
  return readCompanyActivity(db, company, { request: { protocolMajor: 1, commandId: params.cursor ? 'next' : 'view', target: company,
    method: after === undefined ? 'activity.query' : 'activity.subscribe', params }, caller, trustedOwner, ...(after !== undefined && { after }) },
  { connectionGeneration: 1 }) as ActivitySnapshot;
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
      createHash('sha256').update(canonicalJson([company, assignmentId, round.attemptId, commandId])).digest('hex');
    const { run } = deliveryCommands(f, '', async () => ({ commit, ref }));
    expect(await run({ protocolMajor: 1, method: 'assignments.deliver', commandId, target: editor,
      params: { assignmentId, messageId: 'host-copy', body: '已交货', reported: { commit }, artifacts: [] } }, caller))
      .toMatchObject({ status: 'applied' });
    const header = { ...launch.header, sender: execution, receiver: host };
    const segment: RemoteStreamSegment = { kind: 'execution.segment', header, origin: original, stream: 'rawOutput',
      first: 2, last: 2, byteLength: 18, digest: 'b'.repeat(64) };
    f.write(tx => {
      expect(archiveRemote(tx, route(1, 'writer', permit.binding.accountRef), segment, {
        ...archiveBinding(permit.binding, tree), stream: 'rawOutput', first: 2, last: 2, bytes: 18,
        sha256: segment.digest, file: 'internal/archive/path',
      })).toMatchObject({ contiguousThrough: 0, gaps: [{ first: 1, last: 1 }] });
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
      commandId: dispatch.commandId, round, tree, company, execution, connection: { state: 'offline' },
      segmentRelease: 'unknown',
      archives: [{ stream: 'rawOutput', contiguousThrough: 0, gaps: [{ first: 1, last: 1 }] }],
      billing: { consumptionId: 'round/attempt', netMicros: 6 },
      deliveries: [{ assignmentId, originalRequestId: commandId, received: { commit, ref } }],
      audits: [{ auditId: 'audit', result: 'notGranted', credentialRef: 'test-resource-reference' }],
    } } });
    const view = dispatch.data.remoteExecution as { billing: { postings: { scope: { kind: string }; amount: number }[] } };
    expect(view.billing.postings.filter(post => post.amount === 6).map(post => post.scope.kind).sort())
      .toEqual(['business', 'company']);
    expect(view.billing.postings).toContainEqual(expect.objectContaining({ scope: expect.objectContaining({ kind: 'accountWindow', windowId: 'w' }) }));
    const roleEvidence = activity(f.db, { roleId: editor.roleId }, ordinary).events.find(event => event.kind === 'round.dispatch')?.data.remoteExecution;
    expect(roleEvidence).toMatchObject({ audits: [{ result: 'notGranted' }] });
    expect(JSON.stringify(roleEvidence)).not.toContain('test-resource-reference');
    expect(JSON.stringify(snapshot)).not.toMatch(/internal\/archive\/path|dummy-secret/);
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
    const author = { ...company, kind: 'role' as const, subjectId: 'reviewer' };
    f.write(tx => {
      put(tx, { domain: 'conversations.membership', id: 'blind' },
        { kind: 'blind', collector: { ...author, subjectId: 'collector' }, members: [author, { ...author, subjectId: 'collector' }] });
      const result = fileBlindReply(tx, { kind: 'blindReply', conversationId: 'blind', replyId: 'test-hidden',
        body: 'blind-answer-marker', sourceRefs: [{ holder: host, sourceId: String(cause) }] }, author, 'blind-submit');
      if ('error' in result) throw result.error;
      tx.apply(result.changes);
    });
    const delta = activity(f.db, { roleId: editor.roleId }, ordinary, false, page.position.watermark);
    expect(delta.position.watermark).toBeGreaterThan(page.position.watermark);
    expect(JSON.stringify(delta)).not.toMatch(/remoteExecution|blind-answer-marker/);
    const rest = activity(f.db, { roleId: editor.roleId, cursor: page.position.nextCursor }, ordinary);
    expect(rest.position).toMatchObject({ snapshotId: page.position.snapshotId, watermark: page.position.watermark });
    expect(rest.events.some(event => event.kind === 'round.dispatch')).toBe(false);
  } finally { f.db.close(); }
});

it('links a positioned peer-mail receipt and pending attachment to its original command', () => {
  const f = fixture();
  try {
    const other = { deviceId: 'other-device', instanceId: 'other-instance', companyId: 'other-company' };
    const mail = { source: other, target: company, sourceGeneration: 1, sourceSequence: 2, sourceCommitSequence: 8,
      commandId: 'original-send', paramsDigest: 'a'.repeat(64) };
    const asset = { version: { holder: other, artifactId: 'brief', version: 1, digest: 'b'.repeat(64) },
      scope: { companyId: other.companyId, scope: 'company' } };
    // The receipt marker is for a real locally filed message.
    expect(f.post(undefined, 'local-copy', { ownerDeviceId: host.deviceId, rootId: 'office', relativePath: '.' }, editor))
      .toMatchObject({ status: 'received' });
    f.write(tx => {
      const confirmed = { ...mail, targetCommitSequence: tx.commitSequence };
      put(tx, { domain: 'devices.peerInbox', id: 'peer-mail-marker' }, confirmed);
      put(tx, { domain: 'devices.peerLetter', id: 'peer-mail-marker' },
        { messageId: 'local-copy', sourceMessageId: 'remote-original', attachments: [{ asset, state: 'pending' }] });
      tx.apply({ events: [{ eventId: 'peer-mail-marker', kind: 'devices.deliveryChanged', target: company,
        commandId: mail.commandId, data: { mail: confirmed } }] });
    });
    const snapshot = activity(f.db);
    const receipt = snapshot.events.find(event => event.eventId === 'peer-mail-marker');
    const lookup = readCompanyView(f.db, { company, readRow: () => undefined }, { caller: ordinary, trustedOwner: false,
      request: { method: 'conversation.deliveryStatus', commandId: 'lookup', protocolMajor: 1, target: editor,
        params: { commandId: mail.commandId, source: mail.source, sourceGeneration: 1 } } });
    const evidence = { mail: { ...mail, targetCommitSequence: expect.any(Number) }, confirmedThrough: 0,
      gaps: [{ first: 1, last: 1 }], attachments: [{ asset, state: 'pending' }],
      roles: [{ messageId: 'remote-original', recipient: editor, status: 'pending' }] };
    expect(receipt).toMatchObject({ commandId: mail.commandId, data: { peerDeliveries: [evidence] } });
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
