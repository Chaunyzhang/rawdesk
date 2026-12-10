import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { expect, it } from 'vitest';
import { approvalIdFor } from '@rawdesk/approvals/decision';
import { createChunkReceiver } from '@rawdesk/artifact-store/chunks';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import { requestApprovalHandler, type LiveManagedAction } from '@rawdesk/command-runtime/managed-action';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import type { ApprovalCard } from '@rawdesk/contracts/approval';
import { platformLayout, type Message, type MessageAuthor, type RoleAddress } from '@rawdesk/contracts/base';
import { sameWorld, type ChunkManifest, type ChunkProgress, type ChunkTransferRef, type ChunkWriteHeader, type PeerHello, type PeerMailAcknowledgement } from '@rawdesk/contracts/devices';
import type { GraphResult } from '@rawdesk/contracts/original';
import { getValidator as getOriginalValidator } from '@rawdesk/contracts/original/validate';
import type { AssignmentView } from '@rawdesk/contracts/work';
import { asMember } from '@rawdesk/conversations/members';
import { localFailure } from '@rawdesk/device-transport/local';
import { originalId } from '@rawdesk/memory/originals';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { applyPendingMemoryReconciliation, worldTransactions, type ReconcileMemoryEntry } from '@rawdesk/sqlite-store/writer';
import type { PendingSourceRow } from '../../src/memory/consume-final.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { ceo, editor, fixture, host, owner, studio, world } from '../stage-2/task-4/fixture.js';
import { office as peerOffice, peer, wire as peerWire } from '../stage-3/task-11/office.js';
import { A, B } from '../stage-3/task-9/fixture.js';

const entry = new URL('../../target/src/main.js', import.meta.url);
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const outsider: RoleAddress = { ...world, roleId: 'outsider' };
const roleCaller = (role: RoleAddress): AuthenticatedCaller => ({ ...owner, principal: 'role', subjectId: role.roleId });

function clearMailRows(db: ReturnType<typeof openWorldDatabase>) {
  db.prepare("DELETE FROM current_rows WHERE domain IN ('conversations.message', 'conversations.delivery')").run();
}

