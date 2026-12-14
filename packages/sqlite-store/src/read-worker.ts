import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import type { ActivityEvent, ConversationSnapshot, ConversationUpdate } from '@rawdesk/contracts/base';
import type { ArtifactVersionRef, ScopedArtifactRef } from '@rawdesk/contracts/work';
import type { RowRef, VersionedRow } from '@rawdesk/command-runtime/ports';
import { prepareMailboxReader, type MailboxRead } from './conversation-page.js';
import { deliveredAsset, readArtifactSnapshot, type ArtifactRead } from './work-source.js';
import { serveWorldThread, startWorldThread, verifyWorld, watermark, type WorldDatabase } from './world-db.js';

export type WorldRead = { head: true } | { artifact: ArtifactRead } | { deliveryVersion: ArtifactVersionRef } | { mailbox: MailboxRead } | {
  domains?: readonly string[];
  eventsAfter?: number;
};

export interface WorldSnapshot {
  installed?: boolean;
  watermark: number;
  rows: { ref: RowRef; row: VersionedRow; commitSequence: number }[];
  events: ActivityEvent[];
  deliveryAsset?: ScopedArtifactRef;
  conversationSnapshot?: ConversationSnapshot;
  conversationUpdate?: ConversationUpdate;
}

export function startWorldReader(options: WorldDatabase) {
  const readerOptions = { ...options, rawdeskReader: true };
  return startWorldThread<WorldRead, WorldSnapshot>(new URL('./read-worker.js', import.meta.url), readerOptions);
}

export function snapshotRow(row: Record<string, SQLOutputValue>): WorldSnapshot['rows'][number] {
  return {
    ref: { domain: String(row.domain), id: String(row.id) },
    row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
    commitSequence: Number(row.commit_sequence),
  };
}

export { mailWakesRole as wakesRole } from './group-read.js';

// Events written before versions and times read as version 1 with every time unknown.
export function readStoredEvent<T extends { eventVersion?: number; times?: unknown }>(event: T) {
  return { ...event, eventVersion: event.eventVersion ?? 1,
    times: event.times ?? { vendorAtMs: 'unknown', hostReceivedAtMs: 'unknown', committedAtMs: 'unknown' } };
}

export function snapshotReader(db: DatabaseSync) {
  const rows = db.prepare(`SELECT domain, id, version, value_json, commit_sequence FROM current_rows
    WHERE domain IN (SELECT value FROM json_each(?)) ORDER BY commit_sequence, domain, id`);
  const events = db.prepare('SELECT event_json FROM events WHERE commit_sequence > ? ORDER BY commit_sequence, rowid');
  const head = db.prepare(`SELECT commit_sequence, EXISTS(SELECT 1 FROM current_rows
    WHERE domain='organization.world' AND id=world_state.world_id) AS installed FROM world_state WHERE singleton=1`);
  const mailbox = prepareMailboxReader(db);
  return (query: WorldRead): WorldSnapshot => {
    if ('head' in query) {
      const state = head.get()!;
      return { watermark: Number(state.commit_sequence), installed: !!state.installed, rows: [], events: [] };
    }
    db.exec('BEGIN');
    try {
      const snapshot: WorldSnapshot = { watermark: watermark(db), rows: [], events: [] };
      if ('artifact' in query) {
        snapshot.rows = readArtifactSnapshot(db, query.artifact, snapshotRow);
      } else if ('deliveryVersion' in query) {
        const asset = deliveredAsset(db, query.deliveryVersion);
        if (asset) snapshot.deliveryAsset = asset;
      } else if ('mailbox' in query) {
        const result = mailbox(query.mailbox);
        if (result.snapshot) snapshot.conversationSnapshot = result.snapshot;
        if (result.update) snapshot.conversationUpdate = result.update;
      } else {
        if (query.domains?.length) snapshot.rows = rows.all(JSON.stringify(query.domains)).map(snapshotRow);
        if (query.eventsAfter !== undefined) {
          snapshot.events = events.all(query.eventsAfter).map(row => readStoredEvent(JSON.parse(String(row.event_json))));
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
  const read = snapshotReader(db);
  serveWorldThread<WorldRead, WorldSnapshot>(
    query => {
      try {
        return read(query);
      } catch (reason) {
        const err = reason as { code?: unknown; location?: unknown; retry?: unknown };
        if (typeof err?.code === 'string' && typeof err.location === 'string' && typeof err.retry === 'string') {
          throw { error: { code: err.code, location: err.location, retry: err.retry } };
        }
        throw reason;
      }
    },
    () => db.close(),
  );
}
