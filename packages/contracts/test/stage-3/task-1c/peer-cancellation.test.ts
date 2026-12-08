import { readFileSync, readdirSync } from 'node:fs';
import { expect, it } from 'vitest';
import { operations, peerOutboxKey, type CancelPeerMailParams } from '@rawdesk/contracts/devices';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { getValidator as intervention } from '@rawdesk/contracts/intervention/validate';
import { createValidators } from '../../../src/validation.js';

const source = { deviceId: 'a', instanceId: 'source', worldId: 'studio' };
const target = { deviceId: 'b', instanceId: 'peer', worldId: 'publisher' };
const params: CancelPeerMailParams = { source, target, sourceGeneration: 4, commandId: 'original-send' };
const mail = { ...params, sourceSequence: 1, sourceCommitSequence: 8, paramsDigest: 'a'.repeat(64) };

it('addresses a cancellation by the original outbox occurrence through the devices group', () => {
  const wire = { protocolMajor: 1, method: 'devices.cancelMail' as const, commandId: 'cancel-attempt',
    target: { ...source, roleId: 'editor' }, params };
  expect(operations[wire.method].callers).toEqual(['owner', 'role']);
  expect(devices()(wire)).toBe(true);
  expect(intervention()(wire)).toBe(false);
  expect(peerOutboxKey(params)).toBe('["a","source","studio",4,"original-send","b","peer","publisher"]');
  for (const invalid of [
    { ...wire, expectedVersion: 1 },
    { ...wire, protocolMajor: 2 },
    { ...wire, params: { ...params, sourceGeneration: undefined } },
    { ...wire, params: { ...params, target: { deviceId: 'b', instanceId: 'peer' } } },
    { ...wire, params: { ...params, connectionGeneration: 2 } },
  ]) expect(devices()(invalid)).toBe(false);
  const result = devices('#/definitions/CancelPeerMailResult');
  expect(result({ status: 'needsReconciliation' })).toBe(true);
  expect(result({ status: 'rolledBack' })).toBe(false);
});

it('adds optional public evidence while peer acknowledgements retain their closed wire shape', () => {
  const evidence = intervention('#/definitions/PeerDeliveryEvidence');
  expect(evidence({ mail, state: 'inFlight', waitingForPeer: true })).toBe(true);
  for (const sendStatus of ['queued', 'possiblySent', 'needsReconciliation', 'cancelled', 'confirmed'])
    expect(evidence({ mail, state: 'inFlight', sendStatus })).toBe(true);
  for (const waitingReason of ['peerOffline', 'trustRevoked', 'protocolUnsupported', 'connectionNotObserved', 'receiptPending'])
    expect(evidence({ mail, state: 'inFlight', waitingReason })).toBe(true);
  expect(evidence({ mail, state: 'inFlight', sendStatus: 'sent' })).toBe(false);
  expect(evidence({ mail, state: 'inFlight', waitingReason: true })).toBe(false);

  const ack = { protocolMajor: 1, connectionGeneration: 2, mail: { ...mail, targetCommitSequence: 9 },
    confirmedThrough: 1, gaps: [], state: 'inFlight' };
  const validAck = devices('#/definitions/PeerMailAcknowledgement');
  expect(validAck(ack)).toBe(true);
  expect(validAck({ ...ack, sendStatus: 'confirmed' })).toBe(false);
  expect(validAck({ ...ack, waitingReason: 'peerOffline' })).toBe(false);
});

it('adds only two optional fields to the published Task-1a evidence contract', () => {
  const ref = '#/definitions/PeerDeliveryEvidence';
  const current = intervention(ref);
  const oldKeys = ['mail', 'confirmedThrough', 'gaps', 'state', 'completedPosition', 'waitingForPeer', 'roles', 'attachments'];
  const shape = current.schema as { properties: Record<string, unknown>; required: string[]; additionalProperties: boolean };
  expect(Object.keys(shape.properties).sort()).toEqual([...oldKeys, 'sendStatus', 'waitingReason'].sort());
  expect(shape.required).toEqual(['mail', 'state']);
  expect(shape.additionalProperties).toBe(false);

  // Restore the old key set on a separate copy of the production schema registry, including its nested validators.
  const directory = new URL('.', import.meta.resolve('@rawdesk/contracts/schema/intervention.json'));
  const schemas = readdirSync(directory).filter(file => file.endsWith('.json')).map(file =>
    JSON.parse(readFileSync(new URL(file, directory), 'utf8')));
  const oldShape = schemas.find(schema => schema.$id === 'intervention.json').definitions.PeerDeliveryEvidence;
  oldShape.properties = Object.fromEntries(oldKeys.map(key => [key, shape.properties[key]]));
  const previous = createValidators('intervention.json', schemas)(ref);
  const original = { mail, state: 'inFlight', waitingForPeer: true };
  expect(current(original)).toBe(true);
  expect(previous(original)).toBe(true);
  for (const extension of [{ sendStatus: 'queued' }, { waitingReason: 'peerOffline' }]) {
    const evidence = { ...original, ...extension };
    expect(current(evidence)).toBe(true);
    expect(previous(evidence)).toBe(false);
    expect(previous.errors).toContainEqual(expect.objectContaining({ keyword: 'additionalProperties',
      params: { additionalProperty: Object.keys(extension)[0] } }));
  }
});
