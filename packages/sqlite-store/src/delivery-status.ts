import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import type { Message, RoleAddress } from '@rawdesk/contracts/base';
import type { Correction, DeliveryLookup, ProcessedMessage } from '@rawdesk/contracts/intervention';
import type { RowRef, VersionedRow } from '@rawdesk/command-runtime/ports';
import { closedDeliveries, mailWakesRole as wakesRole } from './group-read.js';

export type DeliveryRead = { role: RoleAddress; lookup: DeliveryLookup };
export type ClosedDeliveries = { processed: ProcessedMessage[]; corrections: Correction[] };

type SnapshotRow = { ref: RowRef; row: VersionedRow; commitSequence: number };

/**
 * Reads delivery evidence, pending waking mail, and recipient corrections for one role's delivery status lookup.
 */
export function deliveryStatusRows(
  db: DatabaseSync,
  { role, lookup }: DeliveryRead,
  mapRow: (row: Record<string, SQLOutputValue>) => SnapshotRow,
): SnapshotRow[] {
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
  const rows: SnapshotRow[] = [];
  for (const row of letters.iterate(role.roleId, role.roleId, lookup.commandId ?? lookup.conversationId!)) {
    const mail: Message = JSON.parse(String(row.value_json));
    if (!mail.recipients.some(recipient => isDeepStrictEqual(role, recipient))) continue;
    if (row.evidence != null) {
      rows.push(mapRow(byRowId.get(row.evidence)!));
    } else if (row.delivery_status === 'pending' && (row.dispatch_id == null || row.offered_to === role.roleId) &&
        wakesRole(db, role, mail)) {
      rows.push(mapRow(row));
    }
    if (row.correction != null) rows.push(mapRow(byRowId.get(row.correction)!));
  }
  return rows;
}

/**
 * Reads the same lookup's processed letters and corrections whose letters' live rows are gone.
 */
export function closedDeliveryStatus(db: DatabaseSync, { role, lookup }: DeliveryRead): ClosedDeliveries {
  const { processed, corrections } = closedDeliveries(db, role, lookup);
  return { processed: processed.map(item => item.entry), corrections: corrections.map(item => item.entry) };
}
