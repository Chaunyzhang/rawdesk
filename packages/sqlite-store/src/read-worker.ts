import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import { parentPort, workerData } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { mailWakesRole as wakesRole } from './group-read.js';
import type { ConversationViewer } from '@rawdesk/conversations/visibility';
import type { CompanyAddress } from '@rawdesk/contracts/base';
import type { ArtifactVersionRef, Assignment, Delivery } from '@rawdesk/contracts/work';
import { openRoleActivityRead } from './role-activity-read.js';
import type { DeliveryLookup } from '@rawdesk/contracts/intervention';
import type { ActivityEvent, Message, RoleAddress } from '@rawdesk/contracts/base';
import type { RowRef, VersionedRow } from '@rawdesk/command-runtime/ports';
import { serveCompanyThread, startCompanyThread, verifyCompany, watermark, type CompanyDatabase } from './company-db.js';

interface MailboxRead {
  roleId: string;
  conversationId?: string;
  after: number;
}

type DeliveryRead = { role: RoleAddress; lookup: DeliveryLookup };

type ArtifactRead = { company: CompanyAddress; ref: ArtifactVersionRef; viewer: ConversationViewer; tokenDigest: string | undefined };
export type CompanyRead = { artifact: ArtifactRead } | { mailbox: MailboxRead } | { deliveryStatus: DeliveryRead } | {
  domains?: readonly string[];
  eventsAfter?: number;
};

export interface CompanySnapshot {
  watermark: number;
  rows: { ref: RowRef; row: VersionedRow; commitSequence: number }[];
  events: ActivityEvent[];
}

export function startCompanyReader(options: CompanyDatabase) {
  const readerOptions = { ...options, rawdeskReader: true };
  return startCompanyThread<CompanyRead, CompanySnapshot>(new URL('./read-worker.js', import.meta.url), readerOptions);
}

function snapshotRow(row: Record<string, SQLOutputValue>): CompanySnapshot['rows'][number] {
  return {
    ref: { domain: String(row.domain), id: String(row.id) },
    row: { version: Number(row.version), value: JSON.parse(String(row.value_json)) },
    commitSequence: Number(row.commit_sequence),
  };
}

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

function prepareMailboxReader(db: DatabaseSync) {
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
    return rowsByKey.all(JSON.stringify(rowIds)).map(snapshotRow);
  };
}

export { mailWakesRole as wakesRole } from './group-read.js';

function deliveryStatusRows(db: DatabaseSync, { role, lookup }: DeliveryRead): CompanySnapshot['rows'] {
  const filter = lookup.commandId === undefined ? "m.value_json ->> '$.conversationId'" : "m.value_json ->> '$.commandId'";
  const letters = db.prepare(`SELECT m.*, d.value_json ->> '$.status' AS delivery_status,
      e.rowid AS evidence, c.rowid AS correction, a.id AS dispatch_id, a.value_json ->> '$.offeredTo.roleId' AS offered_to
    FROM current_rows m JOIN current_rows d ON d.domain='conversations.delivery' AND d.id=json_array(m.id, ?)
    LEFT JOIN current_rows e ON e.domain='conversations.roundDelivery' AND e.id=d.id
    LEFT JOIN current_rows c ON c.domain='conversations.correction' AND c.id=m.id AND c.value_json ->> '$.message.role.roleId'=?
    LEFT JOIN current_rows a ON a.domain='assignments.assignment' AND a.id=m.value_json ->> '$.causeId'
      AND a.value_json ->> '$.origin.messageId'=m.id
    WHERE m.domain='conversations.message' AND ${filter}=? ORDER BY m.commit_sequence, m.id`);
  const byRowId = db.prepare('SELECT * FROM current_rows WHERE rowid=?');
  const rows: CompanySnapshot['rows'] = [];
  for (const row of letters.iterate(role.roleId, role.roleId, lookup.commandId ?? lookup.conversationId!)) {
    const mail: Message = JSON.parse(String(row.value_json));
    if (!mail.recipients.some(recipient => isDeepStrictEqual(role, recipient))) continue;
    if (row.evidence != null) {
      rows.push(snapshotRow(byRowId.get(row.evidence)!));
    } else if (row.delivery_status === 'pending' && (row.dispatch_id == null || row.offered_to === role.roleId) &&
        wakesRole(db, role, mail)) {
      rows.push(snapshotRow(row));
    }
    if (row.correction != null) rows.push(snapshotRow(byRowId.get(row.correction)!));
  }
  return rows;
}

export function snapshotReader(db: DatabaseSync) {
  const rows = db.prepare(`SELECT domain, id, version, value_json, commit_sequence FROM current_rows
    WHERE domain IN (SELECT value FROM json_each(?)) ORDER BY commit_sequence, domain, id`);
  const events = db.prepare('SELECT event_json FROM events WHERE commit_sequence > ? ORDER BY commit_sequence, rowid');
  const mailbox = prepareMailboxReader(db);
  return (query: CompanyRead): CompanySnapshot => {
    db.exec('BEGIN');
    try {
      const snapshot: CompanySnapshot = { watermark: watermark(db), rows: [], events: [] };
      if ('artifact' in query) {
        const { ref, company, viewer, tokenDigest } = query.artifact;
        const get = db.prepare('SELECT * FROM current_rows WHERE domain=? AND id=?');
        const id = JSON.stringify([ref.holder.deviceId, ref.holder.instanceId, ref.artifactId, ref.version]);
        const version = get.get('artifacts.version', id);
        if (version) {
          const entry = snapshotRow(version);
          snapshot.rows.push(entry);
          const assignmentId = String(entry.row.value.assignmentId);
          const job = get.get('assignments.assignment', assignmentId);
          if (job) {
            const item = snapshotRow(job);
            snapshot.rows.push(item);
            if (tokenDigest) {
              const reader = openRoleActivityRead(db, { company, assignmentId }, viewer);
              const assignment = item.row.value as Assignment<'wire'>;
              const deliveries = db.prepare(`SELECT value_json FROM current_rows WHERE domain='assignments.delivery'
                AND value_json->>'$.assignmentId'=? AND EXISTS (SELECT 1 FROM json_each(value_json,'$.artifacts')
                WHERE value->>'$.artifactId'=? AND value->>'$.version'=?)`).all(assignmentId, ref.artifactId, ref.version);
              const visible = reader.canReadId(id) && reader.canReadId(ref.artifactId) && reader.canReadId(assignmentId) &&
                reader.mailIsVisible(assignment.origin.messageId) && deliveries.every(row => {
                  const delivery = JSON.parse(String(row.value_json)) as Delivery;
                  return !delivery.artifacts.some(artifact => isDeepStrictEqual(artifact, ref)) ||
                    reader.canReadId(delivery.deliveryId) && reader.mailIsVisible(delivery.mail.messageId);
                });
              const token = visible && get.get('session.token', tokenDigest);
              if (token) snapshot.rows.push(snapshotRow(token));
            }
          }
        }
      } else if ('mailbox' in query) {
        snapshot.rows = mailbox(query.mailbox);
      } else if ('deliveryStatus' in query) {
        snapshot.rows = deliveryStatusRows(db, query.deliveryStatus);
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
  const options: CompanyDatabase = workerData;
  const db = new DatabaseSync(options.path, { readOnly: true });
  verifyCompany(db, options.company);
  serveCompanyThread(snapshotReader(db), () => db.close());
}
