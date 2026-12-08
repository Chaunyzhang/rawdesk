import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { ConversationEntry, ConversationSnapshot, ConversationUpdate, Message, RecipientReceipt } from '@rawdesk/contracts/base';
import { originalId } from '@rawdesk/command-runtime/work-ports';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { startWorldReader } from '@rawdesk/sqlite-store/read-worker';
import { world, workspace } from '../task-2/letter.js';

const roleId = '岗"位';
const role = { ...world, roleId };
const peer = { ...world, roleId: 'peer' };
const holder = { deviceId: world.deviceId, instanceId: world.instanceId };

it('reads cursor-paginated mailbox pages and exclusive change updates at the same world watermark', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'mail-read-'));
  const options = { path: join(dir, 'world.sqlite'), world };
  const db = openWorldDatabase(options);
  const reader = startWorldReader(options);
  try {
    const put = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)');
    const putOrig = db.prepare(`INSERT INTO memory_message_map (
      message_id, record_id, holder_device_id, holder_instance_id, source_id, conversation_id,
      sender_json, recipients_json, author_kind, author_subject_id, role_id, scope, scope_id, world_id,
      occurred_at_ms, command_id, member_version, cause_kind, cause_id, reply_conversation_id, reply_id,
      commit_sequence, ordinal
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'world', NULL, ?, ?, ?, 1, NULL, NULL, NULL, NULL, ?, ?)`);
    const putEntry = db.prepare(`INSERT INTO memory_entries (
      category, world_id, entry_key, record_id, conversation_id, attempt_id, role_id, occurred_at_ms,
      created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
      updated_commit_sequence, updated_ordinal
    ) VALUES ('message', ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const putEntryRole = db.prepare(`INSERT INTO memory_entry_roles (
      world_id, role_id, category, entry_key, conversation_id,
      created_commit_sequence, created_ordinal, published_commit_sequence, published_ordinal,
      updated_commit_sequence, updated_ordinal
    ) VALUES (?, ?, 'message', ?, ?, ?, ?, ?, ?, ?, ?)`);
    const putOrdinal = db.prepare(`INSERT INTO memory_fact_ordinals(fact_domain, fact_key, commit_sequence, ordinal)
      VALUES(?,?,?,?) ON CONFLICT(fact_domain, fact_key) DO UPDATE SET commit_sequence=excluded.commit_sequence, ordinal=excluded.ordinal`);

    const expectedVisibleIds = new Map<string | undefined, string[]>();
    const addExpected = (conv: string | undefined, id: string) => {
      const list = expectedVisibleIds.get(conv) ?? [];
      list.push(id);
      expectedVisibleIds.set(conv, list);
    };

    db.exec('BEGIN');
    const seqCount = new Map<number, number>();
    const allocOrd = (seq: number) => {
      const ord = seqCount.get(seq) ?? 0;
      seqCount.set(seq, ord + 1);
      return ord;
    };
    const msgSeqById = new Map<string, number>();

    for (let i = 1; i <= 210; i++) {
      // Several IDs per sequence exercise ordering across page boundaries.
      const seq = Math.ceil(i / 7);
      const ord = allocOrd(seq);
      const messageId = '信/"' + i;
      msgSeqById.set(messageId, seq);
      const conversationId = 'chat/' + (i % 3);
      const recipients = [[role, peer], [peer], [], [role]][i % 4]!;
      const sender = { ...world, kind: i % 4 === 1 || i % 8 === 0 ? 'owner' as const : 'role' as const, subjectId: roleId };
      const message: Message = {
        conversationId, messageId, recipients, scope: 'world', worldId: world.worldId,
        sender, memberVersion: 1, workspace, body: '正文\n' + i, commandId: 'cmd/' + i, commitSequence: seq,
      };
      const recId = originalId({ holder, sourceId: messageId });
      put.run('conversations.message', messageId, JSON.stringify(message), seq);
      put.run('memory.original', recId, JSON.stringify({
        recordId: recId, holder, sourceId: messageId, kind: 'message', scope: 'world', worldId: world.worldId,
        role: sender.kind === 'role' ? role : undefined, author: sender, commandId: message.commandId,
        occurredAtMs: 1000 + i, body: message.body, conversationId,
      }), seq);
      putOrig.run(
        messageId, recId, holder.deviceId, holder.instanceId, messageId, conversationId,
        JSON.stringify(sender), JSON.stringify(recipients), sender.kind, sender.subjectId,
        sender.kind === 'role' ? roleId : null, world.worldId, 1000 + i, message.commandId, seq, ord,
      );
      putEntry.run(world.worldId, messageId, recId, conversationId, sender.kind === 'role' ? roleId : null, 1000 + i, seq, ord, seq, ord, seq, ord);
      putOrdinal.run('conversations.message', messageId, seq, ord);

      const audience = new Set<string>();
      if (sender.kind === 'role') audience.add(sender.subjectId);
      for (const r of recipients) audience.add(r.roleId);
      for (const aRoleId of audience) {
        putEntryRole.run(world.worldId, aRoleId, messageId, conversationId, seq, ord, seq, ord, seq, ord);
      }
      if (audience.has(roleId)) {
        addExpected(undefined, messageId);
        addExpected(conversationId, messageId);
      }

      for (const recipient of recipients) {
        const dId = JSON.stringify([messageId, recipient.roleId]);
        const dOrd = allocOrd(seq);
        const delivery: RecipientReceipt = { messageId, recipient, memberVersion: 1, status: 'pending', commitSequence: seq };
        put.run('conversations.delivery', dId, JSON.stringify(delivery), seq);
        putOrdinal.run('conversations.delivery', dId, seq, dOrd);
      }
    }
    const update = db.prepare(`UPDATE current_rows SET commit_sequence = 31, version = 2,
      value_json = json_set(value_json, '$.status', ?, '$.commitSequence', 31) WHERE domain = 'conversations.delivery' AND id = ?`);
    const u1 = JSON.stringify(['信/"8', peer.roleId]);
    const u2 = JSON.stringify(['信/"4', roleId]);
    update.run('received', u1);
    putOrdinal.run('conversations.delivery', u1, 31, 0);
    update.run('consumed', u2);
    putOrdinal.run('conversations.delivery', u2, 31, 1);
    db.exec('UPDATE world_state SET commit_sequence = 31; COMMIT');

    // Verify snapshot cursor pagination (pageSize=100, DESC fetch reversed ASC inside each page).
    for (const conversationId of [undefined, 'chat/1', 'absent']) {
      const collected: ConversationEntry[] = [];
      let cursor: string | undefined;
      while (true) {
        const res = await reader.request({
          mailbox: { roleId, ...(conversationId !== undefined && { conversationId }), ...(cursor !== undefined && { cursor }) },
        });
        expect(res.watermark).toBe(31);
        const snap = res.conversationSnapshot as ConversationSnapshot;
        expect(snap.position.watermark).toBe(31);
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

    // Verify incremental exclusive subscribe from seq=15, seq=30, seq=31.
    const inc15 = (await reader.request({
      mailbox: { roleId, after: { commitSequence: 15, atCommitEnd: true } },
    })).conversationUpdate as ConversationUpdate;
    expect(inc15.caughtUp).toBe(true);
    const updated15Ids = new Set(inc15.entries.map(e => e.value.messageId));
    const expectedAfter15 = (expectedVisibleIds.get(undefined) ?? []).filter(id =>
      msgSeqById.get(id)! > 15 || id === '信/"8' || id === '信/"4',
    );
    expect(updated15Ids).toEqual(new Set(expectedAfter15));

    const inc30 = (await reader.request({
      mailbox: { roleId, after: { commitSequence: 30, atCommitEnd: true } },
    })).conversationUpdate as ConversationUpdate;
    expect(inc30.caughtUp).toBe(true);
    expect(inc30.entries.map(e => e.value.messageId)).toEqual(['信/"8', '信/"4']);
    expect(inc30.entries.find(e => e.value.messageId === '信/"4')?.deliveries)
      .toEqual(expect.arrayContaining([expect.objectContaining({ status: 'consumed', position: { commitSequence: 31, ordinal: 1 } })]));
    expect(inc30.entries.find(e => e.value.messageId === '信/"8')?.deliveries)
      .toEqual(expect.arrayContaining([expect.objectContaining({ status: 'received', position: { commitSequence: 31, ordinal: 0 } })]));

    const inc31 = (await reader.request({
      mailbox: { roleId, after: { commitSequence: 31, atCommitEnd: true } },
    })).conversationUpdate as ConversationUpdate;
    expect(inc31).toEqual({
      entries: [],
      from: { commitSequence: 31, atCommitEnd: true },
      through: { commitSequence: 31, atCommitEnd: true },
      caughtUp: true,
    });
  } finally {
    await reader.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