function createOriginalHarness(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const path = platformLayout().worldDatabase(dir, world.worldId);
  const options: Start = {
    instance: host,
    endpoint: { instanceRoot: dir, instanceId: host.instanceId },
    buildId: 'b',
    launch: 'engine',
    previous: [],
    build: { buildId: 'b', artifactDigest: '1'.repeat(64) },
  };
  mkdirSync(dirname(path), { recursive: true });
  const db = openWorldDatabase({ path, world, testSkipFullfsync: true });
  let failStage = false;
  const f = fixture(db);
  const writer = worldTransactions(db, world, undefined, {
    onMemoryStage(ev) {
      if (failStage && ev.stage === 'original') throw new Error('disk full');
    },
  });
  f.write(tx => {
    f.configure(tx, outsider, { scope: 'world', worldId: world.worldId }, 'Outsider', 1);
    tx.apply({
      rows: [
        {
          ref: { domain: 'conversations.membership', id: 'room' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, asMember(editor), asMember(outsider)] } },
        },
        {
          ref: { domain: 'approvals.rules', id: 'world' }, expectedVersion: 0,
          next: { version: 1, value: { version: 1, rules: [{ ruleId: 'r1', operation: 'git.merge', repository: 'repo', targetBranch: 'main' }] } },
        },
      ],
    });
  });

  let readers: ReturnType<typeof createFinalReaders> | undefined;
  return {
    db,
    f,
    writer,
    setFailStage(next: boolean) { failStage = next; },
    finalReader() {
      readers = createFinalReaders(entry);
      return readers.finalReader(options, world.worldId);
    },
    async cleanup() {
      if (readers) await readers.closeFinalReaders();
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function buildAction(
  actionId: string,
  sourceId: string,
  commandId: string,
  causeId: string,
  round: ReturnType<ReturnType<typeof fixture>['open']>['round'],
  settingsVersion: string,
  messageId: string,
  requestId: string,
): LiveManagedAction {
  return {
    binding: {
      actionId,
      scope: 'node',
      worldId: world.worldId,
      scopeId: 'a',
      operation: 'git.merge',
      target: {
        kind: 'pullRequestMerge',
        pullRequest: { repository: 'repo', number: 88 },
        targetBranch: 'main',
        headSha: 'a'.repeat(40),
        strategy: 'squash',
      },
      execution: host,
      originalAction: {
        sourceId,
        commandId,
        causeId,
        originalRef: 'ref/' + sourceId,
        scope: 'node',
        worldId: world.worldId,
        scopeId: 'a',
        round,
        holder: host,
        settingsVersion,
      },
      mailbox: { role: editor, conversationId: 'owner/editor', messageId },
      parameterDigest: 'e'.repeat(64),
      request: { kind: 'session', requestId, connectionId: 'c1' },
      expiresAtMs: Date.now() + 60_000,
    },
    parameters: {},
    coverage: [],
  };
}

it('surfaces cleared-mail latestSpeech and enforces blind provenance on approvals.read through FinalReader workers', async () => {
  const h = createOriginalHarness('rd-g08-slice-app-');
  try {
    expect(h.f.post({ scope: 'node', worldId: world.worldId, scopeId: 'a' }, 'wake-act-g08', studio, editor).status).toBe('received');
    const { round, frame } = h.f.open(editor, { scope: 'node', worldId: world.worldId, scopeId: 'a' }, studio);
    h.f.accept(frame);
    const settingsVersion = frame.permit.binding.settingsVersion;

    const action = buildAction('act-g08', 'tool-g08', 'tool-cmd-g08', 'job-g08', round, settingsVersion, 'act-msg-g08', 'req-g08');
    expect(execute(h.writer, {
      protocolMajor: 1, method: 'approvals.request', target: world, commandId: 'cmd-open-g08',
      params: { actionId: 'act-g08', operation: 'git.merge', parameters: {}, target: action.binding.target },
    }, owner, requestApprovalHandler((_tx, id) => id === 'act-g08' ? action : undefined, () => 9001)).status).toBe('applied');

    h.f.write(tx => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'execution.finalEvidence', id: 'speech-live' }, expectedVersion: 0,
            next: {
              version: 1, value: {
                holder: host, sourceId: 'speech-live', kind: 'reply', scope: 'node', worldId: world.worldId, scopeId: 'a',
                round, commandId: 'c-sp', occurredAtMs: 9002, body: 'live role speech', activity: { kind: 'speech' },
              },
            },
          },
          {
            ref: { domain: 'execution.finalEvidence', id: 'tool-g08' }, expectedVersion: 0,
            next: {
              version: 1, value: {
                holder: host, sourceId: 'tool-g08', kind: 'action', scope: 'node', worldId: world.worldId, scopeId: 'a',
                round, commandId: 'tool-cmd-g08', occurredAtMs: 9000, body: 'tool input',
              },
            },
          },
        ],
      });
    });

    const groups = groupHandlers({ readBlindReply: () => undefined, trustedOwner: c => c === owner });
    expect(execute(h.writer, {
      protocolMajor: 1, method: 'conversation.open', target: world, commandId: 'open-blind-fr',
      params: { conversationId: 'blind-fr', members: [asMember(editor), ownerAuthor, asMember(outsider)], collector: ownerAuthor },
    }, owner, groups['conversation.open']).status).toBe('applied');
    expect(execute(h.writer, {
      protocolMajor: 1, method: 'conversation.send', target: world, commandId: 'send-blind-fr',
      params: { kind: 'blindReply', conversationId: 'blind-fr', replyId: 'br-fr', body: 'hidden secret' },
    }, roleCaller(editor), groups['conversation.send']).status).toBe('received');

    const secretAction = buildAction('act-blind-g08', 'tool-blind-g08', 'tool-cmd-b', 'job-b', round, settingsVersion, 'act-blind-msg', 'req-blind-g08');
    h.f.write(tx => {
      tx.apply({
        rows: [{
          ref: { domain: 'execution.finalEvidence', id: 'tool-blind-g08' }, expectedVersion: 0,
          next: {
            version: 1, value: {
              holder: host, sourceId: 'tool-blind-g08', kind: 'action', scope: 'node', worldId: world.worldId, scopeId: 'a',
              round, commandId: 'tool-cmd-b', occurredAtMs: 9003, body: 'tool blind',
              replyTo: { holder: host, sourceId: JSON.stringify(['blind-fr', 'br-fr']) },
            },
          },
        }],
      });
    });
    expect(execute(h.writer, {
      protocolMajor: 1, method: 'approvals.request', target: world, commandId: 'cmd-open-blind',
      params: { actionId: 'act-blind-g08', operation: 'git.merge', parameters: {}, target: secretAction.binding.target },
    }, owner, requestApprovalHandler((_tx, id) => id === 'act-blind-g08' ? secretAction : undefined, () => 9004)).status).toBe('applied');

    clearMailRows(h.db);
    h.db.prepare("DELETE FROM current_rows WHERE domain='memory.original' AND id=?").run(originalId({ holder: host, sourceId: 'act-msg-g08' }));

    const fr = h.finalReader();
    const ownerRes = await fr.request({
      kind: 'approval',
      request: { protocolMajor: 1, commandId: 'read-auth', target: world, method: 'approvals.read', params: { actionId: 'act-g08' } },
      caller: owner,
      trustedOwner: true,
      stored: true,
    }) as { card: ApprovalCard };
    expect(ownerRes.card.approval.actionId).toBe('act-g08');
    expect(ownerRes.card.latestSpeech).toBe('live role speech');

    await expect(fr.request({
      kind: 'approval',
      request: { protocolMajor: 1, commandId: 'read-unauth-obs', target: world, method: 'approvals.read', params: { actionId: 'act-blind-g08' } },
      caller: roleCaller(outsider),
    })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    await expect(fr.request({
      kind: 'approval',
      request: { protocolMajor: 1, commandId: 'read-unauth-card', target: world, method: 'approvals.read', params: { actionId: 'act-blind-g08' } },
      caller: roleCaller(outsider),
      stored: true,
    })).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });

    const secretCard = await fr.request({
      kind: 'approval',
      request: { protocolMajor: 1, commandId: 'read-auth-secret', target: world, method: 'approvals.read', params: { actionId: 'act-blind-g08' } },
      caller: owner,
      trustedOwner: true,
      stored: true,
    }) as { card: ApprovalCard };
    expect(secretCard.card.approval.actionId).toBe('act-blind-g08');
  } finally {
    await h.cleanup();
  }
});

