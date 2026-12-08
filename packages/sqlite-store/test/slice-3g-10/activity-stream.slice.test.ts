import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import type { ExclusivePosition, RoleAddress } from '@rawdesk/contracts/base';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { openRoleActivityRead } from '../../src/role-activity-read.js';
import { openWorldDatabase, watermark } from '../../src/world-db.js';
import { worldTransactions } from '../../src/writer.js';

const world = { deviceId: 'mac', instanceId: 'g10-slice', worldId: 'world-g10-slice' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const editor: RoleAddress = { ...world, roleId: 'editor' };
const lead: RoleAddress = { ...world, roleId: 'lead' };
const ownerAuthor = { ...world, kind: 'owner' as const, subjectId: 'owner' };
const ownerViewer = { author: ownerAuthor, trustedOwner: true };

it('streams indexed activity increments and catches up mid-commit across separate writer/reader worker processes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g10-slice-'));
  const dbPath = join(dir, 'world.sqlite');
  const writerModuleUrl = new URL('../../target/src/writer.js', import.meta.url).href;
  const worldDbModuleUrl = new URL('../../target/src/world-db.js', import.meta.url).href;
  let workerReader: ReturnType<typeof startWorldReader> | undefined;
  let readDb: DatabaseSync | undefined;

  try {
    const initDb = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
    try {
      const w = worldTransactions(initDb, world, undefined, { now: () => 5000 });
      w.commit({ protocolMajor: 1, target: world, method: 'fixture.init', commandId: 'init-1', params: {} },
        { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, tx => {
          tx.apply({
            rows: [
              { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
                next: { version: 1, value: { roleIds: ['editor', 'lead'] } } },
              { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 0,
                next: { version: 1, value: { displayName: 'Editor' } } },
              { ref: { domain: 'organization.role', id: 'lead' }, expectedVersion: 0,
                next: { version: 1, value: { displayName: 'Lead' } } },
            ],
          });
          return { status: 'applied', commandId: 'init-1', result: {}, commitSequence: tx.commitSequence };
        });
    } finally { initDb.close(); }

    // Child process writes a >100-item burst commit + a SAVEPOINT-pending message on editor.
    const child1 = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { openWorldDatabase } from ${JSON.stringify(worldDbModuleUrl)};
      import { worldTransactions } from ${JSON.stringify(writerModuleUrl)};
      const world = ${JSON.stringify(world)};
      const editor = ${JSON.stringify(editor)};
      const lead = ${JSON.stringify(lead)};
      const db = openWorldDatabase({ path: ${JSON.stringify(dbPath)}, world, testSkipFullfsync: true });
      const caller = { source: ${JSON.stringify(host)}, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
      const w1 = worldTransactions(db, world, undefined, { now: () => 5001 });
      w1.commit({ protocolMajor: 1, target: world, method: 'fixture.burst', commandId: 'burst', params: {} }, caller, tx => {
        tx.apply({
          rows: [
            { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 1, next: { version: 2, value: { displayName: 'Editor v2' } } },
            { ref: { domain: 'organization.role', id: 'lead' }, expectedVersion: 1, next: { version: 2, value: { displayName: 'Lead v2' } } },
          ],
          events: Array.from({ length: 120 }, (_, i) => ({
            eventId: 'ev-' + String(i).padStart(3, '0'),
            kind: 'fixture.step',
            commandId: 'cmd-burst-' + i,
            target: i % 2 === 0 ? editor : lead,
            data: { step: i },
          })),
        });
        return { status: 'applied', commandId: 'burst', result: {}, commitSequence: tx.commitSequence };
      });
      const faultWriter = worldTransactions(db, world, undefined, {
        now: () => 5002,
        onMemoryStage() { throw new Error('process-1 memory fault'); },
      });
      faultWriter.commit({ protocolMajor: 1, target: world, method: 'conversation.send', commandId: 'c-pend', params: {} }, caller, tx => {
        tx.apply({
          rows: [
            { ref: { domain: 'conversations.message', id: 'msg-pend' }, expectedVersion: 0,
              next: { version: 1, value: {
                conversationId: 'owner/editor', messageId: 'msg-pend', commandId: 'c-pend', body: 'pending body',
                scope: 'world', worldId: world.worldId, sender: ${JSON.stringify(ownerAuthor)},
                recipients: [editor], memberVersion: 1, commitSequence: tx.commitSequence,
              } } },
          ],
        });
        return { status: 'received', commandId: 'c-pend', result: {}, commitSequence: tx.commitSequence };
      });
      db.close();
    `], { encoding: 'utf8' });
    expect(child1.status, child1.stderr).toBe(0);

    // Real read worker starts alongside readonly SQLite reader.
    workerReader = startWorldReader({ path: dbPath, world, testSkipFullfsync: true });
    readDb = new DatabaseSync(dbPath, { readOnly: true });
    const wPending = watermark(readDb);

    // Verify worker mailbox read stays alive and openRoleActivityRead enforces originalsThrough < pendCommit and mid-commit resumption.
    await expect(workerReader.request({ mailbox: { roleId: 'editor', conversationId: 'owner/editor' } }))
      .resolves.toMatchObject({ conversationSnapshot: { entries: [] } });
    const scopedBefore = openRoleActivityRead(readDb, { world, roleId: 'editor' }, ownerViewer);
    expect(scopedBefore.collection.throughSequence).toBe(wPending - 1);

    const globalBefore = openRoleActivityRead(readDb, { world }, ownerViewer);
    const first100 = [...globalBefore.eventChangesAfter({ commitSequence: 1, atCommitEnd: true }, wPending)].slice(0, 100);
    expect(first100).toHaveLength(100);
    const resumePos: ExclusivePosition = { commitSequence: first100.at(-1)!.commitSequence, ordinal: first100.at(-1)!.ordinal };
    const remaining = [...globalBefore.eventChangesAfter(resumePos, wPending)];
    expect(remaining).toHaveLength(20);
    expect([...globalBefore.roleChangesAfter(resumePos, wPending)].map(r => r.roleId)).toEqual(['editor', 'lead', 'editor']);
    readDb.close();
    readDb = undefined;

    // Child 2 reconciles pending source cleanly.
    const child2 = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { openWorldDatabase } from ${JSON.stringify(worldDbModuleUrl)};
      import { applyPendingMemoryReconciliation, worldTransactions } from ${JSON.stringify(writerModuleUrl)};
      const world = ${JSON.stringify(world)};
      const editor = ${JSON.stringify(editor)};
      const db = openWorldDatabase({ path: ${JSON.stringify(dbPath)}, world, testSkipFullfsync: true });
      const caller = { source: ${JSON.stringify(host)}, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
      const p = db.prepare('SELECT * FROM memory_pending_sources').get();
      const recId = ${JSON.stringify(originalId({ holder: host, sourceId: 'msg-pend' }))};
      const w = worldTransactions(db, world, undefined, { now: () => 6000 });
      w.commit({ protocolMajor: 1, target: world, method: 'memory.reconcile', commandId: 'c-rec', params: {} }, caller, tx => {
        const res = applyPendingMemoryReconciliation(db, world, tx, [{
          pendingId: p.pending_id, category: p.category,
          createdCommitSequence: p.created_commit_sequence, createdOrdinal: p.created_ordinal,
          conversationId: p.conversation_id, roleId: p.role_id, occurredAtMs: 5002,
          record: {
            holder: ${JSON.stringify(host)}, sourceId: 'msg-pend', recordId: recId, kind: 'message',
            scope: 'world', worldId: world.worldId, role: editor, author: ${JSON.stringify(ownerAuthor)},
            commandId: 'c-pend', occurredAtMs: 5002, body: 'pending body', conversationId: 'owner/editor',
          },
          relations: [],
          message: {
            messageId: 'msg-pend', authorKind: 'owner', authorSubjectId: 'owner',
            scope: 'world', worldId: world.worldId, commandId: 'c-pend', memberVersion: 1,
          },
        }]);
        if (res.failed.length) throw new Error(JSON.stringify(res.failed));
        return { status: 'applied', commandId: 'c-rec', result: {}, commitSequence: tx.commitSequence };
      });
      db.close();
    `], { encoding: 'utf8' });
    expect(child2.status, child2.stderr).toBe(0);

    readDb = new DatabaseSync(dbPath, { readOnly: true });
    const afterRec = openRoleActivityRead(readDb, { world, roleId: 'editor' }, ownerViewer);
    expect(afterRec.collection.throughSequence).toBe(afterRec.committedThrough);
    expect([...afterRec.roleChangesAfter({ commitSequence: wPending, atCommitEnd: true }, afterRec.committedThrough)].map(r => r.roleId))
      .toEqual(['editor']);
  } finally {
    if (readDb?.isOpen) readDb.close();
    if (workerReader) await workerReader.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 25000);
