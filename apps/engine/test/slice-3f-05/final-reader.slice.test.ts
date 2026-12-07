import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { randomUUID as g06Uuid } from 'node:crypto';
import { dirname as g06Dirname, join as g06Join } from 'node:path';
import { tmpdir as g06Tmpdir } from 'node:os';
import { expect as g06Expect, test as g06Test } from 'vitest';
import { approvalIdFor as g06ApprovalIdFor } from '@rawdesk/approvals/decision';
import { execute as g06Execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers as g06GroupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { AuthenticatedCaller as G06Caller } from '@rawdesk/command-runtime/ports';
import { issueSessionToken as g06IssueToken, sessionCaller as g06SessionCaller, sessionDigest as g06SessionDigest, tokenRef as g06TokenRef } from '@rawdesk/command-runtime/session-caller';
import { platformLayout as g06PlatformLayout, type MessageAuthor as G06Author, type RoleAddress as G06Role, type WireCommandEnvelope as G06Wire, type WorkspaceRef as G06Workspace } from '@rawdesk/contracts/base';
import type { ApprovalCard as G06ApprovalCard } from '@rawdesk/contracts/approval';
import type { GraphResult as G06GraphResult } from '@rawdesk/contracts/original';
import type { SessionToken as G06SessionToken } from '@rawdesk/contracts/work';
import { originalId as g06OriginalId } from '@rawdesk/memory/originals';
import { canReadMailSource as g06CanReadMail, readMailOriginal as g06ReadOriginal } from '@rawdesk/sqlite-store/source-visibility';
import { openWorldDatabase as g06OpenWorldDb, watermark as g06Watermark } from '@rawdesk/sqlite-store/world-db';
import { applyPendingMemoryReconciliation as g06ApplyPending, worldTransactions as g06WorldTx, type ReconcileMemoryEntry as G06ReconcileEntry } from '@rawdesk/sqlite-store/writer';
import { isMissingSourceError as g06IsMissingSourceError, reconcilePending as g06ReconcilePending, type PendingSourceRow as G06PendingRow } from '../../src/memory/consume-final.js';
import type { Start as G06Start } from '../../src/runtime/writer-config.js';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { platformLayout } from '@rawdesk/contracts/base';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { editor, fixture, global, host, office, world } from '../stage-2/task-4/fixture.js';

it('reopens the original archive reader through the writer port after its worker exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-f05-reader-'));
  const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId }, buildId: 'b', launch: 'engine',
    previous: [], presets: '', build: { buildId: 'b', artifactDigest: '1'.repeat(64) } };
  const entry = new URL('../../target/src/main.js', import.meta.url);
  const path = platformLayout().worldDatabase(root, world.worldId);
  const workers: Worker[] = [];
  const readers = createFinalReaders(entry, undefined, data => {
    const worker = new Worker(entry, { workerData: data });
    workers.push(worker);
    return worker;
  });
  const proxy = createFinalReaders(entry, readers.worldReader(options, world.worldId).writerPort());
  try {
    mkdirSync(dirname(path), { recursive: true });
    const f = fixture(openWorldDatabase({ path, world }));
    let sequence: number;
    try {
      const receipt = f.post(global, 'original-letter', office, editor);
      if ('error' in receipt) throw receipt.error;
      sequence = receipt.commitSequence;
    } finally { f.db.close(); }
    const reader = proxy.finalReader(options, world.worldId);
    const readArchive = async () => {
      expect(await reader.request({ kind: 'pendingWatermark' })).toEqual({ throughSequence: sequence });
      expect(await reader.request({ kind: 'snapshot', query: { domains: ['memory.original'] } })).toMatchObject({
        rows: [{ row: { value: { sourceId: 'original-letter', body: 'original-letter' } } }],
      });
    };
    await readArchive();
    await workers[0]!.terminate();
    await readArchive();
    expect(workers).toHaveLength(2);
    const closing = readers.closeFinalReaders();
    await expect(reader.request({ kind: 'pendingWatermark' })).rejects.toThrow();
    await closing;
    await expect(reader.request({ kind: 'pendingWatermark' })).rejects.toThrow();
    expect(workers.map(worker => worker.threadId)).toEqual([-1, -1]);
  } finally {
    try { await proxy.closeFinalReaders(); await readers.closeFinalReaders(); }
    finally { rmSync(root, { recursive: true, force: true }); }
  }
});

