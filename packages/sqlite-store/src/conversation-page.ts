import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import type { RowRef, VersionedRow } from '@rawdesk/command-runtime/ports';

export interface MailboxRead {
  roleId: string;
  conversationId?: string;
  after: number;
}

type SnapshotRow = { ref: RowRef; row: VersionedRow; commitSequence: number };

// The delivery written with each recipient is also its mailbox membership.
// A role can see every receipt on its letters, including another recipient's later update.
const participant = `(m.value_json ->> '$.sender.kind' = 'role' AND m.value_json ->> '$.sender.subjectId' = $role
  OR EXISTS (SELECT 1 FROM current_rows mine WHERE mine.domain = 'conversations.delivery'
    AND mine.id = json_array(m.id, $role)))`;

function mailboxKeys(scoped: boolean, incremental: boolean) {
  const inConversation = scoped ? "AND m.value_json ->> '$.conversationId' = $conversation" : '';
  const letters = scoped ? `
    SELECT m.id FROM current_rows m WHERE m.domain = 'conversations.message'
      ${inConversation} AND m.commit_sequence > $after AND ${participant}` : `
    SELECT id FROM current_rows WHERE domain = 'conversations.message'
      AND value_json ->> '$.sender.kind' = 'role' AND value_json ->> '$.sender.subjectId' = $role
      AND commit_sequence > $after
    UNION
    SELECT m.id FROM current_rows mine CROSS JOIN current_rows m
    WHERE mine.domain = 'conversations.delivery' AND mine.value_json ->> '$.recipient.roleId' = $role
      AND mine.commit_sequence > $after AND m.domain = 'conversations.message'
      AND m.id = mine.value_json ->> '$.messageId' AND m.commit_sequence > $after`;
  return `WITH letters AS MATERIALIZED (${letters})
    SELECT m.rowid AS key, m.commit_sequence AS seq, m.domain AS domain, m.id AS id
    FROM letters CROSS JOIN current_rows m WHERE m.domain = 'conversations.message' AND m.id = letters.id
    UNION ALL
    SELECT d.rowid, d.commit_sequence, d.domain, d.id
    FROM letters CROSS JOIN current_rows m CROSS JOIN json_each(m.value_json, '$.recipients') recipient
    CROSS JOIN current_rows d WHERE m.domain = 'conversations.message' AND m.id = letters.id
      AND d.domain = 'conversations.delivery' AND d.id = json_array(m.id, recipient.value ->> '$.roleId')
      AND d.commit_sequence > $after
    ${incremental ? `UNION ALL
    SELECT d.rowid, d.commit_sequence, d.domain, d.id FROM current_rows d CROSS JOIN current_rows m
    WHERE d.domain = 'conversations.delivery' AND d.version > 1 AND d.commit_sequence > $after
      AND m.domain = 'conversations.message' AND m.id = d.value_json ->> '$.messageId'
      AND m.commit_sequence <= $after ${inConversation} AND ${participant}` : ''}
    ORDER BY seq, domain, id`;
}

/**
 * Prepares SQLite statements for reading either a full mailbox or a single conversation's mailbox rows.
 */
export function prepareMailboxReader(db: DatabaseSync, mapRow: (row: Record<string, SQLOutputValue>) => SnapshotRow) {
  const prepare = (scoped: boolean) => ({
    snapshot: db.prepare(mailboxKeys(scoped, false)),
    updates: db.prepare(mailboxKeys(scoped, true)),
  });
  const wholeMailbox = prepare(false);
  const conversation = prepare(true);
  const rowsByKey = db.prepare(`SELECT r.domain, r.id, r.version, r.value_json, r.commit_sequence
    FROM json_each(?) keys CROSS JOIN current_rows r WHERE r.rowid = keys.value ORDER BY keys.key`);
  return ({ roleId, conversationId, after }: MailboxRead) => {
    const queries = conversationId === undefined ? wholeMailbox : conversation;
    const keys = after > 0 ? queries.updates : queries.snapshot;
    const params = { $role: roleId, $after: after,
      ...(conversationId !== undefined && { $conversation: conversationId }) };
    const rowIds = Array.from(keys.iterate(params), row => Number(row.key));
    return rowsByKey.all(JSON.stringify(rowIds)).map(mapRow);
  };
}
