import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appendEvent, readPrevious } from './previous-reader.ts';

const company = { deviceId: 'compat-device', instanceId: 'compat-instance', companyId: 'compat-company' };
const peer = { deviceId: 'compat-peer', instanceId: 'compat-peer-instance', companyId: 'compat-peer-company' };
const role = { ...company, roleId: 'compat-role' };
const mail = { source: company, target: peer, sourceGeneration: 1, commandId: 'stage-3-fixture',
  paramsDigest: 'a'.repeat(64), sourceSequence: 2, sourceCommitSequence: 2, targetCommitSequence: 19 };

export function addPeerAnchor(db, target = company) {
  const commit = Number(db.prepare('SELECT commit_sequence FROM company_state').get().commit_sequence) + 1;
  const record = { ...mail, source: target, sourceCommitSequence: commit };
  const event = { eventId: 'stage-3/anchor', commandId: mail.commandId, kind: 'devices.deliveryChanged',
    target, commitSequence: commit, data: { mail: record } };
  const actionId = 'stage-3/anchor';
  const payload = JSON.stringify({ mail: record });
  db.exec('BEGIN');
  try {
    appendEvent(db, event);
    db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES (?,?,?,?,?)')
      .run('devices.peerOutbox', actionId, 1, JSON.stringify(record), commit);
    db.prepare('INSERT INTO outbox(action_id,command_id,kind,payload_json,commit_sequence) VALUES(?,?,?,?,?)')
      .run(actionId, event.commandId, 'devices.peerMail', payload, commit);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  return { actionId, event, payload };
}

export function verifyPeerAnchor(db, { actionId, event, payload }) {
  assert.deepEqual(readPrevious(db, event.eventId, actionId), { event, action: { kind: 'devices.peerMail', rawPayload: payload } });
  assert.equal(db.prepare('SELECT event_json FROM events WHERE event_id=?').get(event.eventId).event_json, JSON.stringify(event));
  assert.deepEqual({ ...db.prepare('SELECT source_commit_sequence,target_commit_sequence FROM peer_mail_positions WHERE command_key=?')
    .get(actionId) }, { source_commit_sequence: event.commitSequence, target_commit_sequence: 19 });
  assert.equal(db.prepare('SELECT confirmed_through FROM peer_mail_watermarks WHERE domain=? AND last_observed=2 AND stream_id=?')
    .get('devices.peerOutbox', JSON.stringify([event.target.deviceId, event.target.instanceId, event.target.companyId, 1,
      peer.deviceId, peer.instanceId, peer.companyId])).confirmed_through, 0);
}

export function verifyStage3Fixture(directory, migrationDirectory, { openCompanyDatabase }) {
  const path = join(directory, 'stage-3-anchor.sqlite');
  const original = { target: role, commandId: 'stage-2-original', eventId: 'stage-2-original', kind: 'conversation.sent',
    data: { messageId: 'local-original' }, commitSequence: 1 };
  let db = new DatabaseSync(path);
  try {
    const migrations = readdirSync(migrationDirectory);
    for (let version = 1; version <= 12; version++) {
      const file = migrations.find(name => name.startsWith(String(version).padStart(3, '0') + '-'));
      assert.ok(file, 'Missing anchored Stage-2 migration');
      db.exec(readFileSync(join(migrationDirectory, file), 'utf8'));
    }
    db.prepare('INSERT INTO company_state(singleton,device_id,instance_id,company_id) VALUES (1,?,?,?)')
      .run(company.deviceId, company.instanceId, company.companyId);
    appendEvent(db, original);
    db.exec('PRAGMA user_version=12');
  } finally { db.close(); }

  db = openCompanyDatabase({ path, company, testSkipFullfsync: true });
  let anchor;
  try { anchor = addPeerAnchor(db); } finally { db.close(); }
  db = new DatabaseSync(path);
  try {
    verifyPeerAnchor(db, anchor);
    const reply = { ...original, eventId: 'stage-2-reply', commandId: 'stage-2-reply',
      data: { messageId: 'local-reply' }, commitSequence: anchor.event.commitSequence + 1 };
    appendEvent(db, reply);
    assert.deepEqual(db.prepare('SELECT event_json FROM events WHERE event_id LIKE ? ORDER BY commit_sequence')
      .all('stage-2-%').map(row => JSON.parse(row.event_json)), [original, reply]);
    return { fromSchema: 12, toSchema: db.prepare('PRAGMA user_version').get().user_version,
      oldRead: original.eventId, oldWrite: reply.eventId, peerAnchor: anchor.event.eventId };
  } finally { db.close(); }
}