g06Test('FinalReader workers preserve missingFinalSource, isolate pending blind watermarks, reconcile across ports, and keep latestSpeech after mail clear', async () => {
  const dir = mkdtempSync(g06Join(g06Tmpdir(), 'rd-g06-fr-'));
  const dbPath = g06PlatformLayout().worldDatabase(dir, world.worldId);
  mkdirSync(g06Dirname(dbPath), { recursive: true });
  const testOptions = {
    instance: host,
    endpoint: { instanceRoot: dir, instanceId: host.instanceId },
    buildId: 'b',
    launch: 'fr-g06-' + g06Uuid(),
    previous: [],
    presets: '',
    build: { buildId: 'b', artifactDigest: '1'.repeat(64) },
  } as unknown as G06Start;
  const db = g06OpenWorldDb({ path: dbPath, world, testSkipFullfsync: true });
  const collectorRole: G06Role = { ...world, roleId: 'collector' };
  const outsiderRole: G06Role = { ...world, roleId: 'outsider' };
  const ownerAuthor: G06Author = { ...world, kind: 'owner', subjectId: 'owner' };
  const roleAuthor = (r: G06Role): G06Author => ({ ...world, kind: 'role', subjectId: r.roleId });
  const ownerCaller: G06Caller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const trustedOwner = (c: G06Caller) => c.principal === 'owner' && c.sourceGeneration === 1;
  const workspace: G06Workspace = { ownerDeviceId: world.deviceId, rootId: 'studio', relativePath: '.' };
  const wire = (method: string, commandId: string, params: Record<string, unknown>): G06Wire => ({
    protocolMajor: 1, target: world, method, commandId, params,
  });

  const safeWriter = g06WorldTx(db, world, undefined, { now: () => 2000 });
  const groups = g06GroupHandlers({ readBlindReply: () => undefined, trustedOwner, now: () => 2100 });
  let collectorCaller!: G06Caller;
  let outsiderCaller!: G06Caller;
  let editorCaller!: G06Caller;

  safeWriter.commit(wire('fixture.org', 'fr-org-1', {}), ownerCaller, (tx) => {
    const issueFor = (r: G06Role) => {
      const issued = g06IssueToken({
        scope: 'world', worldId: world.worldId, execution: host,
        tree: { treeId: 't-' + r.roleId, treeGeneration: 1, launchId: 'l-' + r.roleId },
        role: r, occupancyGeneration: 1, sessionId: 's-' + r.roleId,
      });
      tx.apply(issued.changes);
      return g06SessionCaller(tx.readRow(g06TokenRef(g06SessionDigest(issued.secret)))!.value as G06SessionToken);
    };
    tx.apply({
      rows: [
        { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
          next: { version: 1, value: { office: workspace, roleIds: [editor.roleId, collectorRole.roleId, outsiderRole.roleId] } } },
        ...[editor, collectorRole, outsiderRole].map(r => ({
          ref: { domain: 'organization.role', id: r.roleId }, expectedVersion: 0,
          next: { version: 1, value: { displayName: r.roleId, scope: 'world', worldId: world.worldId } },
        })),
        { ref: { domain: 'conversations.membership', id: 'chat' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, roleAuthor(editor), roleAuthor(collectorRole)] } } },
      ],
    });
    editorCaller = issueFor(editor);
    collectorCaller = issueFor(collectorRole);
    outsiderCaller = issueFor(outsiderRole);
    return { status: 'applied', commandId: 'fr-org-1', result: {}, commitSequence: tx.commitSequence };
  });

  g06Expect(g06Execute(safeWriter, wire('conversation.open', 'fr-open-jury', {
    conversationId: 'jury', collector: roleAuthor(collectorRole), members: [roleAuthor(editor), roleAuthor(collectorRole)],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');

  g06Expect(g06Execute(safeWriter, wire('conversation.send', 'fr-seed-ok', {
    kind: 'post', conversationId: 'chat', messageId: 'ok-root', body: 'root chat message',
  }), ownerCaller, groups['conversation.send']).status).toBe('received');
  const okRecordId = g06OriginalId({ holder: host, sourceId: 'ok-root' });

  // Seed a cleared-mail role speech + approval card so approvals.read resolves latestSpeech after mail rows are deleted.
  const speechRound = { role: editor, sessionId: 's-speech', occupancyGeneration: 1, roundId: 'r-speech', attemptId: 'att-speech' };
  const actionId = 'fr-action-cleared';
  const approvalId = g06ApprovalIdFor(actionId);
  safeWriter.commit(wire('fixture.speech', 'fr-speech-1', {}), ownerCaller, (tx) => {
    tx.noteMemoryContext?.('speech-msg', { round: speechRound, settingsVersion: '1', occurredAtMs: 2200 });
    tx.apply({
      rows: [
        {
          ref: { domain: 'conversations.message', id: 'other-origin-msg' }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              messageId: 'other-origin-msg', conversationId: 'chat', commandId: 'cmd-origin-mail', memberVersion: 1,
              scope: 'world', worldId: world.worldId, workspace,
              sender: ownerAuthor, recipients: [editor, collectorRole],
              body: 'approval origin request', createdAtMs: 2150, sequence: tx.commitSequence,
            },
          },
        },
        {
          ref: { domain: 'conversations.message', id: 'speech-msg' }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              messageId: 'speech-msg', conversationId: 'chat', commandId: 'cmd-speech', memberVersion: 1,
              scope: 'world', worldId: world.worldId, workspace,
              sender: roleAuthor(editor), recipients: [editor, collectorRole],
              body: 'role speech before clearing', createdAtMs: 2200, sequence: tx.commitSequence,
            },
          },
        },
        {
          ref: { domain: 'conversations.delivery', id: JSON.stringify(['speech-msg', editor.roleId]) }, expectedVersion: 0,
          next: {
            version: 1,
            value: { messageId: 'speech-msg', conversationId: 'chat', recipient: editor, state: 'delivered', recordedAtMs: 2200 },
          },
        },
        {
          ref: { domain: 'owner-inbox.item', id: 'fr-inbox-1' }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              itemId: 'fr-inbox-1', kind: 'approval', sourceId: actionId,
              scope: 'world', worldId: world.worldId, sourceRole: editor, conversationId: 'chat',
            },
          },
        },
        {
          ref: { domain: 'approvals.action', id: actionId }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              binding: {
                actionId, scope: 'world', worldId: world.worldId, execution: host,
                mailbox: { role: editor, conversationId: 'chat', messageId: 'other-origin-msg' },
                originalAction: { round: speechRound, holder: host, sourceId: 'speech-action-src' },
                ruleVersion: 1, expiresAtMs: 9_999_999_999,
                request: { kind: 'session', requestId: 'req-fr', connectionId: 'conn-fr' },
              },
              bindingDigest: 'd-fr', parameters: {}, coverage: [],
            },
          },
        },
        {
          ref: { domain: 'approvals.approval', id: approvalId }, expectedVersion: 0,
          next: {
            version: 1,
            value: { approvalId, actionId, itemId: 'fr-inbox-1', state: 'pending', report: '', options: [] },
          },
        },
        {
          ref: { domain: 'approvals.approval', id: approvalId }, expectedVersion: 1,
          next: {
            version: 2,
            value: { approvalId, actionId, itemId: 'fr-inbox-1', state: 'requestClosed', invalidReason: 'closed', report: '', options: [] },
          },
        },
      ],
    });
    return { status: 'applied', commandId: 'fr-speech-1', result: {}, commitSequence: tx.commitSequence };
  });
  db.exec("DELETE FROM current_rows WHERE domain IN ('conversations.message','conversations.delivery') AND (id='speech-msg' OR id LIKE '[\"speech-msg\",%')");

  // 1. Inject SAVEPOINT failure for a blindReply -> pending at blindSeq, then advance watermark with an unrelated commit.
  let throwStage: 'blindReply' | 'original' | undefined = 'blindReply';
  const faultyWriter = g06WorldTx(db, world, undefined, {
    now: () => 2300,
    onMemoryStage(ev) {
      if (ev.stage === throwStage) {
        throwStage = undefined;
        throw new Error(`Injected ${ev.stage} fault`);
      }
    },
  });
  const blindRcpt = g06Execute(faultyWriter, wire('conversation.send', 'fr-blind-pend', {
    kind: 'blindReply', conversationId: 'jury', replyId: 'br-pend', body: 'blind pending body',
  }), editorCaller, groups['conversation.send']);
  g06Expect(blindRcpt.status).toBe('received');
  const blindSeq = g06Watermark(db);

  g06Expect(g06Execute(safeWriter, wire('conversation.send', 'fr-after-blind', {
    kind: 'post', conversationId: 'chat', messageId: 'after-msg', body: 'later chat message',
  }), ownerCaller, groups['conversation.send']).status).toBe('received');
  const afterBlindSeq = g06Watermark(db);
  g06Expect(afterBlindSeq).toBeGreaterThan(blindSeq);

  const testEntry = new URL('../../target/src/main.js', import.meta.url);
  let readers1: ReturnType<typeof createFinalReaders> | undefined;
  let readers2: ReturnType<typeof createFinalReaders> | undefined;
  try {
    readers1 = createFinalReaders(testEntry);
    const fr1 = readers1.finalReader(testOptions, world.worldId);

    // Affected readers (owner & jury collector) lag at blindSeq - 1; outsider stays at full DB watermark.
    const graphReq = wire('memory.graph', 'fr-graph-1', { recordId: okRecordId, direction: 'both', maxDepth: 2 });
    const ownerGraph = await fr1.request({ kind: 'graph', request: graphReq as never, caller: ownerCaller, trustedOwner: true }) as G06GraphResult;
    const collectorGraph = await fr1.request({ kind: 'graph', request: graphReq as never, caller: collectorCaller, trustedOwner: false }) as G06GraphResult;
    const outsiderGraph = await fr1.request({ kind: 'graph', request: graphReq as never, caller: outsiderCaller, trustedOwner: false }) as G06GraphResult;
    g06Expect(ownerGraph.status).toBe('ok');
    g06Expect(collectorGraph.status).toBe('ok');
    g06Expect(ownerGraph.position.watermark).toBe(blindSeq - 1);
    g06Expect(collectorGraph.position.watermark).toBe(blindSeq - 1);
    g06Expect(outsiderGraph.position.watermark).toBe(afterBlindSeq);

    // Cleared-mail approval card still surfaces latestSpeech through FinalReader worker.
    const approvalView = await fr1.request({
      kind: 'approval',
      request: wire('approvals.read', 'fr-approval-1', { actionId }) as never,
      caller: ownerCaller,
      trustedOwner: true,
    }) as { card: G06ApprovalCard };
    g06Expect(approvalView.card.latestSpeech).toBe('role speech before clearing');

    // 2. Seed a-missing (roundSource missing execution.finalEvidence) before b-readable (owner message) under SAVEPOINT fault.
    throwStage = 'original';
    faultyWriter.commit(wire('fixture.roundSource', 'fr-round-a', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [{
          ref: { domain: 'memory.roundSource', id: 'a-missing' }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              scope: 'world', worldId: world.worldId, sourceId: 'a-missing', originalRef: 'speech',
              commandId: 'cmd-a', causeId: 'cause-a', holder: host, round: speechRound, settingsVersion: '1',
            },
          },
        }],
      });
      return { status: 'applied', commandId: 'fr-round-a', result: {}, commitSequence: tx.commitSequence };
    });

    throwStage = 'original';
    g06Expect(g06Execute(faultyWriter, wire('conversation.send', 'fr-b-readable', {
      kind: 'post', conversationId: 'chat', messageId: 'b-readable', body: 'readable after a-missing',
    }), ownerCaller, groups['conversation.send']).status).toBe('received');

    // Pass 1 across real FinalReader Worker MessagePort: a-missing throws missingFinalSource (cause survives structuredClone)
    // WITHOUT blocking b-readable or br-pend from reconciling in the same pass.
    const host1 = {
      sourceChanged: new AbortController().signal,
      pending: () => fr1.request({ kind: 'pendingChanges' }) as Promise<G06PendingRow[]>,
      resolve: (change: G06PendingRow) => fr1.request({ kind: 'resolvePending', change }) as Promise<G06ReconcileEntry>,
      write: async (entries: readonly G06ReconcileEntry[]) => {
        const rcpt = safeWriter.commit(wire('memory.reconcilePending', 'fr-rec-1', {}), ownerCaller, (tx) => ({
          status: 'applied', commandId: 'fr-rec-1',
          result: g06ApplyPending(db, world, tx, entries), commitSequence: tx.commitSequence,
        }));
        if (!('result' in rcpt)) throw new Error(JSON.stringify(rcpt));
        return rcpt.result;
      },
    };
    let thrown: unknown;
    try {
      await g06ReconcilePending(host1, new AbortController().signal);
    } catch (err) {
      thrown = err;
    }
    g06Expect(g06IsMissingSourceError(thrown)).toBe(true);
    const ownerViewer = { author: ownerAuthor, trustedOwner: true };
    g06Expect(g06ReadOriginal(db, ownerViewer, g06OriginalId({ holder: host, sourceId: 'b-readable' }))?.body).toBe('readable after a-missing');
    g06Expect(g06CanReadMail(db, ownerViewer, { holder: host, sourceId: 'b-readable' })).toBe(true);
    const remaining = await fr1.request({ kind: 'pendingChanges' }) as G06PendingRow[];
    g06Expect(remaining.map(r => r.source_id)).toEqual(['a-missing']);

    // Graph watermark for owner/collector now reflects a-missing commit instead of br-pend, while outsider stays clear of blind-only blocks.
    const postBlindOwnerGraph = await fr1.request({ kind: 'graph', request: graphReq as never, caller: ownerCaller, trustedOwner: true }) as G06GraphResult;
    g06Expect(postBlindOwnerGraph.position.watermark).toBeLessThan(g06Watermark(db));

    // Land execution.finalEvidence for a-missing, reconcile cleanly, then reopen fresh FinalReader worker (simulated restart).
    safeWriter.commit(wire('fixture.evidence', 'fr-ev-a', {}), ownerCaller, (tx) => {
      tx.apply({
        rows: [{
          ref: { domain: 'execution.finalEvidence', id: 'a-missing' }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              scope: 'world', worldId: world.worldId, sourceId: 'a-missing', originalRef: 'speech',
              commandId: 'cmd-a', causeId: 'cause-a', holder: host, round: speechRound, settingsVersion: '1',
              kind: 'action', body: 'resolved a-missing evidence', conversationId: 'chat', occurredAtMs: 2400,
            },
          },
        }],
      });
      return { status: 'applied', commandId: 'fr-ev-a', result: {}, commitSequence: tx.commitSequence };
    });

    const stop2 = new AbortController();
    await g06ReconcilePending({
      sourceChanged: new AbortController().signal,
      pending: async () => {
        const rows = await fr1.request({ kind: 'pendingChanges' }) as G06PendingRow[];
        if (!rows.length) stop2.abort();
        return rows;
      },
      resolve: (change) => fr1.request({ kind: 'resolvePending', change }) as Promise<G06ReconcileEntry>,
      write: async (entries) => {
        const rcpt = safeWriter.commit(wire('memory.reconcilePending', 'fr-rec-2', {}), ownerCaller, (tx) => ({
          status: 'applied', commandId: 'fr-rec-2',
          result: g06ApplyPending(db, world, tx, entries), commitSequence: tx.commitSequence,
        }));
        if (!('result' in rcpt)) throw new Error(JSON.stringify(rcpt));
        return rcpt.result;
      },
    }, stop2.signal);

    await readers1.closeFinalReaders();
    readers1 = undefined;

    readers2 = createFinalReaders(testEntry);
    const fr2 = readers2.finalReader(testOptions, world.worldId);
    g06Expect(await fr2.request({ kind: 'pendingChanges' })).toEqual([]);
    const finalGraph = await fr2.request({ kind: 'graph', request: graphReq as never, caller: ownerCaller, trustedOwner: true }) as G06GraphResult;
    g06Expect(finalGraph.position.watermark).toBe(g06Watermark(db));
    g06Expect(g06ReadOriginal(db, ownerViewer, g06OriginalId({ holder: host, sourceId: 'a-missing' }))?.body).toBe('resolved a-missing evidence');
    g06Expect(db.prepare("SELECT count(*) AS n FROM memory_message_map WHERE message_id='b-readable'").get()?.n).toBe(1);
    g06Expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain='memory.original' AND id=?").get(g06OriginalId({ holder: host, sourceId: 'a-missing' }))?.n).toBe(1);
  } finally {
    if (readers1) await readers1.closeFinalReaders();
    if (readers2) await readers2.closeFinalReaders();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