it('reads cleared assignment deliveries and remoteSource metadata through FinalReader workers', async () => {
  const h = createOriginalHarness('rd-g08-slice-assn-');
  try {
    expect(h.f.post({ scope: 'node', worldId: world.worldId, scopeId: 'a' }, 'wake-assn-g08', studio, editor).status).toBe('received');
    const { frame } = h.f.open(editor, { scope: 'node', worldId: world.worldId, scopeId: 'a' }, studio);
    h.f.accept(frame);

    const offer = h.f.offer({ scope: 'node', worldId: world.worldId, scopeId: 'a' }, 'offer-g08', studio, editor, ceo);
    const assignmentId = (offer as unknown as { result: { assignment: { assignmentId: string } } }).result.assignment.assignmentId;
    expect(execute(h.f.writer, {
      protocolMajor: 1, method: 'assignments.claim', target: editor, commandId: 'claim-cmd-g08', expectedVersion: 1,
      params: { assignmentId },
    }, roleCaller(editor), h.f.assignments['assignments.claim']).status).toBe('applied');
    const delRcpt = execute(h.f.writer, {
      protocolMajor: 1, method: 'assignments.deliver', target: editor, commandId: 'del-cmd-g08',
      params: { assignmentId, messageId: 'del-msg-g08', body: 'final delivered body', artifacts: [] },
    }, roleCaller(editor), h.f.assignments['assignments.deliver']);
    expect(delRcpt.status).toBe('applied');
    const deliveryId = (delRcpt as unknown as { result: { deliveryId: string } }).result.deliveryId;
    h.f.write(tx => {
      tx.apply({
        rows: [{
          ref: { domain: 'assignments.remoteDelivery', id: deliveryId }, expectedVersion: 0,
          next: { version: 1, value: { assignmentId, deliveryId, remoteSource: { role: ceo, conversationId: 'offers', messageId: 'rem-msg' } } },
        }],
      });
    });

    clearMailRows(h.db);

    const fr = h.finalReader();
    const assignView = await fr.request({
      kind: 'assignment',
      request: { protocolMajor: 1, commandId: 'read-assign', target: ceo, method: 'assignments.read', params: { assignmentId } },
      caller: owner,
      trustedOwner: true,
    }) as AssignmentView;
    expect(assignView.deliveries.map(d => ({
      messageId: d.message?.messageId,
      body: d.message?.body,
      workspace: d.message?.workspace,
      remoteSource: d.remoteSource,
    }))).toEqual([{
      messageId: 'del-msg-g08',
      body: 'final delivered body',
      workspace: studio,
      remoteSource: { role: ceo, conversationId: 'offers', messageId: 'rem-msg' },
    }]);
  } finally {
    await h.cleanup();
  }
});

