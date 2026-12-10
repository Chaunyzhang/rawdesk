import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import type { RoleAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { readGroupMailbox } from '../../src/group-read.js';
import { readMailOriginal } from '../../src/source-visibility.js';
import { openWorldDatabase, watermark } from '../../src/world-db.js';
import { worldTransactions } from '../../src/writer.js';

const world = { deviceId: 'mac', instanceId: 'g06-slice', worldId: 'world-g06-slice' };
const host = { deviceId: world.deviceId, instanceId: world.instanceId };
const workspace: WorkspaceRef = { ownerDeviceId: world.deviceId, rootId: 'office', relativePath: '.' };
const roleA: RoleAddress = { ...world, roleId: 'editor' };
const ownerAuthor = { ...world, kind: 'owner' as const, subjectId: 'owner' };
const ownerViewer = { author: ownerAuthor, trustedOwner: true };

it('shares atomic commits, hides SAVEPOINT pending mail, and survives process restart reconciliation via startWorldReader', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g06-slice-'));
  const dbPath = join(dir, 'world.sqlite');
  const writerModuleUrl = new URL('../../target/src/writer.js', import.meta.url).href;
  const worldDbModuleUrl = new URL('../../target/src/world-db.js', import.meta.url).href;
  const originalIdUrl = fileURLToPath(new URL('../../../domains/memory/target/src/originals.js', import.meta.url));
  let reader: ReturnType<typeof startWorldReader> | undefined;
  let readDb: DatabaseSync | undefined;

  try {
    // Seed initial organization & direct commit from main thread.
    const initDb = openWorldDatabase({ path: dbPath, world, testSkipFullfsync: true });
    try {
      const w = worldTransactions(initDb, world);
      w.commit({ protocolMajor: 1, target: world, method: 'fixture.init', commandId: 'init-1', params: {} },
        { source: host, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 }, (tx) => {
          tx.apply({
            rows: [
              { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
                next: { version: 1, value: { office: workspace, roleIds: ['editor'] } } },
              { ref: { domain: 'organization.role', id: 'editor' }, expectedVersion: 0,
                next: { version: 1, value: { displayName: 'editor', scope: 'world', worldId: world.worldId } } },
              { ref: { domain: 'conversations.membership', id: 'chat' }, expectedVersion: 0,
                next: { version: 1, value: { kind: 'group', members: [ownerAuthor, { ...world, kind: 'role', subjectId: 'editor' }] } } },
            ],
          });
          return { status: 'applied', commandId: 'init-1', result: {}, commitSequence: tx.commitSequence };
        });
    } finally {
      initDb.close();
    }

    // Child process 1: writes one normal message + one SAVEPOINT-failed pending message, then exits cleanly.
    const child1 = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { openWorldDatabase } from ${JSON.stringify(worldDbModuleUrl)};
      import { worldTransactions } from ${JSON.stringify(writerModuleUrl)};
      const world = ${JSON.stringify(world)};
      const db = openWorldDatabase({ path: ${JSON.stringify(dbPath)}, world, testSkipFullfsync: true });
      const caller = { source: ${JSON.stringify(host)}, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
      const okWriter = worldTransactions(db, world, undefined, { now: () => 5000 });
      okWriter.commit({ protocolMajor: 1, target: world, method: 'conversation.send', commandId: 'c-ok', params: {} }, caller, (tx) => {
        tx.apply({ rows: [
          { ref: { domain: 'conversations.message', id: 'msg-ok' }, expectedVersion: 0,
            next: { version: 1, value: { conversationId: 'chat', messageId: 'msg-ok', commandId: 'c-ok', body: 'ok body',
              scope: 'world', worldId: world.worldId, workspace: ${JSON.stringify(workspace)},
              sender: ${JSON.stringify(ownerAuthor)}, recipients: [${JSON.stringify(roleA)}], memberVersion: 1, commitSequence: tx.commitSequence } } },
          { ref: { domain: 'conversations.delivery', id: JSON.stringify(['msg-ok', 'editor']) }, expectedVersion: 0,
            next: { version: 1, value: { messageId: 'msg-ok', recipient: ${JSON.stringify(roleA)}, memberVersion: 1,
              status: 'pending', commitSequence: tx.commitSequence } } },
        ] });
        return { status: 'received', commandId: 'c-ok', result: {}, commitSequence: tx.commitSequence };
      });
      const faultWriter = worldTransactions(db, world, undefined, {
        now: () => 5001,
        onMemoryStage() { throw new Error('process-1 memory_pub fault'); },
      });
      faultWriter.commit({ protocolMajor: 1, target: world, method: 'conversation.send', commandId: 'c-pend', params: {} }, caller, (tx) => {
        tx.apply({ rows: [
          { ref: { domain: 'conversations.message', id: 'msg-pend' }, expectedVersion: 0,
            next: { version: 1, value: { conversationId: 'chat', messageId: 'msg-pend', commandId: 'c-pend', body: 'pend body',
              scope: 'world', worldId: world.worldId, workspace: ${JSON.stringify(workspace)},
              sender: ${JSON.stringify(ownerAuthor)}, recipients: [${JSON.stringify(roleA)}], memberVersion: 1, commitSequence: tx.commitSequence } } },
          { ref: { domain: 'conversations.delivery', id: JSON.stringify(['msg-pend', 'editor']) }, expectedVersion: 0,
            next: { version: 1, value: { messageId: 'msg-pend', recipient: ${JSON.stringify(roleA)}, memberVersion: 1,
              status: 'pending', commitSequence: tx.commitSequence } } },
        ] });
        return { status: 'received', commandId: 'c-pend', result: {}, commitSequence: tx.commitSequence };
      });
      db.close();
    `], { encoding: 'utf8' });
    expect(child1.status, child1.stderr).toBe(0);

    // Real startWorldReader worker sees msg-ok immediately and hides msg-pend (and its delivery).
    reader = startWorldReader({ path: dbPath, world, testSkipFullfsync: true });
    const snapBefore = await reader.request({ mailbox: { roleId: roleA.roleId, conversationId: 'chat' } });
    expect(snapBefore.conversationSnapshot?.entries.map(e => e.value.messageId)).toEqual(['msg-ok']);
    expect(snapBefore.conversationSnapshot?.entries.some(e => JSON.stringify(e).includes('msg-pend'))).toBe(false);

    readDb = new DatabaseSync(dbPath, { readOnly: true });
    expect(readMailOriginal(readDb, ownerViewer, originalId({ holder: host, sourceId: 'msg-ok' }))?.body).toBe('ok body');
    expect(readMailOriginal(readDb, ownerViewer, originalId({ holder: host, sourceId: 'msg-pend' }))).toBeUndefined();
    const afterSeq = watermark(readDb);
    readDb.close();
    readDb = undefined;

    // Child process 2 (simulated restart): reconciles memory_pending_sources and exits.
    const child2 = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import { openWorldDatabase } from ${JSON.stringify(worldDbModuleUrl)};
      import { applyPendingMemoryReconciliation, worldTransactions } from ${JSON.stringify(writerModuleUrl)};
      import { originalId } from ${JSON.stringify('file://' + originalIdUrl)};
      const world = ${JSON.stringify(world)};
      const db = openWorldDatabase({ path: ${JSON.stringify(dbPath)}, world, testSkipFullfsync: true });
      const caller = { source: ${JSON.stringify(host)}, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
      const p = db.prepare('SELECT * FROM memory_pending_sources').get();
      const m = JSON.parse(String(db.prepare("SELECT value_json FROM current_rows WHERE domain='conversations.message' AND id=?").get(p.message_id).value_json));
      const recId = originalId({ holder: ${JSON.stringify(host)}, sourceId: m.messageId });
      const w = worldTransactions(db, world, undefined, { now: () => 6000 });
      w.commit({ protocolMajor: 1, target: world, method: 'memory.reconcilePending', commandId: 'c-rec-p2', params: {} }, caller, (tx) => {
        const res = applyPendingMemoryReconciliation(db, world, tx, [{
          pendingId: p.pending_id, category: p.category,
          createdCommitSequence: p.created_commit_sequence, createdOrdinal: p.created_ordinal,
          conversationId: p.conversation_id, roleId: p.role_id, occurredAtMs: 5001,
          record: {
            holder: ${JSON.stringify(host)}, sourceId: m.messageId, recordId: recId, kind: 'message',
            scope: 'world', worldId: world.worldId, role: ${JSON.stringify(roleA)}, author: m.sender,
            commandId: m.commandId, occurredAtMs: 5001, body: m.body, conversationId: m.conversationId,
          },
          relations: [],
          message: {
            messageId: m.messageId, authorKind: m.sender.kind, authorSubjectId: m.sender.subjectId,
            scope: 'world', worldId: world.worldId, commandId: m.commandId, memberVersion: m.memberVersion,
          },
        }]);
        if (res.failed.length) throw new Error(JSON.stringify(res.failed));
        return { status: 'applied', commandId: 'c-rec-p2', result: {}, commitSequence: tx.commitSequence };
      });
      db.close();
    `], { encoding: 'utf8' });
    expect(child2.status, child2.stderr).toBe(0);

    // Worker reader incremental read after afterSeq immediately surfaces reconciled msg-pend!
    const snapAfter = await reader.request({
      mailbox: { roleId: roleA.roleId, conversationId: 'chat', after: { commitSequence: afterSeq, atCommitEnd: true } },
    });
    expect(snapAfter.conversationUpdate?.entries.map(e => e.value.messageId)).toEqual(['msg-pend']);

    readDb = new DatabaseSync(dbPath, { readOnly: true });
    expect(readGroupMailbox(readDb, ownerViewer, { role: roleA, conversationId: 'chat' }).entries.map(e => e.value.messageId))
      .toContain('msg-pend');
    expect(readMailOriginal(readDb, ownerViewer, originalId({ holder: host, sourceId: 'msg-pend' }))?.body).toBe('pend body');
  } finally {
    if (readDb?.isOpen) readDb.close();
    if (reader) await reader.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 25000);
