import { expect, expectTypeOf, it } from 'vitest';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import type { OperationTypes } from '@rawdesk/contracts/devices/operations';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as collaboration } from '@rawdesk/contracts/collaboration/validate';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { getValidator as intervention } from '@rawdesk/contracts/intervention/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import {
  checkInboundPeerMail, checkPeerAcknowledgement, checkPeerIdentity, operations, peerCommandKey, peerParamsDigest,
  type AuthenticatedMailLink, type PeerIdentity, type PeerMailEnvelope,
} from '@rawdesk/contracts/devices';

const source = { deviceId: 'A', instanceId: 'alpha', worldId: 'studio' };
const target = { deviceId: 'B', instanceId: 'beta', worldId: 'studio' };
const role = { ...target, roleId: 'editor' };
const letter = { scope: 'world', worldId: 'studio', conversationId: 'chat', messageId: 'msg', body: '稿件', recipients: [role] } as const;
const link: AuthenticatedMailLink = { source, target, sourceGeneration: 3, connectionGeneration: 8 };
const mail = { source, target, sourceGeneration: 3, sourceSequence: 1, sourceCommitSequence: 14, commandId: 'send-1',
  paramsDigest: '0b9a4ee203cc229db813aacca08e5fe1feb68a5ff53e90c6cc4ba7c68223e3aa' };
const envelope: PeerMailEnvelope = { protocolMajor: 1, connectionGeneration: 8, mail,
  content: { kind: 'message', attachments: [], message: { ...letter, recipients: [role],
    sender: { ...source, kind: 'role', subjectId: 'ceo' }, memberVersion: 1, commandId: 'send-1', commitSequence: 14 } } };
const request = (method: string, address: object, params: object) => ({ method, target: address, params, commandId: 'send-1', protocolMajor: 1 });

it('binds the stable occurrence and digest to the authenticated addresses and current connection', () => {
  expect(peerParamsDigest(envelope.content)).toBe(mail.paramsDigest);
  expect(checkInboundPeerMail(link, envelope)).toBeUndefined();
  const reconnected = { ...link, connectionGeneration: 9 };
  expect(checkInboundPeerMail(reconnected, envelope)).toBe('WRITE_CONFLICT');
  expect(checkInboundPeerMail(reconnected, { ...envelope, connectionGeneration: 9 })).toBeUndefined();
  expect(checkInboundPeerMail({ ...link, sourceGeneration: 4 }, envelope)).toBe('WRITE_CONFLICT');
  for (const field of ['deviceId', 'instanceId', 'worldId'] as const) {
    expect(checkInboundPeerMail(link, { ...envelope, mail: { ...mail, target: { ...target, [field]: 'other' } } })).toBe('PEER_IDENTITY_MISMATCH');
    expect(checkInboundPeerMail(link, { ...envelope, mail: { ...mail, source: { ...source, [field]: 'other' } } })).toBe('PEER_IDENTITY_MISMATCH');
    for (const side of ['source', 'target'] as const) {
      const address: Partial<typeof source> = { ...mail[side] };
      delete address[field];
      expect(checkInboundPeerMail(link, { ...envelope, mail: { ...mail, [side]: address } })).toBe('INVALID_ARGUMENT');
    }
  }
  expect(checkInboundPeerMail(link, { ...envelope, content: { ...envelope.content, message: { ...envelope.content.message, body: '改稿' } } })).toBe('INVALID_ARGUMENT');
  expect(checkInboundPeerMail(link, { ...envelope, mail: { ...mail, targetCommitSequence: 20 } })).toBe('INVALID_ARGUMENT');
  expect(peerCommandKey(mail)).toBe('["A","alpha","studio",3,"send-1"]');
  expect(peerCommandKey({ ...mail, source: { ...source, instanceId: 'other' } })).not.toBe(peerCommandKey(mail));
  const ack = { protocolMajor: 1, connectionGeneration: 9, mail: { ...mail, targetCommitSequence: 27 }, confirmedThrough: 1, gaps: [], state: 'inFlight' };
  expect(checkPeerAcknowledgement(reconnected, mail, ack)).toBeUndefined();
  expect(checkPeerAcknowledgement(link, mail, ack)).toBe('WRITE_CONFLICT');
  expect(checkPeerAcknowledgement(reconnected, mail, { ...ack, mail: { ...ack.mail, target: source } })).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkPeerAcknowledgement(reconnected, mail, { ...ack, mail })).toBe('INVALID_ARGUMENT');
});

