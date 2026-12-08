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
  const mailMessages = db.prepare(`SELECT mm.commit_sequence, mm.ordinal, mm.message_id AS id, mm.occurred_at_ms AS occurred
    FROM memory_message_map mm
    WHERE mm.conversation_id = ?
    ORDER BY mm.commit_sequence DESC, mm.ordinal DESC, mm.message_id DESC`);
  const blindMessages = db.prepare(`SELECT b.created_commit_sequence AS commit_sequence, b.created_ordinal AS ordinal,
      b.reply_id AS id, b.author_json AS author, b.collector_json AS collector, b.occurred_at_ms AS occurred
    FROM memory_blind_originals b
    WHERE b.conversation_id = ?
    ORDER BY b.created_commit_sequence DESC, b.created_ordinal DESC, b.reply_id DESC`);

  function snapshot(row: { id?: unknown; version?: unknown; value_json?: unknown }) {
    const value = JSON.parse(String(row.value_json)) as Pick<ConversationSummary, 'kind' | 'members' | 'collector'>;
    return { ...value, conversationId: String(row.id), memberVersion: Number(row.version) };
  }

  type MailCursorRow = { commit_sequence: number; ordinal: number; id: string; occurred: unknown };
  type BlindCursorRow = {
    commit_sequence: number; ordinal: number; id: string; author: unknown; collector: unknown; occurred: unknown;
  };

  function comesBeforeDesc(
    a: { commit_sequence: number; ordinal: number; id: string },
    b: { commit_sequence: number; ordinal: number; id: string },
  ): boolean {
    const dSeq = Number(b.commit_sequence) - Number(a.commit_sequence);
    if (dSeq !== 0) return dSeq < 0;
    const dOrd = Number(b.ordinal) - Number(a.ordinal);
    if (dOrd !== 0) return dOrd < 0;
    return String(a.id) >= String(b.id);
  }

  function lastMessageAt(conversationId: string) {
    const mailIter = (mailMessages.iterate(conversationId) as Iterable<MailCursorRow>)[Symbol.iterator]();
    const blindIter = (blindMessages.iterate(conversationId) as Iterable<BlindCursorRow>)[Symbol.iterator]();
    try {
      let nextMail = mailIter.next();
      let nextBlind = blindIter.next();
      while (!nextMail.done || !nextBlind.done) {
        const pickMail = nextBlind.done || (!nextMail.done && comesBeforeDesc(nextMail.value, nextBlind.value));
        if (pickMail) {
          const item = nextMail.value;
          nextMail = mailIter.next();
          if (visibility.mail(String(item.id))) {
            return typeof item.occurred === 'number' ? item.occurred : undefined;
          }
        } else {
          const item = nextBlind.value;
          nextBlind = blindIter.next();
          if (visibility.blindReply({
            author: JSON.parse(String(item.author)),
            collector: JSON.parse(String(item.collector)),
          })) {
            return typeof item.occurred === 'number' ? item.occurred : undefined;
          }
        }
      }
      return null;
    } finally {
      mailIter.return?.();
      blindIter.return?.();
    }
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
