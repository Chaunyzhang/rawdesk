import type { DatabaseSync } from 'node:sqlite';
import type { WaitCondition, WaitRegistration } from '@rawdesk/contracts/collaboration';
import { watermark } from '@rawdesk/sqlite-store/world-db';

// One index per world writer. Only committed rows populate it. Restarting the writer
// rebuilds it and verifies all pending conditions against the authoritative snapshot.
export function pendingWaitScan(db: DatabaseSync) {
  const pending = db.prepare(`SELECT id,value_json FROM current_rows
    WHERE domain='wakeups.wait' AND value_json->>'$.status'='pending'`);
  const changes = db.prepare(`SELECT id,value_json FROM current_rows
    WHERE domain='wakeups.wait' AND commit_sequence>?`);
  // Without the partial deadline index SQLite may choose every historic wait in the domain.
  const due = db.prepare(`SELECT id FROM current_rows INDEXED BY wakeups_pending_deadlines WHERE domain='wakeups.wait'
    AND value_json->>'$.status'='pending' AND value_json->>'$.nextDueAtMs' IS NOT NULL
    AND value_json->>'$.nextDueAtMs'<=?`);
  const revisions = db.prepare(`SELECT id FROM current_rows WHERE domain IN
    ('assignments.assignment','assignments.state','assignments.lastDelivery') AND commit_sequence>?`);
  const acceptances = db.prepare(`SELECT value_json->>'$.assignmentId' AS id FROM current_rows
    WHERE domain='assignments.todo' AND commit_sequence>? AND value_json->>'$.todoId' GLOB 'accept:*'`);
  const audience = db.prepare(`SELECT 1 FROM current_rows WHERE domain IN
    ('conversations.membership','conversations.revealDelivery','conversations.correction','privacy.grant')
    AND commit_sequence>? LIMIT 1`);
  // Blind originals live outside current_rows. Their command receipt signals a change
  // without exposing a private answer. The role's authorized mailbox supplies the facts.
  const replies = db.prepare(`SELECT 1 FROM current_rows WHERE domain IN
    ('conversations.message','assignments.delivery','assignments.todo') AND commit_sequence>?
    UNION ALL SELECT 1 FROM command_receipts WHERE commit_sequence>?
      AND request_json->>'$.method'='conversation.send' LIMIT 1`);

  const byAssignment = new Map<string, Set<string>>();
  const byWait = new Map<string, Set<string>>();
  const quorums = new Set<string>();
  function update(id: string, wait: WaitRegistration) {
    for (const source of byWait.get(id) ?? []) {
      const set = byAssignment.get(source)!;
      set.delete(id);
      if (!set.size) byAssignment.delete(source);
    }
    quorums.delete(id);
    byWait.delete(id);
    if (wait.status !== 'pending') return;
    const assignments = new Set<string>();
    function index(node: WaitCondition) {
      if (node.kind === 'quorum') quorums.add(id);
      if (node.kind === 'delivery' || node.kind === 'acceptance') assignments.add(node.assignmentId!);
      node.conditions?.forEach(index);
    }
    index(wait.condition);
    if (assignments.size) byWait.set(id, assignments);
    for (const source of assignments) {
      const set = byAssignment.get(source) ?? new Set<string>();
      set.add(id);
      byAssignment.set(source, set);
    }
  }

  let cursor: number | undefined;
  return function scan(now: number, commit: (ids: ReadonlySet<string>) => void) {
    const through = watermark(db);
    const ids = new Set<string>();
    if (cursor === undefined) {
      for (const row of pending.iterate()) {
        update(String(row.id), JSON.parse(String(row.value_json)));
        ids.add(String(row.id));
      }
    } else {
      for (const row of due.iterate(now)) ids.add(String(row.id));
      if (through > cursor) {
        for (const row of changes.iterate(cursor)) update(String(row.id), JSON.parse(String(row.value_json)));
        const visibilityChanged = (byWait.size || quorums.size) && audience.get(cursor);
        if (visibilityChanged) {
          for (const id of byWait.keys()) ids.add(id);
        } else if (byWait.size) {
          for (const query of [revisions, acceptances]) {
            for (const row of query.iterate(cursor))
              for (const id of byAssignment.get(String(row.id)) ?? []) ids.add(id);
          }
        }
        if (quorums.size && (visibilityChanged || replies.get(cursor, cursor)))
          for (const id of quorums) ids.add(id);
      }
    }
    // A thrown/rolled-back scan keeps the earlier cursor for the next pass.
    commit(ids);
    cursor = through;
  };
}
