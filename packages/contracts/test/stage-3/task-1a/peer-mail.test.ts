import { expect, expectTypeOf, it } from 'vitest';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import type { OperationTypes } from '@rawdesk/contracts/devices/operations';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as collaboration } from '@rawdesk/contracts/collaboration/validate';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { getValidator as intervention } from '@rawdesk/contracts/intervention/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import {
  checkInboundPeerMail, checkPeerAcknowledgement, checkPeerIdentity, peerCommandKey, peerParamsDigest,
  type AuthenticatedMailLink, type PeerIdentity, type PeerMailEnvelope,
} from '@rawdesk/contracts/devices';

const source = { deviceId: 'A', instanceId: 'alpha', companyId: 'studio' };
const target = { deviceId: 'B', instanceId: 'beta', companyId: 'studio' };
const role = { ...target, roleId: 'editor' };
const letter = { scope: 'company', companyId: 'studio', conversationId: 'chat', messageId: 'msg', body: '稿件', recipients: [role] } as const;
const link: AuthenticatedMailLink = { source, target, sourceGeneration: 3, connectionGeneration: 8 };
const mail = { source, target, sourceGeneration: 3, sourceSequence: 1, sourceCommitSequence: 14, commandId: 'send-1',
  paramsDigest: '282503ba5b5f7d93f840d77d8a740bc19ce32b828da72a65b86be7fcbbc0288b' };
const envelope: PeerMailEnvelope<'wire'> = { protocolMajor: 1, connectionGeneration: 8, mail,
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
  for (const field of ['deviceId', 'instanceId', 'companyId'] as const) {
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
  const ack = { protocolMajor: 1, connectionGeneration: 9, mail: { ...mail, targetCommitSequence: 27 }, confirmedThrough: 1, gaps: [] };
  expect(checkPeerAcknowledgement(reconnected, mail, ack)).toBeUndefined();
  expect(checkPeerAcknowledgement(link, mail, ack)).toBe('WRITE_CONFLICT');
  expect(checkPeerAcknowledgement(reconnected, mail, { ...ack, mail: { ...ack.mail, target: source } })).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkPeerAcknowledgement(reconnected, mail, { ...ack, mail })).toBe('INVALID_ARGUMENT');
});

it('verifies candidate keys, the intended holding company and executor service scope', () => {
  const peer: PeerIdentity = { address: { deviceId: 'B', instanceId: 'beta' }, mode: 'company', fingerprint: 'a'.repeat(64), companyId: 'studio' };
  expect(checkPeerIdentity(peer, peer, target)).toBeUndefined();
  expect(checkPeerIdentity(peer, peer, source)).toBe('PEER_IDENTITY_MISMATCH');
  expect(checkPeerIdentity(peer, { ...peer, fingerprint: 'b'.repeat(64) }, target)).toBe('PEER_IDENTITY_MISMATCH');
  const executor: PeerIdentity = { address: peer.address, fingerprint: peer.fingerprint, mode: 'executor', allowedCompanies: [source] };
  expect(checkPeerIdentity(executor, executor, source)).toBeUndefined();
  expect(checkPeerIdentity(executor, { ...executor, allowedCompanies: [target, source] }, target)).toBe('PEER_IDENTITY_MISMATCH');
});

it('keeps peer variants on the existing operations and out of local-only writers', () => {
  expectTypeOf<OperationTypes['conversation.send']['params']['message']['workspace']>().toEqualTypeOf<WorkspaceRef | undefined>();
  const send = request('conversation.send', source, letter);
  expect(base()(send)).toBe(true);
  expect(collaboration()(send)).toBe(true);
  const dispatch = { conversationId: 'chat', messageId: 'm', body: 'edit', offeredTo: role,
    workspace: { ownerDeviceId: 'A', rootId: 'draft', relativePath: '.' } };
  const original = { assignmentId: 'order', origin: { role: { ...source, roleId: 'ceo' }, messageId: 'm', conversationId: 'chat' },
    assignee: role, participants: [role], ownershipVersion: 1 };
  const remote = [
    [request('conversation.send', source, { destination: target, message: letter }), collaboration],
    [request('assignments.dispatch', { ...source, roleId: 'ceo' }, { dispatch }), work],
    [request('assignments.deliver', role, { original, delivery: { assignmentId: 'order', messageId: 'd', body: 'done', artifacts: [] } }), collaboration],
    [request('assignments.read', role, { original }), work],
    [request('conversation.deliveryStatus', role, { source, sourceGeneration: 3, commandId: 'send-1' }), intervention],
  ] as const;
  for (const [wire, local] of remote) {
    expect(devices()(wire)).toBe(true);
    expect(local()(wire)).toBe(false);
  }
});

it('keeps durable block positions and attachment readiness separate from receipt of the letter', () => {
  const asset = { scope: { scope: 'company', companyId: 'studio' },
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
  const receipt = { mail: { ...mail, targetCommitSequence: 27 }, confirmedThrough: 1, attachments: [{ asset, state: 'pending', progress }] };
  expect(intervention('#/definitions/PeerDeliveryEvidence')(receipt)).toBe(true);
  expect(intervention('#/definitions/PeerDeliveryEvidence')({ ...receipt, attachments: [{ asset, state: 'ready' }] })).toBe(false);
});
