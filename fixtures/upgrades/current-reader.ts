import type { DatabaseSync } from 'node:sqlite';
import type { ActivityEvent } from '@rawdesk/contracts/base';
import type { DatabaseCompatibility } from '@rawdesk/contracts/update';
import { appendEvent } from './previous-reader.ts';

export type CurrentEvent = ActivityEvent & { buildEvidence: { digest: string } };

export function writeCurrent(db: DatabaseSync, event: CurrentEvent, action: { actionId: string; rawPayload: string }) {
  db.exec('BEGIN');
  try {
    appendEvent(db, event);
    db.prepare('INSERT INTO outbox(action_id, command_id, kind, payload_json, commit_sequence) VALUES (?, ?, ?, ?, ?)')
      .run(action.actionId, event.commandId, 'next.publish', action.rawPayload, event.commitSequence);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

export function readCurrent(db: DatabaseSync, eventId: string, actionId: string) {
  const event = db.prepare('SELECT event_json FROM events WHERE event_id = ?').get(eventId)!;
  const action = db.prepare('SELECT kind, payload_json FROM outbox WHERE action_id = ?').get(actionId)!;
  const versions: DatabaseCompatibility = {
    schemaVersion: Number(db.prepare('PRAGMA user_version').get()!.user_version),
    minimumEngineVersion: Number(db.prepare('SELECT minimum_engine_version FROM company_state').get()!.minimum_engine_version),
  };
  return { versions, rawEvent: String(event.event_json), event: JSON.parse(String(event.event_json)) as CurrentEvent,
    actionKind: action.kind, rawPayload: String(action.payload_json) };
}
