import { expect, it } from 'vitest';
import { operations, peerOutboxKey, type CancelPeerMailParams } from '@rawdesk/contracts/devices';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { getValidator as intervention } from '@rawdesk/contracts/intervention/validate';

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
