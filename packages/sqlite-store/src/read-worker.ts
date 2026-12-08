import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type { ActivityEvent } from '@rawdesk/contracts/base';
import type { RowRef, VersionedRow } from '@rawdesk/command-runtime/ports';
import { prepareMailboxReader, type MailboxRead } from './conversation-page.js';
import { deliveryStatusRows, type DeliveryRead } from './delivery-status.js';
import { readArtifactSnapshot, type ArtifactRead } from './work-source.js';
import { serveWorldThread, startWorldThread, verifyWorld, watermark, type WorldDatabase } from './world-db.js';

export type WorldRead = { artifact: ArtifactRead } | { mailbox: MailboxRead } | { deliveryStatus: DeliveryRead } | {
  domains?: readonly string[];
  eventsAfter?: number;
};

export interface WorldSnapshot {
  watermark: number;
  rows: { ref: RowRef; row: VersionedRow; commitSequence: number }[];
  events: ActivityEvent[];
}

export function startWorldReader(options: WorldDatabase) {
  const readerOptions = { ...options, rawdeskReader: true };
  return startWorldThread<WorldRead, WorldSnapshot>(new URL('./read-worker.js', import.meta.url), readerOptions);
}

function snapshotRow(row: Record<string, SQLOutputValue>): WorldSnapshot['rows'][number] {
  return {
    ref: { domain: String(row.domain), id: String(row.id) },
    row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
    commitSequence: Number(row.commit_sequence),
  };
}

export { mailWakesRole as wakesRole } from './group-read.js';

export function snapshotReader(db: DatabaseSync) {
  const rows = db.prepare(`SELECT domain, id, version, value_json, commit_sequence FROM current_rows
    WHERE domain IN (SELECT value FROM json_each(?)) ORDER BY commit_sequence, domain, id`);
  const events = db.prepare('SELECT event_json FROM events WHERE commit_sequence > ? ORDER BY commit_sequence, rowid');
  const mailbox = prepareMailboxReader(db, snapshotRow);
  const pendingMessageIds = db.prepare(`SELECT DISTINCT message_id FROM memory_pending_sources
    WHERE message_id IS NOT NULL AND category IN ('message','assignment','delivery','correction')`);
  const reconciledMessages = db.prepare(`SELECT m.domain, m.id, m.version, m.value_json,
      max(m.commit_sequence, me.published_commit_sequence) AS commit_sequence
    FROM memory_entries me
    JOIN current_rows m ON m.domain = 'conversations.message' AND m.id = me.entry_key
    WHERE me.category = 'message'
      AND me.published_commit_sequence > $after
      AND m.commit_sequence <= $after
      AND NOT EXISTS (SELECT 1 FROM memory_pending_sources p
        WHERE p.message_id = m.id AND p.category IN ('message','assignment','delivery','correction'))
      AND ($conversation IS NULL OR m.value_json ->> '$.conversationId' = $conversation)
      AND ((m.value_json ->> '$.sender.kind' = 'role' AND m.value_json ->> '$.sender.subjectId' = $role)
        OR EXISTS (SELECT 1 FROM current_rows mine WHERE mine.domain = 'conversations.delivery' AND mine.id = json_array(m.id, $role)))
    ORDER BY me.published_commit_sequence, m.id`);
  const messageDeliveries = db.prepare(`SELECT d.domain, d.id, d.version, d.value_json, d.commit_sequence
    FROM current_rows m CROSS JOIN json_each(m.value_json, '$.recipients') r
    JOIN current_rows d ON d.domain = 'conversations.delivery' AND d.id = json_array(m.id, r.value ->> '$.roleId')
    WHERE m.domain = 'conversations.message' AND m.id = ?
    ORDER BY d.commit_sequence, d.id`);
  return (query: WorldRead): WorldSnapshot => {
    db.exec('BEGIN');
    try {
      const snapshot: WorldSnapshot = { watermark: watermark(db), rows: [], events: [] };
      if ('artifact' in query) {
        snapshot.rows = readArtifactSnapshot(db, query.artifact, snapshotRow);
      } else if ('mailbox' in query) {
        const pending = new Set(Array.from(pendingMessageIds.iterate(), row => String(row.message_id)));
        const base = mailbox(query.mailbox).filter((item) => {
          if (pending.size === 0) return true;
          if (item.ref.domain === 'conversations.message') return !pending.has(item.ref.id);
          if (item.ref.domain === 'conversations.delivery') {
            return !pending.has(String((item.row.value as { messageId: string }).messageId));
          }
          return true;
        });
        if (query.mailbox.after > 0) {
          const seen = new Set(base.map(item => `${item.ref.domain}\0${item.ref.id}`));
          const extra = reconciledMessages.all({
            $after: query.mailbox.after,
            $role: query.mailbox.roleId,
            $conversation: query.mailbox.conversationId ?? null,
          }).map(snapshotRow);
          for (const msg of extra) {
            const key = `${msg.ref.domain}\0${msg.ref.id}`;
            if (!seen.has(key)) {
              seen.add(key);
              base.push(msg);
            }
            for (const delivRow of messageDeliveries.iterate(msg.ref.id)) {
              const deliv = snapshotRow(delivRow);
              const delivKey = `${deliv.ref.domain}\0${deliv.ref.id}`;
              if (!seen.has(delivKey)) {
                seen.add(delivKey);
                base.push(deliv);
              }
            }
          }
        }
        snapshot.rows = base;
      } else if ('deliveryStatus' in query) {
        snapshot.rows = deliveryStatusRows(db, query.deliveryStatus, snapshotRow);
      } else {
        if (query.domains?.length) snapshot.rows = rows.all(JSON.stringify(query.domains)).map(snapshotRow);
        if (query.eventsAfter !== undefined) {
          snapshot.events = events.all(query.eventsAfter).map(row => JSON.parse(String(row.event_json)));
        }
      }
      db.exec('COMMIT');
      return snapshot;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  };
}

if (parentPort && workerData?.rawdeskReader === true) {
  const options: WorldDatabase = workerData;
  const db = new DatabaseSync(options.path, { readOnly: true });
  verifyWorld(db, options.world);
  serveWorldThread(snapshotReader(db), () => db.close());
}
