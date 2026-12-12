import type { DatabaseSync } from 'node:sqlite';
import { finishQuestion } from '@rawdesk/command-runtime/inbox-commands';
import type { RowRef, VersionedRow, WriteTransaction } from '@rawdesk/command-runtime/ports';

export function settleAsks(db: DatabaseSync, tx: WriteTransaction, changes: Iterable<{ ref: RowRef; next: VersionedRow }>) {
  const answered = new Set<string>();
  const assignments = new Set<string>();
  const archived = new Set<string>();
  const ended = new Map<string, boolean>();
  for (const { ref, next } of changes) {
    if (ref.domain === 'occupancy.attempt' && !next.value.terminalSourceId &&
        (next.value.state === 'released' || next.value.state === 'terminated')) ended.set(ref.id, true);
    if (ref.domain === 'execution.report') {
      const fact = next.value.fact as { kind: string; state: string; target: { round: { attemptId: string } } };
      if (fact?.kind === 'driver.terminal') ended.set(fact.target.round.attemptId, fact.state !== 'completed');
    }
    if (ref.domain === 'conversations.thread') answered.add(String(next.value.replyToMessageId));
    if (ref.domain === 'assignments.delivery' || (ref.domain === 'assignments.state' && next.value.status === 'withdrawn'))
      assignments.add(String(next.value.assignmentId));
    if (ref.domain === 'organization.role' || ref.domain === 'organization.worker') {
      const seat = next.value.organization as { archived?: boolean } | undefined;
      if (next.value.archived || seat?.archived) archived.add(ref.id);
    }
  }
  const settled = new Set<string>();
  if (ended.size || archived.size) {
    for (const row of db.prepare(`SELECT id, value_json ->> '$.roleId' AS role, value_json ->> '$.attemptId' AS attempt
        FROM current_rows WHERE domain='owner-inbox.pendingQuestion'`).all()) {
      const stop = archived.has(String(row.role)) || (typeof row.attempt === 'string' ? ended.get(row.attempt) : undefined);
      if (stop !== undefined) tx.apply(finishQuestion(tx, String(row.id), stop));
    }
  }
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
