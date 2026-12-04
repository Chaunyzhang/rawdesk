import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appendEvent, previousActionHandlers, previousEventKinds, readPrevious } from './previous-reader.ts';
import { readCurrent, writeCurrent } from './current-reader.ts';

function eventAt(db, kind) {
  const state = db.prepare('SELECT device_id, instance_id, company_id, commit_sequence FROM company_state').get();
  return {
    eventId: randomUUID(), kind, commandId: randomUUID(), commitSequence: state.commit_sequence + 1,
    target: { deviceId: state.device_id, instanceId: state.instance_id, companyId: state.company_id }, data: {},
  };
}

// Byte comparisons include fields outside the old typed envelope and whitespace in the payload.
export function addFormatSample(db) {
  const event = { ...eventAt(db, 'compat.future.event'), buildEvidence: { digest: 'a'.repeat(64) } };
  const action = { actionId: randomUUID(), rawPayload: '{ "futureField": [42, "保留原样"] }' };
  writeCurrent(db, event, action);
  return { event, action };
}

export function verifyFormatSample(db, { event, action }) {
  const current = readCurrent(db, event.eventId, action.actionId);
  assert.deepEqual(current.event, event);
  assert.equal(current.rawEvent, JSON.stringify(event));
  assert.equal(current.actionKind, 'next.publish');
  assert.equal(current.rawPayload, action.rawPayload);
  return current.versions;
}

export function verifyReaders(directory, migrationDirectory, { viewStoredEvent, resolvePendingAction }) {
  const path = join(directory, 'format.sqlite');
  const migrate = (db, file) => db.exec(readFileSync(join(migrationDirectory, file), 'utf8'));
  let db = new DatabaseSync(path);
  migrate(db, '001-company.sql');
  db.exec("INSERT INTO company_state(singleton, device_id, instance_id, company_id) VALUES(1, 'mac', 'test', 'company')");
  migrate(db, '002-round.sql');
  migrate(db, '003-work.sql');
  const original = eventAt(db, 'conversation.sent');
  appendEvent(db, original);
  migrate(db, '004-update.sql');
  const sample = addFormatSample(db);
  db.close();

  db = new DatabaseSync(path);
  const old = readPrevious(db, sample.event.eventId, sample.action.actionId);
  const eventView = viewStoredEvent(old.event, previousEventKinds);
  assert.equal(eventView.state, 'unknown');
  assert.deepEqual(eventView.event, sample.event);
  const pending = resolvePendingAction(old.action, previousActionHandlers);
  assert.equal(pending.state, 'awaitingNewerVersionOrReview');
  assert.equal(pending.action.rawPayload, sample.action.rawPayload);
  assert.ok(!('handler' in pending));
  const reply = eventAt(db, 'conversation.sent');
  appendEvent(db, reply);
  db.close();

  db = new DatabaseSync(path, { readOnly: true });
  try {
    const versions = verifyFormatSample(db, sample);
    assert.deepEqual(versions, { schemaVersion: 4, minimumEngineVersion: 1 });
    const get = db.prepare('SELECT event_json FROM events WHERE event_id = ?');
    for (const event of [original, reply]) assert.deepEqual(JSON.parse(get.get(event.eventId).event_json), event);
    return versions;
  } finally {
    db.close();
  }
}