it('requires ordered missing intervals starting at the first unconfirmed sequence', () => {
  function check(sequence: number, confirmedThrough: number, gaps: { first: number; last: number }[], protocolMajor = 1) {
    const original = { ...mail, sourceSequence: sequence };
    return checkPeerAcknowledgement(link, original, { protocolMajor, connectionGeneration: 8,
      mail: { ...original, targetCommitSequence: 27 }, confirmedThrough, gaps, state: 'inFlight' });
  }
  expect(check(1, 0, [], 2)).toBe('PROTOCOL_UNSUPPORTED');
  expect(check(1, 0, [])).toBe('INVALID_ARGUMENT');
  expect(check(3, 0, [])).toBe('INVALID_ARGUMENT');
  const gap = (first: number, last: number) => ({ first, last });
  for (const gaps of [[gap(2, 2)], [gap(1, 0)], [gap(1, 7)], [gap(1, 2), gap(2, 3)],
    [gap(1, 2), gap(3, 4)], [gap(1, 2), gap(5, 5), gap(4, 4)]]) {
    expect(check(7, 0, gaps)).toBe('INVALID_ARGUMENT');
  }
  expect(check(3, 0, [gap(1, 2)])).toBeUndefined();
  expect(check(7, 2, [gap(3, 4), gap(6, 6), gap(8, 8)])).toBeUndefined();
  expect(check(1, 3, [gap(4, 4)])).toBeUndefined();
});

it('verifies candidate keys, the intended holding world and executor service scope', () => {
  const peer: PeerIdentity = { address: { deviceId: 'B', instanceId: 'beta' }, mode: 'world', fingerprint: 'a'.repeat(64), worldId: 'studio' };
  expect(checkPeerIdentity(peer, peer, target)).toBeUndefined();
  expect(checkPeerIdentity(peer, peer, source)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkPeerIdentity(peer, { ...peer, fingerprint: 'b'.repeat(64) }, target)).toBe('PEER_IDENTITY_MISMATCH');
  const executor: PeerIdentity = { address: peer.address, fingerprint: peer.fingerprint, mode: 'executor', allowedWorlds: [source] };
  expect(checkPeerIdentity(executor, executor, source)).toBeUndefined();
  expect(checkPeerIdentity(executor, { ...executor, allowedWorlds: [target, source] }, target)).toBe('PEER_IDENTITY_MISMATCH');
});

it('keeps peer variants on the existing operations and out of local-only writers', () => {
  type PeerSend = Extract<OperationTypes['conversation.send']['params'], { destination: unknown }>;
  expectTypeOf<PeerSend['message']['workspace']>().toEqualTypeOf<WorkspaceRef | undefined>();
  const send = request('conversation.send', source, letter);
  expect(base()(send)).toBe(true);
  expect(collaboration()(send)).toBe(true);
  const dispatch = { conversationId: 'chat', messageId: 'm', body: 'edit', offeredTo: role,
    workspace: { ownerDeviceId: 'A', rootId: 'draft', relativePath: '.' } };
  const original = { assignmentId: 'order', origin: { role: { ...source, roleId: 'ceo' }, messageId: 'm', conversationId: 'chat' },
    assignee: role, participants: [role], ownershipVersion: 1 };
  const delivery = { assignmentId: 'order', messageId: 'd', body: 'done', artifacts: [] };
  const ref = { artifactId: 'draft', version: 1, holder: { deviceId: 'A', instanceId: 'alpha' }, digest: 'd'.repeat(64) };
  for (const local of [send,
    request('conversation.send', source, { kind: 'post', conversationId: 'chat', messageId: 'm', body: 'post' }),
    request('conversation.send', source, { kind: 'blindReply', conversationId: 'chat', replyId: 'r', body: 'reply' }),
    request('conversation.send', source, { kind: 'reveal', conversationId: 'chat', replyId: 'r', memberVersion: 1, recipients: [role], messageId: 'm' }),
    request('conversation.deliveryStatus', role, { commandId: 'cmd' }), request('conversation.deliveryStatus', role, { conversationId: 'chat' }),
    request('assignments.dispatch', role, dispatch), request('assignments.deliver', role, delivery),
    request('assignments.deliver', role, { ...delivery, stateVersion: 1 }), request('assignments.read', target, { assignmentId: 'order' }),
    request('artifacts.register', role, { assignmentId: 'order', worktreeId: 'w', file: dispatch.workspace, commit: 'a'.repeat(40), tests: [] }),
    request('artifacts.read', target, { ref })]) {
    expect(devices()(local), local.method).toBe(true);
  }
  const sendResult = devices(operations['conversation.send'].result);
  expect(sendResult({ messageId: 'm', deliveries: [] })).toBe(true);
  expect(sendResult(mail)).toBe(true);
  expect(sendResult({ ...mail, deliveries: [] })).toBe(false);
  const remote = [
    [request('conversation.send', source, { destination: target, message: letter }), collaboration],
    [request('assignments.dispatch', { ...source, roleId: 'ceo' }, { dispatch }), work],
    [request('assignments.deliver', role, { original, delivery: { assignmentId: 'order', messageId: 'd', body: 'done', artifacts: [] } }), collaboration],
    [request('assignments.read', role, { original }), work],
    [request('assignments.read', target, { original }), work],
    [request('conversation.deliveryStatus', role, { source, sourceGeneration: 3, commandId: 'send-1' }), intervention],
  ] as const;
  for (const [wire, local] of remote) {
    expect(devices()(wire)).toBe(true);
    expect(local()(wire)).toBe(false);
  }
});

