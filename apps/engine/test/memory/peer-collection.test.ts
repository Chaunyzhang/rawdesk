import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WorldAddress, Message } from '@rawdesk/contracts/base';
import { originalId } from '@rawdesk/memory/originals';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { applyPendingCollection, readPendingChanges, readPendingWatermark, resolvePendingChange } from '../../src/memory/consume-final.js';
import { mailEvidence } from '../../src/memory/mail-evidence.js';
import { A, B, editor, proofWorld } from '../support/attachments-world.js';

it.each(['incoming', 'owner-outgoing', 'empty-incoming', 'empty-owner-outgoing'] as const)('publishes or omits %s cross-world mail without fabricating role', async direction => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-9-memory-'));
  let holder: ReturnType<typeof proofWorld> | undefined;
  try {
    holder = proofWorld(root, A);
    const workspace = holder.workspace;
    const other: WorldAddress = B;
    const incoming = direction.endsWith('incoming');
    const sequence = holder.commit('fixture.mail', tx => {
      const mail: Message = { conversationId: 'thread', messageId: 'letter', commandId: 'command', body: '正文',
        scope: 'world', worldId: A.worldId, memberVersion: 1, commitSequence: tx.commitSequence,
        sender: { ...(incoming ? other : A), kind: incoming ? 'role' : 'owner', subjectId: incoming ? 'foreign-role' : 'owner' },
        recipients: direction.includes('empty-') ? [] : [editor(incoming ? A : other)], workspace };
      tx.apply({ rows: [{ ref: { domain: 'conversations.message', id: mail.messageId }, expectedVersion: 0,
        next: { version: 1, value: mail } }] });
      return tx.commitSequence;
    });
    const row = holder.db.prepare("SELECT value_json FROM current_rows WHERE domain='memory.original'").get() as { value_json: string } | undefined;
    const original = row ? JSON.parse(row.value_json) : undefined;
    if (direction === 'incoming') {
      expect(original).toMatchObject({ role: editor(A), author: { ...B, subjectId: 'foreign-role' },
        recordId: originalId({ holder: editor(A), sourceId: 'letter' }) });
    } else if (direction === 'empty-incoming') {
      expect(original).toMatchObject({ worldId: A.worldId, author: { ...B, subjectId: 'foreign-role' },
        recordId: originalId({ holder: A, sourceId: 'letter' }) });
      expect(original).not.toHaveProperty('role');
    } else {
      // Zero-local-role owner mail publishes as a world-owned original without fabricating a 'raw' role.
      expect(original).toMatchObject({ worldId: A.worldId, author: { ...A, kind: 'owner', subjectId: 'owner' },
        recordId: originalId({ holder: A, sourceId: 'letter' }) });
      expect(original).not.toHaveProperty('role');
    }
    expect(readPendingChanges(holder.db)).toEqual([]);
    expect(readPendingWatermark(holder.db)).toBe(sequence);
  } finally {
    try { await holder?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});

it('reconciles pending empty-incoming cross-world mail and zero-recipient approval notice mail through production consume-final', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rawdesk-s3-9-reconcile-'));
  let holder: ReturnType<typeof proofWorld> | undefined;
  try {
    holder = proofWorld(root, A);
    await holder.collection.close();
    const db = holder.db;
    const workspace = holder.workspace;
    const caller = holder.owner;
    const unexpected = () => { throw new Error('Unexpected source'); };
    const evidence: Parameters<typeof resolvePendingChange>[2] = {
      mail: mailEvidence(db, A.worldId), event: () => [], round: unexpected, owner: unexpected, approval: unexpected,
    };

    // Seed an action for zero-recipient approval notification mail.
    const notifRound = { role: editor(A), sessionId: 's-n', occupancyGeneration: 1, roundId: 'r-n', attemptId: 'att-notif' };
    holder.commit('fixture.act', tx => {
      tx.apply({
        rows: [{
          ref: { domain: 'approvals.action', id: 'act-notif' }, expectedVersion: 0,
          next: {
            version: 1,
            value: {
              binding: {
                actionId: 'act-notif', scope: 'world', worldId: A.worldId, execution: { deviceId: A.deviceId, instanceId: A.instanceId },
                operation: 'git.push', target: {}, parameterDigest: 'a'.repeat(64), expiresAtMs: 999999,
                originalAction: { holder: { deviceId: A.deviceId, instanceId: A.instanceId }, sourceId: 'src-act', round: notifRound, settingsVersion: 'v-notif' },
                mailbox: { role: editor(A), conversationId: 'appr-conv', messageId: 'notif-pend' },
                request: { kind: 'session', connectionId: 'c-n', requestId: 'req-n' },
              },
            },
          },
        }],
      });
    });

    // Inject SAVEPOINT faults for both empty-incoming foreign mail and zero-recipient approval notice mail.
    let fail = true;
    const faulty = worldTransactions(db, A, undefined, {
      now: () => 5000,
      onMemoryStage() {
        if (fail) {
          fail = false;
          throw new Error('injected memory_pub fault');
        }
      },
    });
    const sendPending = (msg: Message, cmdId: string) => {
      fail = true;
      faulty.commit({ protocolMajor: 1, target: A, method: 'conversation.send', commandId: cmdId, params: {} }, caller, tx => {
        tx.apply({ rows: [{ ref: { domain: 'conversations.message', id: msg.messageId }, expectedVersion: 0, next: { version: 1, value: { ...msg, commitSequence: tx.commitSequence } } }] });
        return { status: 'received', commandId: cmdId, result: {}, commitSequence: tx.commitSequence };
      });
    };

    const foreignSender = { ...B, kind: 'role' as const, subjectId: 'foreign-role' };
    sendPending({
      conversationId: 'foreign-thread', messageId: 'empty-pend', commandId: 'cmd-empty-pend',
      body: 'foreign zero-local body', scope: 'world', worldId: A.worldId, memberVersion: 1, commitSequence: 0,
      sender: foreignSender, recipients: [], workspace,
    }, 'cmd-empty-pend');
    sendPending({
      conversationId: 'appr-conv', messageId: 'notif-pend', commandId: 'cmd-notif-pend',
      body: 'approval notice body', scope: 'world', worldId: A.worldId, memberVersion: 1, commitSequence: 0,
      sender: { ...A, kind: 'owner', subjectId: 'owner' }, recipients: [], causeKind: 'action', causeId: 'act-notif', workspace,
    }, 'cmd-notif-pend');

    const pending = readPendingChanges(db);
    expect(pending.map(p => p.message_id)).toEqual(['empty-pend', 'notif-pend']);
    expect(pending[1]).toMatchObject({
      role_id: 'editor', attempt_id: 'att-notif',
      holder_device_id: A.deviceId, holder_instance_id: A.instanceId,
    });

    const entries = pending.map(ch => resolvePendingChange(db, ch, evidence));
    const safeWriter = worldTransactions(db, A, undefined, { now: () => 6000 });
    const recRcpt = safeWriter.commit({ protocolMajor: 1, target: A, method: 'memory.reconcilePending', commandId: 'cmd-rec', params: {} }, caller, tx => ({
      status: 'applied', commandId: 'cmd-rec', result: applyPendingCollection(db, A, tx, entries), commitSequence: tx.commitSequence,
    }));
    expect('result' in recRcpt ? recRcpt.result : undefined).toEqual({
      publishedIds: [JSON.stringify(['message', 'empty-pend']), JSON.stringify(['message', 'notif-pend'])],
      failed: [],
    });

    const emptyOrig = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='memory.original' AND id=?")
      .get(originalId({ holder: A, sourceId: 'empty-pend' })) as { value_json: string }).value_json));
    expect(emptyOrig).toMatchObject({
      holder: { deviceId: A.deviceId, instanceId: A.instanceId }, worldId: A.worldId, author: foreignSender, body: 'foreign zero-local body',
    });
    expect(emptyOrig).not.toHaveProperty('role');

    const notifOrig = JSON.parse(String((db.prepare("SELECT value_json FROM current_rows WHERE domain='memory.original' AND id=?")
      .get(originalId({ holder: editor(A), sourceId: 'notif-pend' })) as { value_json: string }).value_json));
    expect(notifOrig).toMatchObject({
      holder: { deviceId: A.deviceId, instanceId: A.instanceId }, role: editor(A),
      round: notifRound, settingsVersion: 'v-notif', body: 'approval notice body',
    });
    expect(db.prepare("SELECT role_id FROM memory_entry_roles WHERE category='message' AND entry_key='notif-pend'").all())
      .toEqual([{ role_id: 'editor' }]);
    expect(readPendingChanges(db)).toEqual([]);
  } finally {
    try { await holder?.close(); } finally { rmSync(root, { recursive: true, force: true }); }
  }
});
