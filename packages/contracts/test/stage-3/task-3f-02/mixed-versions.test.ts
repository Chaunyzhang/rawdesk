import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Ajv, type AnySchemaObject } from 'ajv';
import { expect, it } from 'vitest';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { getValidator as driver } from '@rawdesk/contracts/driver/validate';
import { getValidator as original } from '@rawdesk/contracts/original/validate';
import { getValidator as round } from '@rawdesk/contracts/round/validate';
import { reportForPeer, type RoundOpenedV2 } from '@rawdesk/contracts/harness';
import { compareResumeEvidence, splitOpenedEvidence } from '@rawdesk/contracts/session-resume';

const upgrades = new URL('../../../../../fixtures/upgrades/', import.meta.url);
const sample = (name: string) => JSON.parse(readFileSync(new URL('stage-3f-02/' + name, upgrades), 'utf8'));
const oldSchemas: AnySchemaObject[] = sample('reader-e8a1140.json').schemas;
const added: AnySchemaObject[] = sample('i18-definitions.json').schemas;
const previous = new Ajv({ strictTypes: false, schemas: oldSchemas });
const baseline = new Ajv({ strictTypes: false, schemas: oldSchemas.map(schema => ({ ...schema, definitions: {
  ...schema.definitions, ...added.find(s => s.$id === schema.$id)?.definitions,
} })) });
const frames = JSON.parse(readFileSync(new URL('../../stage-2/task-6/reports.json', import.meta.url), 'utf8'));
const old: RoundOpenedV2 = frames.opened[1];
const rich = { ...old, resumeEvidence: { version: 1, executionDigest: 'c'.repeat(64),
  authorizationDigest: 'd'.repeat(64), sourceRef: 'original-spawn' } };
const id = 'driver.json#/definitions/RoundOpenedV2';

it('old strict reader accepts the new writer after negotiating the original report version', () => {
  const check = baseline.getSchema(id)!;
  expect(check(rich)).toBe(false);
  expect(check.errors).toContainEqual(expect.objectContaining({ keyword: 'additionalProperties', params: { additionalProperty: 'resumeEvidence' } }));
  const send = reportForPeer(rich, { [rich.kind]: 1 });
  expect(send).toEqual({ state: 'send', report: old });
  expect(check(send.state === 'send' && send.report)).toBe(true);
  expect(reportForPeer(rich, { [rich.kind]: 2 })).toEqual({ state: 'send', report: { ...rich,
    header: { ...rich.header, requestId: JSON.stringify([rich.kind, rich.header.requestId, 2]) } } });
  expect(driver()(rich)).toBe(true);
  // With no version map the original Stage-1 frame is sent when its facts exist.
  const legacy = reportForPeer(rich);
  expect(legacy.state).toBe('send');
  expect(previous.getSchema('driver.json#/definitions/RoundOpened')!(legacy.state === 'send' && legacy.report)).toBe(true);
  expect(reportForPeer(rich, {})).toEqual({ state: 'retainLocally', report: rich });
});

it('new reader accepts the previous writer without inventing resume evidence or changing its original ID', () => {
  expect(driver()(old)).toBe(true);
  expect(old).not.toHaveProperty('resumeEvidence');
  expect(compareResumeEvidence(old, rich)).toBe('compatible');
  const collision = { ...rich, header: { ...rich.header, requestId: rich.openRequestId } };
  const output = reportForPeer(collision, { [rich.kind]: 1 });
  expect(output).toMatchObject({ state: 'send', report: { header: { requestId: JSON.stringify([rich.kind, rich.openRequestId]) } } });
  expect(baseline.getSchema(id)!(output.state === 'send' && output.report)).toBe(true);
  expect(collision.resumeEvidence).toEqual(rich.resumeEvidence);
});

it('rollback writer reads preserved new evidence, appends an old-format event and leaves both readable', async () => {
  const { readPrevious, appendEvent } = await import(new URL('previous-reader.ts', upgrades).href);
  const { writeCurrent, readCurrent } = await import(new URL('current-reader.ts', upgrades).href);
  const db = new DatabaseSync(':memory:');
  try {
    const schema = new URL('../../packages/sqlite-store/migrations/', upgrades);
    for (const file of ['001-world.sql', '002-round.sql', '003-work.sql', '004-update.sql'])
      db.exec(readFileSync(new URL(file, schema), 'utf8'));
    db.exec("INSERT INTO world_state(singleton,device_id,instance_id,world_id) VALUES (1,'d','i','w')");
    const event = { eventId: 'opened-v2', kind: rich.kind, commitSequence: 1, commandId: rich.openRequestId,
      target: rich.target.round.role, data: { report: rich }, buildEvidence: { digest: 'e'.repeat(64) } };
    const action = { actionId: 'next', rawPayload: JSON.stringify(splitOpenedEvidence(rich)) };
    writeCurrent(db, event, action);
    const retained = readPrevious(db, event.eventId, action.actionId);
    expect(retained.event).toEqual(event);
    expect(retained.action.rawPayload).toBe(action.rawPayload);
    // The previous host picks only opened when replaying a saved admission.
    const checkpoint = JSON.parse(retained.action.rawPayload);
    expect(checkpoint.opened).toEqual(old);
    expect(baseline.getSchema(id)!(checkpoint.opened)).toBe(true);
    expect(checkpoint.resumeEvidence).toEqual(rich.resumeEvidence);
    expect(splitOpenedEvidence(old)).toEqual({ opened: old });
    const next: RoundOpenedV2 = frames.opened[2];
    const row = { eventId: 'old-open', kind: next.kind, commandId: next.openRequestId, commitSequence: 2,
      target: next.target.round.role, data: { report: next } };
    appendEvent(db, row);
    expect(readCurrent(db, event.eventId, action.actionId).rawEvent).toBe(JSON.stringify(event));
    const appended = readCurrent(db, row.eventId, action.actionId);
    expect(appended.event).toEqual(row);
    expect(driver()(appended.event.data.report)).toBe(true);
    expect(db.prepare('SELECT commit_sequence FROM world_state').get()?.commit_sequence).toBe(2);
  } finally { db.close(); }
});

it('keeps the i18 mail, round and reply fields and the previous strict reader boundaries', () => {
  const wire = sample('i18-wire.json');
  for (const [name, ref, validate] of [
    ['activity', 'original.json#/definitions/RoundActivityItem', original],
    ['receipt', 'base.json#/definitions/SentMessage', base],
    ['snapshot', 'base.json#/definitions/ConversationSnapshot', base],
    ['update', 'base.json#/definitions/ConversationUpdate', base],
    ['send', 'devices.json#/definitions/DirectMessageParams', devices],
  ] as const) {
    const { original: legacy, added: fields } = wire[name];
    const expanded = { ...legacy, ...fields };
    expect(previous.getSchema(ref)!(legacy), name).toBe(true);
    expect(previous.getSchema(ref)!(expanded), name).toBe(false);
    expect(baseline.getSchema(ref)!(expanded), name).toBe(true);
    expect(validate(ref)(legacy), name).toBe(true);
    expect(validate(ref)(expanded), name).toBe(true);
  }
  const activity = round('#/definitions/ActivityDetail');
  expect(activity(wire.terminal)).toBe(true);
  expect(activity(wire.activity.original.activity)).toBe(true);
  expect(wire.snapshot.added.replies[0]).toMatchObject({ conversationId: 'owner/worker', sourceId: 'terminal-1' });
});
