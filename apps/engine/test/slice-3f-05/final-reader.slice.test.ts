import { randomUUID } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { groupHandlers } from '@rawdesk/command-runtime/group-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import {
  issueSessionToken, sessionCaller, sessionDigest, tokenRef,
} from '@rawdesk/command-runtime/session-caller';
import {
  platformLayout, type MessageAuthor, type RoleAddress, type WireCommandEnvelope, type WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { GraphResult } from '@rawdesk/contracts/original';
import type { SessionToken } from '@rawdesk/contracts/work';
import { originalId } from '@rawdesk/memory/originals';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import {
  applyPendingMemoryReconciliation, worldTransactions, type ReconcileMemoryEntry,
} from '@rawdesk/sqlite-store/writer';
import {
  isMissingSourceError, reconcilePending, type PendingSourceRow,
} from '../../src/memory/consume-final.js';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import type { Start } from '../../src/runtime/writer-config.js';
import { editor, fixture, global, host, office, world } from '../stage-2/task-4/fixture.js';

const testEntry = new URL('../../target/src/main.js', import.meta.url);
const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };
const roleAuthor = (r: RoleAddress): MessageAuthor => ({ ...world, kind: 'role', subjectId: r.roleId });
const ownerCaller: AuthenticatedCaller = { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
const trustedOwner = (c: AuthenticatedCaller) => c.principal === 'owner' && c.sourceGeneration === 1;
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'studio', relativePath: '.' };

function wire(method: string, commandId: string, params: Record<string, unknown>, target: Record<string, unknown> = world): WireCommandEnvelope {
  return { protocolMajor: 1, target: target as WireCommandEnvelope['target'], method, commandId, params };
}

function makeStartOptions(dir: string, launchPrefix: string): Start {
  return {
    instance: host,
    endpoint: { instanceRoot: dir, instanceId: host.instanceId },
    buildId: 'b',
    launch: `${launchPrefix}-${randomUUID()}`,
    previous: [],
    build: { buildId: 'b', artifactDigest: '1'.repeat(64) },
  } as unknown as Start;
}

function createReconcileHost(
  fr: ReturnType<ReturnType<typeof createFinalReaders>['finalReader']>,
  db: DatabaseSync,
  safeWriter: ReturnType<typeof worldTransactions>,
  stopSignal?: AbortController,
) {
  let commandCounter = 0;
  return {
    sourceChanged: new AbortController().signal,
    pending: async () => {
      const rows = await fr.request({ kind: 'pendingChanges' }) as PendingSourceRow[];
      if (stopSignal && rows.length === 0) stopSignal.abort();
      return rows;
    },
    resolve: (change: PendingSourceRow) => fr.request({ kind: 'resolvePending', change }) as Promise<ReconcileMemoryEntry>,
    write: async (entries: readonly ReconcileMemoryEntry[]) => {
      const commandId = `fr-rec-${++commandCounter}-${randomUUID()}`;
      const rcpt = safeWriter.commit(wire('memory.reconcilePending', commandId, {}), ownerCaller, (tx) => ({
        status: 'applied',
        commandId,
        result: applyPendingMemoryReconciliation(db, world, tx, entries),
        commitSequence: tx.commitSequence,
      }));
      if (!('result' in rcpt)) throw new Error(JSON.stringify(rcpt));
      return rcpt.result;
    },
  };
}

function setupWorld(dir: string, roles: readonly RoleAddress[]) {
  const dbPath = platformLayout().worldDatabase(dir, world.worldId);
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
  const safeWriter = worldTransactions(db, world, undefined, { now: () => 2000 });
  const groups = groupHandlers({ readBlindReply: () => undefined, trustedOwner, now: () => 2100 });
  const roleCallers: Record<string, AuthenticatedCaller> = {};

  safeWriter.commit(wire('fixture.org', 'fr-org-1', {}), ownerCaller, (tx) => {
    tx.apply({
      rows: [
        {
          ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
          next: { version: 1, value: { office: workspace, roleIds: roles.map(r => r.roleId) } },
        },
        ...roles.map(r => ({
          ref: { domain: 'organization.role', id: r.roleId }, expectedVersion: 0,
          next: { version: 1, value: { displayName: r.roleId, scope: 'world', worldId: world.worldId } },
        })),
        {
          ref: { domain: 'conversations.membership', id: 'chat' }, expectedVersion: 0,
          next: { version: 1, value: { kind: 'group', members: [ownerAuthor, ...roles.slice(0, 2).map(roleAuthor)] } },
        },
      ],
    });
    for (const r of roles) {
      const issued = issueSessionToken({
        scope: 'world', worldId: world.worldId, execution: host,
        tree: { treeId: 't-' + r.roleId, treeGeneration: 1, launchId: 'l-' + r.roleId },
        role: r, occupancyGeneration: 1, sessionId: 's-' + r.roleId,
      });
      tx.apply(issued.changes);
      roleCallers[r.roleId] = sessionCaller(tx.readRow(tokenRef(sessionDigest(issued.secret)))!.value as SessionToken);
    }
    return { status: 'applied', commandId: 'fr-org-1', result: {}, commitSequence: tx.commitSequence };
  });

  expect(execute(safeWriter, wire('conversation.send', 'fr-seed-ok', {
    kind: 'post', conversationId: 'chat', messageId: 'ok-root', body: 'root chat message',
  }), ownerCaller, groups['conversation.send']).status).toBe('received');
  const okRecordId = originalId({ holder: host, sourceId: 'ok-root' });

  return { db, safeWriter, groups, roleCallers, okRecordId };
}

