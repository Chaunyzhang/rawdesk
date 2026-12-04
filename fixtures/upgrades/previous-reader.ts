import type { DatabaseSync } from 'node:sqlite';
import type { ActivityEvent } from '@rawdesk/contracts/base';

// The first reader knows the original event envelope and one action kind.
// Its SQL names only columns available before migration 004.
export function readPrevious(db: DatabaseSync, eventId: string, actionId: string) {
  const event = db.prepare('SELECT event_json FROM events WHERE event_id = ?').get(eventId)!;
  const action = db.prepare('SELECT kind, payload_json FROM outbox WHERE action_id = ?').get(actionId)!;
  return {
    event: JSON.parse(String(event.event_json)) as ActivityEvent,
    action: { kind: String(action.kind), rawPayload: String(action.payload_json) },
  };
}

export const previousEventKinds = new Set(['conversation.sent']);
export const previousActionHandlers = new Map([['mail.deliver', 'deliver']]);

export function appendEvent(db: DatabaseSync, event: ActivityEvent) {
  db.prepare('INSERT INTO events(event_id, commit_sequence, event_json) VALUES (?, ?, ?)')
    .run(event.eventId, event.commitSequence, JSON.stringify(event));
  db.prepare('UPDATE company_state SET commit_sequence = ? WHERE singleton = 1').run(event.commitSequence);
}
