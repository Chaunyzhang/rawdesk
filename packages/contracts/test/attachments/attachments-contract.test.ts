import { expect, it } from 'vitest';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as collaboration } from '@rawdesk/contracts/collaboration/validate';
import { getValidator as devices } from '@rawdesk/contracts/devices/validate';
import { getValidator as driver } from '@rawdesk/contracts/driver/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';

const digest = 'a'.repeat(64);
const role = { deviceId: 'mac', instanceId: 'i', worldId: 'w', roleId: 'editor' };
const attachment = { name: '截图 1.png', mediaType: 'image/png', byteLength: 12,
  asset: { scope: { scope: 'world', worldId: 'w' }, version: { holder: { deviceId: 'mac', instanceId: 'i' }, artifactId: 'attachment/' + digest, version: 1, digest } } };
const ownerSend = { conversationId: 'owner/editor', messageId: 'm1', body: '看图', recipients: [role], mentions: [role],
  workspace: { ownerDeviceId: 'mac', rootId: 'r', relativePath: '.' }, attachments: [attachment] };

it('carries owner attachments on the plain send, matching only that branch of conversation.send', () => {
  expect(devices('#/definitions/SendMailParams')(ownerSend)).toBe(true);
  const branches = [
    collaboration('#/definitions/PeerSendParams'), collaboration('#/definitions/GroupPostParams'), collaboration('#/definitions/BlindReplyParams'),
    collaboration('#/definitions/RevealParams'), base('#/definitions/SendMessageParams'), devices('#/definitions/DirectMessageParams'),
  ].map(validate => validate(ownerSend));
  expect(branches).toEqual([false, false, false, false, true, false]);
  // The stored message and the round input take the same attachment.
  expect(base('#/definitions/MessageAttachment')(attachment)).toBe(true);
  expect(driver('#/definitions/RoundInput')({ messageId: 'm1', conversationId: 'owner/editor', body: '看图', recipients: [role],
    workspace: ownerSend.workspace, sender: { deviceId: 'mac', instanceId: 'i', worldId: 'w', kind: 'owner', subjectId: 'owner' },
    attachments: [attachment] })).toBe(true);
  // Its asset is a scoped artifact reference that artifacts.read accepts.
  expect(work('#/definitions/ScopedArtifactRef')(attachment.asset)).toBe(true);
  expect(devices('#/definitions/ReadAssetParams')({ asset: attachment.asset, mode: 'path' })).toBe(true);
});

it('limits names, media types, sizes and the number of attachments', () => {
  const valid = base('#/definitions/MessageAttachment');
  for (const bad of [{ name: 'a/b.png' }, { name: '' }, { name: 'x'.repeat(256) }, { mediaType: 'PNG' }, { mediaType: 'image' },
    { byteLength: 50 * 1024 * 1024 + 1 }, { byteLength: -1 }]) expect(valid({ ...attachment, ...bad })).toBe(false);
  expect(devices('#/definitions/SendMailParams')({ ...ownerSend, attachments: Array(11).fill(attachment) })).toBe(false);
});

it('uploads in pieces of at most 256 KiB and returns the attachment once complete', () => {
  const piece = { uploadId: 'u', name: 'a.png', mediaType: 'image/png', byteLength: 12, digest, offset: 0, bytesBase64: 'AAAA' };
  const validate = devices('#/definitions/UploadAttachmentParams');
  expect(validate(piece)).toBe(true);
  expect(validate({ ...piece, bytesBase64: 'A'.repeat(349529) })).toBe(false);
  expect(validate({ ...piece, digest: 'nope' })).toBe(false);
  const { offset: _offset, ...noOffset } = piece;
  expect(validate(noOffset)).toBe(false);
  const result = devices('#/definitions/UploadAttachmentResult');
  expect(result({ uploadId: 'u', received: 4 })).toBe(true);
  expect(result({ uploadId: 'u', received: 12, attachment })).toBe(true);
});