it('reconciles SAVEPOINT-failed message and approval sources through FinalReader and exposes committed originals after mail clear', async () => {
  const h = createOriginalHarness('rd-g08-slice-pend-');
  try {
    expect(h.f.post({ scope: 'node', worldId: world.worldId, scopeId: 'a' }, 'wake-pend-g08', studio, editor).status).toBe('received');
    const { round, frame } = h.f.open(editor, { scope: 'node', worldId: world.worldId, scopeId: 'a' }, studio);
    h.f.accept(frame);

    h.setFailStage(true);
    h.writer.commit({ protocolMajor: 1, target: world, method: 'fixture.pend', commandId: 'pend-g08', params: {} }, owner, tx => {
      const pMail: Message = {
        scope: 'world', worldId: world.worldId, messageId: 'msg-pend-g08', conversationId: 'room', body: 'pending graph node',
        recipients: [editor], sender: ownerAuthor, memberVersion: 1, commandId: 'pend-g08', commitSequence: tx.commitSequence,
      };
      tx.apply({
        rows: [
          { ref: { domain: 'conversations.message', id: 'msg-pend-g08' }, expectedVersion: 0, next: { version: 1, value: pMail } },
          {
            ref: { domain: 'conversations.delivery', id: JSON.stringify(['msg-pend-g08', editor.roleId]) }, expectedVersion: 0,
            next: { version: 1, value: { messageId: 'msg-pend-g08', recipient: editor, memberVersion: 1, status: 'pending', commitSequence: tx.commitSequence } },
          },
        ],
      });
      return { commandId: 'pend-g08', status: 'applied', result: {}, commitSequence: tx.commitSequence };
    });
    h.setFailStage(false);

    h.f.write(tx => {
      tx.apply({
        rows: [
          {
            ref: { domain: 'execution.finalEvidence', id: 'tool2-g08' }, expectedVersion: 0,
            next: {
              version: 1, value: {
                holder: host, sourceId: 'tool2-g08', kind: 'action', scope: 'node', worldId: world.worldId, scopeId: 'a',
                round, commandId: 'tool-cmd2-g08', occurredAtMs: 9019, body: 'tool input 2',
              },
            },
          },
          {
            ref: { domain: 'memory.roundSource', id: 'tool2-g08' }, expectedVersion: 0,
            next: {
              version: 1, value: {
                sourceId: 'tool2-g08', commandId: 'tool-cmd2-g08', causeId: 'job2-g08', originalRef: 'ref/tool2-g08',
                scope: 'node', worldId: world.worldId, scopeId: 'a', round, holder: host, settingsVersion: frame.permit.binding.settingsVersion,
              },
            },
          },
        ],
      });
    });

    const pendApprovalAction = buildAction(
      'act-pend-rec-g08', 'tool2-g08', 'tool-cmd2-g08', 'job2-g08', round,
      frame.permit.binding.settingsVersion, 'act-pend-msg-g08', 'req-pend2-g08',
    );
    h.setFailStage(true);
    expect(execute(h.writer, {
      protocolMajor: 1, method: 'approvals.request', target: world, commandId: 'cmd-open-pend-g08',
      params: { actionId: 'act-pend-rec-g08', operation: 'git.merge', parameters: {}, target: pendApprovalAction.binding.target },
    }, owner, requestApprovalHandler((_tx, id) => id === 'act-pend-rec-g08' ? pendApprovalAction : undefined, () => 9020)).status).toBe('applied');
    h.setFailStage(false);

    const fr = h.finalReader();
    const pendingGraph = await fr.request({
      kind: 'graph',
      request: {
        protocolMajor: 1, commandId: 'graph-pend', target: world, method: 'memory.graph',
        params: { source: { holder: host, sourceId: 'msg-pend-g08' } },
      },
      caller: owner,
      trustedOwner: true,
    }) as GraphResult;
    expect(pendingGraph.status).toBe('empty');
    expect(pendingGraph.position.watermark).toBeLessThan(watermark(h.db));

    const pendBeforeClear = await fr.request({ kind: 'pendingChanges' }) as PendingSourceRow[];
    const msgPending = pendBeforeClear.find(p => p.source_id === 'msg-pend-g08');
    expect(msgPending?.source_id).toBe('msg-pend-g08');
    const resolvedMsg = await fr.request({ kind: 'resolvePending', change: msgPending! }) as ReconcileMemoryEntry;
    h.writer.commit({ protocolMajor: 1, target: world, method: 'memory.reconcile', commandId: 'rec-msg-g08', params: {} }, owner, tx => {
      const res = applyPendingMemoryReconciliation(h.db, world, tx, [resolvedMsg]);
      expect(res.failed).toEqual([]);
      return { commandId: 'rec-msg-g08', status: 'applied', result: {}, commitSequence: tx.commitSequence };
    });

    clearMailRows(h.db);

    const pendAfterClear = await fr.request({ kind: 'pendingChanges' }) as PendingSourceRow[];
    const approvalId2 = approvalIdFor('act-pend-rec-g08');
    const approvalPending = pendAfterClear.find(p => p.category === 'approval' && p.source_id === approvalId2);
    expect(approvalPending?.source_id).toBe(approvalId2);

    const resolvedApproval = await fr.request({ kind: 'resolvePending', change: approvalPending! }) as ReconcileMemoryEntry;
    const validateOriginal = getOriginalValidator('#/definitions/OriginalRecord');
    expect(validateOriginal(resolvedApproval.record)).toBe(true);
    expect(resolvedApproval.record).not.toHaveProperty('messageId');
    expect(resolvedApproval.record).toMatchObject({ kind: 'approval', commandId: 'cmd-open-pend-g08', occurredAtMs: 9020 });

    h.writer.commit({ protocolMajor: 1, target: world, method: 'memory.reconcile', commandId: 'rec-app-g08', params: {} }, owner, tx => {
      const res = applyPendingMemoryReconciliation(h.db, world, tx, [resolvedApproval]);
      expect(res.failed).toEqual([]);
      return { commandId: 'rec-app-g08', status: 'applied', result: {}, commitSequence: tx.commitSequence };
    });

    const reconciledMsgGraph = await fr.request({
      kind: 'graph',
      request: {
        protocolMajor: 1, commandId: 'graph-rec-msg', target: world, method: 'memory.graph',
        params: { source: { holder: host, sourceId: 'msg-pend-g08' } },
      },
      caller: owner,
      trustedOwner: true,
    }) as GraphResult;
    expect(reconciledMsgGraph.status).toBe('ok');
    expect(reconciledMsgGraph.items.map(o => ({ sourceId: o.sourceId, body: o.body }))).toEqual([
      { sourceId: 'msg-pend-g08', body: 'pending graph node' },
    ]);

    const reconciledAppGraph = await fr.request({
      kind: 'graph',
      request: {
        protocolMajor: 1, commandId: 'graph-rec-app', target: world, method: 'memory.graph',
        params: { source: { holder: host, sourceId: approvalId2 } },
      },
      caller: owner,
      trustedOwner: true,
    }) as GraphResult;
    expect(reconciledAppGraph.status).toBe('ok');
    expect(reconciledAppGraph.items.map(o => o.kind).sort()).toEqual(['action', 'approval']);
    const storedAppOrig = reconciledAppGraph.items.find(o => o.sourceId === approvalId2)!;
    expect(validateOriginal(storedAppOrig)).toBe(true);
    expect(storedAppOrig).not.toHaveProperty('messageId');
    expect(storedAppOrig).toMatchObject({ commandId: 'cmd-open-pend-g08', occurredAtMs: 9020 });
  } finally {
    await h.cleanup();
  }
});

