import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ConversationEntry, ConversationSnapshot, ConversationUpdate, Message, RecipientReceipt } from '@rawdesk/contracts/base';
import { sendMessage, type ConversationMembership } from '@rawdesk/conversations/mailbox';
import { openWorldDatabase, watermark } from '@rawdesk/sqlite-store/world-db';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { world, workspace } from '../task-2/letter.js';

const roleId = '岗"位';
const role = { ...world, roleId };
const peer = { ...world, roleId: 'peer' };
const ownerCaller = { source: world, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };

it('reads cursor-paginated mailbox pages and exclusive change updates at the same world watermark', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-read-'));
  const options = { path: join(dir, 'world.sqlite'), world };
  const db = openWorldDatabase({ ...options, testSkipFullfsync: true });
  const reader = startWorldReader(options);
  try {
    const writer = worldTransactions(db, world);
    const expectedVisibleIds = new Map<string | undefined, string[]>();
    const addExpected = (conv: string | undefined, id: string) => {
      const list = expectedVisibleIds.get(conv) ?? [];
      list.push(id);
      expectedVisibleIds.set(conv, list);
    };
    const msgSeqById = new Map<string, number>();

    writer.commit({ protocolMajor: 1, commandId: 'seed-roles', method: 'fixture.roles', target: world, params: {} }, ownerCaller, tx => {
      tx.apply({
        rows: [
          { ref: { domain: 'organization.world', id: world.worldId }, expectedVersion: 0,
            next: { version: 1, value: { office: workspace, roleIds: [roleId, 'peer'] } } },
          ...[roleId, 'peer'].map(id => ({
            ref: { domain: 'organization.role', id }, expectedVersion: 0,
            next: { version: 1, value: { displayName: id, scope: 'world', worldId: world.worldId } },
          })),
        ],
      });
      return { status: 'applied', commandId: 'seed-roles', result: {}, commitSequence: tx.commitSequence };
    });

    // Write 210 messages in 30 commits (7 per commit) through the real world writer so all memory_* indexes populate via writer.
    for (let batch = 0; batch < 30; batch++) {
      const cmdId = `batch-${batch}`;
      const rcpt = writer.commit({ protocolMajor: 1, commandId: cmdId, method: 'conversation.send', target: world, params: {} }, ownerCaller, tx => {
        for (let k = 1; k <= 7; k++) {
          const i = batch * 7 + k;
          const messageId = '信/"' + i;
          msgSeqById.set(messageId, tx.commitSequence);
          const conversationId = 'chat/' + (i % 3);
          const recipients = [[role, peer], [peer], [], [role]][i % 4]!;
          const sender = { ...world, kind: i % 4 === 1 || i % 8 === 0 ? 'owner' as const : 'role' as const, subjectId: roleId };
          const memRow = tx.readRow({ domain: 'conversations.membership', id: conversationId });
          const sent = sendMessage({
            protocolMajor: 1, commandId: 'cmd/' + i, method: 'conversation.send', target: world,
            params: { conversationId, messageId, body: '正文\n' + i, recipients, workspace },
          }, {
            sender, workspace, commitSequence: tx.commitSequence, hasRole: () => true,
            ...(memRow && { membership: { version: memRow.version, value: memRow.value as ConversationMembership } }),
          });
          tx.apply(sent.changes);
          if (sender.kind === 'role' || recipients.some(r => r.roleId === roleId)) {
            addExpected(undefined, messageId);
            addExpected(conversationId, messageId);
          }
        }
        return { status: 'received', commandId: cmdId, result: {}, commitSequence: tx.commitSequence };
      });
      expect(rcpt.status).toBe('received');
    }
    const byCommitOrdinal = (a: string, b: string) =>
      (msgSeqById.get(a)! - msgSeqById.get(b)!) || (a < b ? -1 : a > b ? 1 : 0);
    for (const list of expectedVisibleIds.values()) list.sort(byCommitOrdinal);

    const u1Id = JSON.stringify(['信/"8', peer.roleId]);
    const u2Id = JSON.stringify(['信/"4', roleId]);
    const midWatermark = msgSeqById.get('信/"105')!;
    const beforeDeliverySeq = watermark(db);
    let deliveryCommitSeq = 0;
    writer.commit({ protocolMajor: 1, commandId: 'update-deliveries', method: 'fixture.deliver', target: world, params: {} }, ownerCaller, tx => {
      deliveryCommitSeq = tx.commitSequence;
      const d1 = tx.readRow({ domain: 'conversations.delivery', id: u1Id })!;
      const d2 = tx.readRow({ domain: 'conversations.delivery', id: u2Id })!;
      tx.apply({
        rows: [
          { ref: { domain: 'conversations.delivery', id: u1Id }, expectedVersion: d1.version,
            next: { version: d1.version + 1, value: { ...(d1.value as RecipientReceipt), status: 'received', commitSequence: tx.commitSequence } } },
          { ref: { domain: 'conversations.delivery', id: u2Id }, expectedVersion: d2.version,
            next: { version: d2.version + 1, value: { ...(d2.value as RecipientReceipt), status: 'consumed', commitSequence: tx.commitSequence } } },
        ],
      });
      return { status: 'applied', commandId: 'update-deliveries', result: {}, commitSequence: tx.commitSequence };
    });

    // Verify snapshot cursor pagination (pageSize=100, DESC fetch reversed ASC inside each page).
    for (const conversationId of [undefined, 'chat/1', 'absent']) {
      const collected: ConversationEntry[] = [];
      let cursor: string | undefined;
      while (true) {
        const res = await reader.request({
          mailbox: { roleId, ...(conversationId !== undefined && { conversationId }), ...(cursor !== undefined && { cursor }) },
        });
        expect(res.watermark).toBe(deliveryCommitSeq);
        const snap = res.conversationSnapshot as ConversationSnapshot;
        expect(snap.position.watermark).toBe(deliveryCommitSeq);
        collected.unshift(...snap.entries);
        if (snap.position.complete) {
          expect(snap.position.nextCursor).toBeUndefined();
          break;
        }
        cursor = snap.position.nextCursor;
        expect(cursor).toBeTruthy();
      }
      expect(collected.map(e => e.value.messageId)).toEqual(expectedVisibleIds.get(conversationId) ?? []);
    }

    // Verify incremental exclusive subscribe across mid-history, just before delivery update, and at latest watermark.
    const incMid = (await reader.request({
      mailbox: { roleId, after: { commitSequence: midWatermark, atCommitEnd: true } },
    })).conversationUpdate as ConversationUpdate;
    expect(incMid.caughtUp).toBe(true);
    const expectedAfterMid = (expectedVisibleIds.get(undefined) ?? []).filter(id =>
      msgSeqById.get(id)! > midWatermark || id === '信/"8' || id === '信/"4',
    );
    expect(new Set(incMid.entries.map(e => e.value.messageId))).toEqual(new Set(expectedAfterMid));

    const incBeforeDel = (await reader.request({
      mailbox: { roleId, after: { commitSequence: beforeDeliverySeq, atCommitEnd: true } },
    })).conversationUpdate as ConversationUpdate;
    expect(incBeforeDel.caughtUp).toBe(true);
    expect(incBeforeDel.entries.map(e => e.value.messageId)).toEqual(['信/"4', '信/"8']);
    expect(incBeforeDel.entries.find(e => e.value.messageId === '信/"4')?.deliveries)
      .toEqual(expect.arrayContaining([expect.objectContaining({ status: 'consumed', position: { commitSequence: deliveryCommitSeq, ordinal: 0 } })]));
    expect(incBeforeDel.entries.find(e => e.value.messageId === '信/"8')?.deliveries)
      .toEqual(expect.arrayContaining([expect.objectContaining({ status: 'received', position: { commitSequence: deliveryCommitSeq, ordinal: 1 } })]));

    const incLatest = (await reader.request({
      mailbox: { roleId, after: { commitSequence: deliveryCommitSeq, atCommitEnd: true } },
    })).conversationUpdate as ConversationUpdate;
    expect(incLatest).toEqual({
      entries: [],
      from: { commitSequence: deliveryCommitSeq, atCommitEnd: true },
      through: { commitSequence: deliveryCommitSeq, atCommitEnd: true },
      caughtUp: true,
    });
  } finally {
    await reader.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
