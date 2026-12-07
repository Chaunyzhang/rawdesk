import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { WorldAddress, Message } from '@rawdesk/contracts/base';
import { originalId } from '@rawdesk/memory/originals';
import { readPendingChanges, readPendingWatermark } from '../../../src/memory/consume-final.js';
import { A, B, editor, proofWorld } from './fixture.js';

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
