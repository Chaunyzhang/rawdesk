import type { DatabaseSync } from 'node:sqlite';
import type { BlindReplyView, WorldAddress } from '@rawdesk/contracts/base';
import type {
  ConversationList, ConversationSummary, ListConversationsParams, MembershipSnapshot,
} from '@rawdesk/contracts/collaboration';
import { watermark } from '@rawdesk/sqlite-store/world-db';

const pageSize = 50;

type Visibility = {
  group(membership: MembershipSnapshot): boolean;
  mail(messageId: string): boolean;
  blindReply(reply: Pick<BlindReplyView, 'author' | 'collector'>): boolean;
};

export function conversationGroups(db: DatabaseSync, world: WorldAddress, visibility: Visibility) {
  const memberships = db.prepare(`SELECT m.id, m.version, m.value_json, opened.value_json ->> '$.createdAtMs' AS created
    FROM current_rows m LEFT JOIN current_rows opened ON opened.domain='conversations.groupCreation' AND opened.id=m.id
    WHERE m.domain='conversations.membership' AND m.value_json ->> '$.kind' IN ('group','blind')
    AND m.id > ? ORDER BY m.id`);
  const byId = db.prepare(`SELECT id, version, value_json FROM current_rows
    WHERE domain='conversations.membership' AND id=? AND value_json ->> '$.kind' IN ('group','blind')`);
  const messages = db.prepare(`SELECT commit_sequence, ord, id, author, collector, occurred FROM (
    SELECT mm.commit_sequence AS commit_sequence, mm.ordinal AS ord, mm.message_id AS id,
      NULL AS author, NULL AS collector, mm.occurred_at_ms AS occurred
    FROM memory_message_map mm
    WHERE mm.conversation_id=?
    UNION ALL
    SELECT b.created_commit_sequence AS commit_sequence, b.created_ordinal AS ord, b.reply_id AS id,
      b.author_json AS author, b.collector_json AS collector, b.occurred_at_ms AS occurred
    FROM memory_blind_originals b
    WHERE b.conversation_id=?
  ) ORDER BY 1 DESC, 2 DESC, 3 DESC`);

  function snapshot(row: { id?: unknown; version?: unknown; value_json?: unknown }) {
    const value = JSON.parse(String(row.value_json)) as Pick<ConversationSummary, 'kind' | 'members' | 'collector'>;
    return { ...value, conversationId: String(row.id), memberVersion: Number(row.version) };
  }

  function lastMessageAt(conversationId: string) {
    for (const { id, author, collector, occurred } of messages.iterate(conversationId, conversationId)) {
      const visible = collector === null ? visibility.mail(String(id))
        : visibility.blindReply({ author: JSON.parse(String(author)), collector: JSON.parse(String(collector)) });
      if (visible) return typeof occurred === 'number' ? occurred : undefined;
    }
    return null;
  }

  return {
    members(conversationId: string): MembershipSnapshot | undefined {
      const row = byId.get(conversationId);
      const group = row && snapshot(row);
      if (group && visibility.group(group)) return group;
    },
    list(params: ListConversationsParams, snapshotId: string): ConversationList | undefined {
      const cursor = params.cursor;
      const after = cursor === undefined ? '' : Buffer.from(cursor, 'base64url').toString('utf8');
      if (cursor !== undefined && (!after || Buffer.from(after).toString('base64url') !== cursor)) return;
      const items: ConversationSummary[] = [];
      let nextCursor: string | undefined;
      for (const row of memberships.iterate(after)) {
        const group = snapshot(row);
        if (!visibility.group(group)) continue;
        if (items.length === pageSize) {
          nextCursor = Buffer.from(items[pageSize - 1]!.conversationId).toString('base64url');
          break;
        }
        const lastMessageAtMs = lastMessageAt(group.conversationId);
        items.push({ ...group, ...(typeof row.created === 'number' && { createdAtMs: row.created }),
          ...(lastMessageAtMs !== undefined && { lastMessageAtMs }) });
      }
      return { items, position: { target: world, filter: params, watermark: watermark(db), connectionGeneration: 1,
        snapshotId, complete: nextCursor === undefined, ...(nextCursor !== undefined && { nextCursor }) } };
    },
  };
}