it('reopens the original archive reader through the writer port after its worker exits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-f05-reader-'));
  const options = {
    instance: host,
    endpoint: { instanceRoot: root, instanceId: host.instanceId },
    buildId: 'b',
    launch: 'engine',
    previous: [],
    build: { buildId: 'b', artifactDigest: '1'.repeat(64) },
  };
  const path = platformLayout().worldDatabase(root, world.worldId);
  const workers: Worker[] = [];
  const readers = createFinalReaders(testEntry, undefined, data => {
    const worker = new Worker(testEntry, { workerData: data });
    workers.push(worker);
    return worker;
  });
  const proxy = createFinalReaders(testEntry, readers.worldReader(options, world.worldId).writerPort());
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

it('isolates pending blind reply watermarks to owner and collector while keeping unrelated readers at full watermark', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g06-blind-'));
  const collectorRole: RoleAddress = { ...world, roleId: 'collector' };
  const outsiderRole: RoleAddress = { ...world, roleId: 'outsider' };
  const testOptions = makeStartOptions(dir, 'fr-blind');
  const { db, safeWriter, groups, roleCallers, okRecordId } = setupWorld(dir, [editor, collectorRole, outsiderRole]);
  const collectorCaller = roleCallers[collectorRole.roleId]!;
  const outsiderCaller = roleCallers[outsiderRole.roleId]!;
  const editorCaller = roleCallers[editor.roleId]!;

  expect(execute(safeWriter, wire('conversation.open', 'fr-open-jury', {
    conversationId: 'jury', collector: roleAuthor(collectorRole), members: [roleAuthor(editor), roleAuthor(collectorRole)],
  }), ownerCaller, groups['conversation.open']).status).toBe('applied');

  let failBlindOnce = true;
  const faultyWriter = worldTransactions(db, world, undefined, {
    now: () => 2300,
    onMemoryStage(ev) {
      if (failBlindOnce && ev.stage === 'blindReply') {
        failBlindOnce = false;
        throw new Error('Injected blindReply fault');
      }
    },
  });
  const blindRcpt = execute(faultyWriter, wire('conversation.send', 'fr-blind-pend', {
    kind: 'blindReply', conversationId: 'jury', replyId: 'br-pend', body: 'blind pending body',
  }), editorCaller, groups['conversation.send']);
  expect(blindRcpt.status).toBe('received');
  const blindSeq = watermark(db);

  expect(execute(safeWriter, wire('conversation.send', 'fr-after-blind', {
    kind: 'post', conversationId: 'chat', messageId: 'after-msg', body: 'later chat message',
  }), ownerCaller, groups['conversation.send']).status).toBe('received');
  const afterBlindSeq = watermark(db);
  expect(afterBlindSeq).toBeGreaterThan(blindSeq);

  let readers: ReturnType<typeof createFinalReaders> | undefined;
  try {
    readers = createFinalReaders(testEntry);
    const fr = readers.finalReader(testOptions, world.worldId);
    const graphReq = wire('memory.graph', 'fr-graph-1', { recordId: okRecordId, direction: 'both', maxDepth: 2 });

    const ownerGraph = await fr.request({ kind: 'graph', request: graphReq as never, caller: ownerCaller, trustedOwner: true }) as GraphResult;
    const collectorGraph = await fr.request({ kind: 'graph', request: graphReq as never, caller: collectorCaller, trustedOwner: false }) as GraphResult;
    const outsiderGraph = await fr.request({ kind: 'graph', request: graphReq as never, caller: outsiderCaller, trustedOwner: false }) as GraphResult;
    expect(ownerGraph.status).toBe('ok');
    expect(collectorGraph.status).toBe('ok');
    expect(ownerGraph.position.watermark).toBe(blindSeq - 1);
    expect(collectorGraph.position.watermark).toBe(blindSeq - 1);
    expect(outsiderGraph.position.watermark).toBe(afterBlindSeq);

    const stop = new AbortController();
    await reconcilePending(createReconcileHost(fr, db, safeWriter, stop), stop.signal);

    expect(await fr.request({ kind: 'pendingChanges' })).toEqual([]);
    const finalSeq = watermark(db);
    const caughtOwnerGraph = await fr.request({ kind: 'graph', request: graphReq as never, caller: ownerCaller, trustedOwner: true }) as GraphResult;
    const caughtCollectorGraph = await fr.request({ kind: 'graph', request: graphReq as never, caller: collectorCaller, trustedOwner: false }) as GraphResult;
    expect(caughtOwnerGraph.position.watermark).toBe(finalSeq);
    expect(caughtCollectorGraph.position.watermark).toBe(finalSeq);
  } finally {
    if (readers) await readers.closeFinalReaders();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('reports missing final evidence without blocking subsequent readable mail and reconciles across worker restarts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g06-missing-'));
  const collectorRole: RoleAddress = { ...world, roleId: 'collector' };
  const testOptions = makeStartOptions(dir, 'fr-missing');
  const { db, safeWriter, groups, okRecordId } = setupWorld(dir, [editor, collectorRole]);
  const speechRound = { role: editor, sessionId: 's-speech', occupancyGeneration: 1, roundId: 'r-speech', attemptId: 'att-speech' };

  let failOriginal = false;
  const faultyWriter = worldTransactions(db, world, undefined, {
    now: () => 2300,
    onMemoryStage(ev) {
      if (failOriginal && ev.stage === 'original') {
        failOriginal = false;
        throw new Error('Injected original fault');
      }
    },
  });

  // Seed a-missing (roundSource missing execution.finalEvidence) before b-readable (owner message) under SAVEPOINT fault.
  failOriginal = true;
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

  failOriginal = true;
  expect(execute(faultyWriter, wire('conversation.send', 'fr-b-readable', {
    kind: 'post', conversationId: 'chat', messageId: 'b-readable', body: 'readable after a-missing',
  }), ownerCaller, groups['conversation.send']).status).toBe('received');

  let readers1: ReturnType<typeof createFinalReaders> | undefined;
  let readers2: ReturnType<typeof createFinalReaders> | undefined;
  try {
    readers1 = createFinalReaders(testEntry);
    const fr1 = readers1.finalReader(testOptions, world.worldId);

    let thrown: unknown;
    try {
      await reconcilePending(createReconcileHost(fr1, db, safeWriter), new AbortController().signal);
    } catch (err) {
      thrown = err;
    }
    expect(isMissingSourceError(thrown)).toBe(true);

    // b-readable still reconciled in the same pass and resolves through the public graph reader while a-missing remains pending.
    const remaining = await fr1.request({ kind: 'pendingChanges' }) as PendingSourceRow[];
    expect(remaining.map(r => r.source_id)).toEqual(['a-missing']);

    const bReadableGraph = await fr1.request({
      kind: 'graph',
      request: wire('memory.graph', 'fr-graph-b', { recordId: 'b-readable', direction: 'both', maxDepth: 1 }) as never,
      caller: ownerCaller,
      trustedOwner: true,
    }) as GraphResult;
    expect(bReadableGraph.status).toBe('ok');
    expect(bReadableGraph.items.map(item => ({ sourceId: item.sourceId, body: item.body }))).toEqual([
      { sourceId: 'b-readable', body: 'readable after a-missing' },
    ]);

    const aMissingBeforeGraph = await fr1.request({
      kind: 'graph',
      request: wire('memory.graph', 'fr-graph-a-before', { source: { holder: host, sourceId: 'a-missing' }, direction: 'both', maxDepth: 1 }) as never,
      caller: ownerCaller,
      trustedOwner: true,
    }) as GraphResult;
    expect(aMissingBeforeGraph.status).toBe('empty');
    expect(aMissingBeforeGraph.position.watermark).toBeLessThan(watermark(db));

    // Land execution.finalEvidence for a-missing, reconcile cleanly, then reopen fresh FinalReader worker.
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
    await reconcilePending(createReconcileHost(fr1, db, safeWriter, stop2), stop2.signal);

    await readers1.closeFinalReaders();
    readers1 = undefined;

    readers2 = createFinalReaders(testEntry);
    const fr2 = readers2.finalReader(testOptions, world.worldId);
    expect(await fr2.request({ kind: 'pendingChanges' })).toEqual([]);

    const rootGraph = await fr2.request({
      kind: 'graph',
      request: wire('memory.graph', 'fr-graph-root', { recordId: okRecordId, direction: 'both', maxDepth: 2 }) as never,
      caller: ownerCaller,
      trustedOwner: true,
    }) as GraphResult;
    expect(rootGraph.position.watermark).toBe(watermark(db));

    const aMissingAfterGraph = await fr2.request({
      kind: 'graph',
      request: wire('memory.graph', 'fr-graph-a-after', { source: { holder: host, sourceId: 'a-missing' }, direction: 'both', maxDepth: 1 }) as never,
      caller: ownerCaller,
      trustedOwner: true,
    }) as GraphResult;
    expect(aMissingAfterGraph.status).toBe('ok');
    expect(aMissingAfterGraph.items.map(item => ({ sourceId: item.sourceId, body: item.body }))).toEqual([
      { sourceId: 'a-missing', body: 'resolved a-missing evidence' },
    ]);
  } finally {
    if (readers1) await readers1.closeFinalReaders();
    if (readers2) await readers2.closeFinalReaders();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
