import type { DatabaseSync } from 'node:sqlite';
import type { RowRef, VersionedRow, WriteTransaction } from '@rawdesk/command-runtime/ports';

export function settleAsks(db: DatabaseSync, tx: WriteTransaction, changes: Iterable<{ ref: RowRef; next: VersionedRow }>) {
  const answered = new Set<string>();
  const assignments = new Set<string>();
  const archived = new Set<string>();
  for (const { ref, next } of changes) {
    if (ref.domain === 'conversations.thread') answered.add(String(next.value.replyToMessageId));
    if (ref.domain === 'assignments.delivery' || (ref.domain === 'assignments.state' && next.value.status === 'withdrawn'))
      assignments.add(String(next.value.assignmentId));
    if (ref.domain === 'organization.role' || ref.domain === 'organization.worker') {
      const seat = next.value.organization as { archived?: boolean } | undefined;
      if (next.value.archived || seat?.archived) archived.add(ref.id);
    }
  }
  const settled = new Set<string>();
  if (assignments.size || archived.size) {
    for (const row of db.prepare(`SELECT id, value_json ->> '$.roleId' AS role, value_json ->> '$.assignmentId' AS assignment
        FROM current_rows WHERE domain='conversations.pendingAsk'`).all()) {
      if (archived.has(String(row.role)) || (typeof row.assignment === 'string' && assignments.has(row.assignment))) settled.add(String(row.id));
    }
  }
  for (const id of answered) if (tx.readRow({ domain: 'conversations.pendingAsk', id })) settled.add(id);
  if (settled.size) tx.apply({
    deletes: [...settled].map(id => ({ ref: { domain: 'conversations.pendingAsk', id }, expectedVersion: 1 })),
    rows: [...settled].map(id => ({ ref: { domain: 'conversations.askResult', id }, expectedVersion: 0,
      next: { version: 1, value: { askStatus: answered.has(id) ? 'answered' : 'closed' } } })),
  });
}
