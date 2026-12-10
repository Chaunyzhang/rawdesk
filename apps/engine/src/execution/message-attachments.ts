import { isDeepStrictEqual as equal } from 'node:util';
import { attachmentArtifactId, attachmentContentRef, attachmentDigest, type UploadProgress, type messageAttachments } from '@rawdesk/artifact-store/attachments';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { readExecutionScope, type ExecutionScope, type MessageAttachment, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameInstance, type UploadAttachmentParams, type UploadAttachmentResult } from '@rawdesk/contracts/devices';
import type { ScopedArtifactRef, SessionToken } from '@rawdesk/contracts/work';
import { bindMessageAttachments } from '@rawdesk/conversations/mailbox';
import { localFailure } from '@rawdesk/device-transport/local';
import { failure } from './broker.js';

// Owner attachments: one row per stored content lists verified mediaTypes and the messages that carry it,
// so sends enforce uploaded formats and reads authorize by the message's scope and visibility without scanning chats.
type Reader = Pick<TransactionReader, 'world' | 'readRow'>;
type Carrier = { messageId: string; scope: ExecutionScope };
type AttachmentRow = { digest: string; byteLength: number; mediaTypes: string[]; messages: Carrier[] };
export const attachmentRef = (digest: string) => ({ domain: 'artifacts.attachment', id: digest });

function invalid(index?: number): never {
  throw Object.assign(new Error('Invalid message attachment'), {
    code: 'INVALID_ARGUMENT', location: 'params.attachments' + (index === undefined ? '' : '.' + index), retry: 'correctInput',
  });
}

export function uploadAttachmentCommand(store: ReturnType<typeof messageAttachments>, writer: TransactionPort) {
  return async (wire: WireCommandEnvelope, caller: AuthenticatedCaller) => {
    if (caller.principal !== 'owner') throw localFailure('ACCESS_DENIED', wire.commandId);
    const p = wire.params as UploadAttachmentParams;
    let progress: UploadProgress;
    try { progress = await store.write(p); } catch (error) { throw failure(error, wire.commandId); }
    return execute<UploadAttachmentResult>(writer, wire, caller, { decide(tx) {
      const result: UploadAttachmentResult = { uploadId: p.uploadId, received: progress.received };
      if (!progress.complete) return { status: 'applied', changes: {}, result };
      const ref = attachmentRef(p.digest);
      const row = tx.readRow(ref) as { version: number; value: AttachmentRow } | undefined;
      const attachment: MessageAttachment = {
        asset: { scope: { scope: 'world', worldId: tx.world.worldId },
          version: { holder: { deviceId: tx.world.deviceId, instanceId: tx.world.instanceId }, artifactId: attachmentArtifactId(p.digest), version: 1, digest: p.digest } },
        name: p.name, mediaType: p.mediaType, byteLength: p.byteLength,
      };
      if (row && row.value.byteLength !== p.byteLength) invalid();
      const mediaTypes = row
        ? (row.value.mediaTypes.includes(p.mediaType) ? row.value.mediaTypes : [...row.value.mediaTypes, p.mediaType])
        : [p.mediaType];
      const stored: AttachmentRow = row
        ? { ...row.value, mediaTypes }
        : { digest: p.digest, byteLength: p.byteLength, mediaTypes, messages: [] };
      const changed = !row || !row.value.mediaTypes.includes(p.mediaType);
      return { status: 'applied', result: { ...result, attachment },
        changes: { rows: changed ? [{ ref, expectedVersion: row?.version ?? 0, next: { version: (row?.version ?? 0) + 1, value: stored } }] : [] } };
    } });
  };
}

/** Checks the owner's uploads, verified mediaType and binds each one to the message's scope; returns the rows recording the message. */
export function bindAttachments(tx: Reader, caller: AuthenticatedCaller, scope: ExecutionScope, messageId: string,
  attachments: readonly MessageAttachment[] | undefined) {
  if (attachments !== undefined && !Array.isArray(attachments)) invalid();
  if (!attachments?.length) return { rows: [] };
  if (caller.principal !== 'owner') invalid();
  const owner = readExecutionScope(scope.worldId, scope);
  const changed = new Map<string, { version: number; value: AttachmentRow }>();
  const bound = attachments.map((attachment, index) => {
    const { version } = attachment.asset;
    const digest = attachmentDigest(version.artifactId);
    if (!digest || version.digest !== digest || version.version !== 1 || !sameInstance(version.holder, tx.world) ||
        attachment.asset.scope.worldId !== tx.world.worldId) invalid(index);
    const current = changed.get(digest) ?? (tx.readRow(attachmentRef(digest)) as { version: number; value: AttachmentRow } | undefined);
    if (!current || current.value.byteLength !== attachment.byteLength ||
        !current.value.mediaTypes.includes(attachment.mediaType)) invalid(index);
    if (!current.value.messages.some(m => m.messageId === messageId && equal(m.scope, owner))) {
      changed.set(digest, { version: current.version, value: { ...current.value, messages: [...current.value.messages, { messageId, scope: owner }] } });
    }
    return { ...attachment, asset: { scope: owner, version } };
  });
  const rows = [...changed].map(([digest, { version, value }]) =>
    ({ ref: attachmentRef(digest), expectedVersion: version, next: { version: version + 1, value } }));
  return { attachments: bindMessageAttachments(bound), rows };
}

/**
 * An owner attachment is readable by whoever can see a message that carries it, in that message's scope.
 * Returns undefined for any other asset so the caller keeps looking.
 */
export function locateMessageAttachment(tx: Reader, asset: ScopedArtifactRef, session: SessionToken | undefined,
  mailIsVisible: (messageId: string) => boolean) {
  const digest = attachmentDigest(asset.version.artifactId);
  if (!digest) return;
  const row = tx.readRow(attachmentRef(digest))?.value as AttachmentRow | undefined;
  if (!row || asset.version.version !== 1 || asset.version.digest !== digest) throw localFailure('NOT_FOUND');
  const scope = readExecutionScope(asset.scope.worldId, asset.scope);
  const allowed = row.messages.some(m => equal(m.scope, scope) &&
    (!session || session.scope === 'world' || (scope.scope === 'node' && session.scopeId === scope.scopeId)) && mailIsVisible(m.messageId));
  if (!allowed) throw localFailure('ACCESS_DENIED');
  return { contentRef: attachmentContentRef(digest), byteLength: row.byteLength, peers: [] };
}