it('keeps durable block positions and attachment readiness separate from receipt of the letter', () => {
  const asset = { scope: { scope: 'world', worldId: 'studio' },
    version: { holder: { deviceId: 'A', instanceId: 'alpha' }, artifactId: 'draft', version: 1, digest: 'd'.repeat(64) } };
  const chunk = { offset: 0, length: 5, digest: asset.version.digest };
  const transfer = { uploadId: 'u', asset, byteLength: 5 };
  const manifest = { ...transfer, chunks: [chunk] };
  for (const wire of [request('artifacts.register', role, { transfer: manifest }), request('artifacts.read', target, { asset, offset: 0 })]) {
    expect(devices()(wire)).toBe(true);
    expect(work()(wire)).toBe(false);
  }
  const validateBlock = devices('#/definitions/ChunkWriteHeader');
  expect(validateBlock({ transfer, chunk })).toBe(true);
  expect(validateBlock({ transfer: { uploadId: 'u' }, chunk })).toBe(false);
  const progress = { uploadId: 'u', asset, received: [], missing: [chunk], ready: false };
  expect(devices('#/definitions/ChunkProgress')(progress)).toBe(true);
  expect(devices('#/definitions/ChunkProgress')({ ...progress, ready: true })).toBe(false);
  expect(devices('#/definitions/ChunkProgress')({ ...progress, ready: true, received: [chunk], missing: [], readableAs: asset })).toBe(true);
  const receipt = { mail: { ...mail, targetCommitSequence: 27 }, confirmedThrough: 1, state: 'inFlight', attachments: [{ asset, state: 'pending', progress }] };
  expect(intervention('#/definitions/PeerDeliveryEvidence')(receipt)).toBe(true);
  expect(intervention('#/definitions/PeerDeliveryEvidence')({ ...receipt, attachments: [{ asset, state: 'ready' }] })).toBe(false);
});

it('describes the returned slice and either its session copy or the reason a path is unavailable', () => {
  const asset = { scope: { scope: 'world', worldId: 'studio' },
    version: { holder: { deviceId: 'A', instanceId: 'alpha' }, artifactId: 'draft', version: 1, digest: 'd'.repeat(64) } };
  const read = (mode: string) => request('artifacts.read', target, { asset, offset: 1, length: 1, mode });
  expect(devices()(read('path'))).toBe(true);
  expect(devices()(read('stream'))).toBe(true);
  expect(devices()(read('write'))).toBe(false);
  const result = devices(operations['artifacts.read'].result);
  const range = { asset, offset: 1, bytesBase64: 'YQ==', digest: 'ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb',
    nextOffset: 2, complete: false };
  const stream = { ...range, byteLength: 7 };
  const copy = { path: '/session/draft', expiresAtMs: 10, leaseId: 'lease' };
  expect(result(range)).toBe(false);
  expect(result(stream)).toBe(true);
  expect(result({ ...stream, readOnlyCopy: copy })).toBe(true);
  expect(result({ ...stream, readOnlyCopy: { path: copy.path } })).toBe(false);
  expect(result({ ...stream, pathUnavailableReason: 'session ended' })).toBe(true);
  expect(result({ ...stream, readOnlyCopy: copy, pathUnavailableReason: 'session ended' })).toBe(false);
});