it('resumes chunk upload and processes ready ack after deleting outbox (devices.peerMail) and conversations.message', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-g08-slice-peer-'));
  const sites = new Map<string, ReturnType<typeof peerOffice>>();
  const ready = Promise.withResolvers<void>();
  let online = false;
  let blockChunks = true;
  const methods = Object.fromEntries(['devices.receiveMail', 'devices.acknowledgeMail',
    ...['open', 'status', 'write', 'finish', 'cancel'].map(name => 'artifacts.chunk.' + name)].map(name => [name, 1]));
  const chunkRoot = join(root, B.instanceId, 'worlds', 'world-' + B.worldId, 'artifacts', 'chunks');
  let receiver: ReturnType<typeof createChunkReceiver> | undefined;

  function open(local: typeof A, remote: typeof A) {
    const hello = (channel: 'control' | 'chunks'): PeerHello => ({
      source: peer(local), target: peer(remote), protocolMajors: [1], sourceGeneration: 1, connectionGeneration: 1, channel,
    });
    const site = peerOffice(root, local, peer(remote), {
      async control() {
        if (!online) throw localFailure('HOST_OFFLINE');
        return { peer: peer(remote), trustVersion: 1, connectionGeneration: 1, sourceGeneration: 1, commandVersions: methods };
      },
      async send(target, _gen, w) {
        if (!online) throw localFailure('HOST_OFFLINE');
        if (!sameWorld(target, remote)) throw localFailure('PEER_IDENTITY_MISMATCH');
        const reply = await sites.get(remote.worldId)!.mail.incoming({ method: w.method, hello: hello('control'), payload: w.params.payload });
        if (w.method === 'devices.acknowledgeMail' &&
            (w.params.payload as PeerMailAcknowledgement).attachments?.some(e => e.state === 'ready')) {
          ready.resolve();
        }
        return reply;
      },
      async chunk(_target, _gen, w, bytes, signal) {
        if (blockChunks) throw localFailure('HOST_OFFLINE');
        if (!online) throw localFailure('HOST_OFFLINE');
        signal.throwIfAborted();
        const input = { wire: w, hello: hello('chunks') };
        const engine = sites.get(remote.worldId)!.artifacts;
        await engine.incoming(input);
        const payload = w.params.payload;
        let progress: ChunkProgress;
        switch (w.method) {
          case 'artifacts.chunk.open': progress = await receiver!.open(payload as ChunkManifest, signal); break;
          case 'artifacts.chunk.write': progress = await receiver!.write(payload as ChunkWriteHeader, bytes!, signal); break;
          case 'artifacts.chunk.finish': progress = await receiver!.finish(payload as ChunkTransferRef, signal); break;
          default: throw localFailure('PROTOCOL_UNSUPPORTED');
        }
        await engine.incoming({ ...input, progress });
        return progress;
      },
    });
    sites.set(local.worldId, site);
    return site;
  }

  try {
    const a = open(A, B);
    const b = open(B, A);
    mkdirSync(chunkRoot, { recursive: true });
    receiver = createChunkReceiver(chunkRoot);
    const bytes = Buffer.alloc(300_055, 0x42);
    const asset = await a.source(bytes);
    const { remoteOriginal: original } = await a.call(peerWire('assignments.dispatch', a.role, {
      dispatch: { workspace: a.workspace, conversationId: 'rem-g08', messageId: 'brief-g08', body: 'with attachment', offeredTo: b.role },
      attachments: [asset],
    }, 'cmd-disp-g08'));
    online = true;
    await a.mail.kick();

    // Before chunks finish and before clearing mail/outbox, both sides surface the assignment with pending attachment.
    const aPreView = await a.call(peerWire('assignments.read', a.role, { original })) as AssignmentView & { attachments?: unknown[] };
    const bPreView = await b.call(peerWire('assignments.read', b.role, { original })) as AssignmentView & { attachments?: unknown[] };
    const expectedSenderRecordId = originalId({ holder: A, sourceId: original.assignmentId });
    const expectedReceiverRecordId = originalId({ holder: B, sourceId: 'brief-g08' });
    expect(aPreView.assignment.assignmentId).toBe(original.assignmentId);
    expect(bPreView.assignment.assignmentId).toBe(original.assignmentId);
    expect(aPreView.recordId).toBe(expectedSenderRecordId);
    expect(bPreView.recordId).toBe(expectedReceiverRecordId);
    expect(aPreView.attachments).toBeUndefined();
    expect(bPreView.attachments).toBeUndefined();

    // Clear BOTH outbox (devices.peerMail) and conversations.message/delivery on sender A (plus outbox on B) BEFORE upload finishes!
    a.db.prepare("DELETE FROM outbox WHERE kind='devices.peerMail'").run();
    clearMailRows(a.db);
    b.db.prepare("DELETE FROM outbox WHERE kind='devices.peerMail'").run();

    // Re-enable chunks & resume upload via worldArtifacts.scan -> devices.peerSentLetter!
    blockChunks = false;
    a.artifacts.changed({ state: 'online', peer: peer(B), trustVersion: 1, connectionGeneration: 1 });
    await ready.promise;
    await b.mail.kick();
    await a.mail.kick();

    // Also clear conversations.message/delivery on receiver B before reading B's cleared peerAssignment & artifact!
    clearMailRows(b.db);

    // Both A and B surface ready attachments & cleared assignment view through public assignments.read!
    const aView = await a.call(peerWire('assignments.read', a.role, { original })) as AssignmentView & { attachments?: unknown[] };
    const bView = await b.call(peerWire('assignments.read', b.role, { original })) as AssignmentView & { attachments?: unknown[] };
    expect(aView.attachments).toEqual([asset]);
    expect(bView.attachments).toEqual([asset]);
    expect(bView.recordId).toBe(expectedReceiverRecordId);
  } finally {
    try { await Promise.all([...sites.values()].map(s => s.close())); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
}, 25000);
