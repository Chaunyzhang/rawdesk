import { isDeepStrictEqual as equal } from 'node:util';
import { attachmentArtifactId, attachmentDigest, type UploadProgress, type messageAttachments } from '@rawdesk/artifact-store/attachments';
import { execute } from '@rawdesk/command-runtime/execute';
import type { AuthenticatedCaller, TransactionPort, TransactionReader } from '@rawdesk/command-runtime/ports';
import { readExecutionScope, type ExecutionScope, type MessageAttachment, type WireCommandEnvelope } from '@rawdesk/contracts/base';
import { sameInstance, type UploadAttachmentParams, type UploadAttachmentResult } from '@rawdesk/contracts/devices';
import type { ScopedArtifactRef, SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { failure } from './broker.js';

// Owner attachments: one row per stored content lists the messages that carry it, so a read can be
// authorized by the message's scope and visibility without scanning chats.
type Reader = Pick<TransactionReader, 'world' | 'readRow'>;
type Carrier = { messageId: string; scope: ExecutionScope };
export type AttachmentRow = { digest: string; byteLength: number; messages: Carrier[] };
export const attachmentRef = (digest: string) => ({ domain: 'artifacts.attachment', id: digest });

// The canonical key order, so stored scopes compare equal; throws on a malformed scope.
const scopeOf = (scope: { scope: ExecutionScope['scope']; worldId: string; scopeId?: string }): ExecutionScope =>
  readExecutionScope(scope.worldId, scope);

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
      const row = tx.readRow(ref);
      const attachment: MessageAttachment = {
        asset: { scope: { scope: 'world', worldId: tx.world.worldId },
          version: { holder: { deviceId: tx.world.deviceId, instanceId: tx.world.instanceId }, artifactId: attachmentArtifactId(p.digest), version: 1, digest: p.digest } },
        name: p.name, mediaType: p.mediaType, byteLength: p.byteLength,
      };
      const stored: AttachmentRow = { digest: p.digest, byteLength: p.byteLength, messages: [] };
      return { status: 'applied', result: { ...result, attachment },
        changes: { rows: row ? [] : [{ ref, expectedVersion: 0, next: { version: 1, value: stored } }] } };
    } });
  };
}

/** Checks the owner's uploads and binds each one to the message's scope; returns the rows recording the message. */
export function bindAttachments(tx: Reader, caller: AuthenticatedCaller, scope: ExecutionScope, messageId: string,
  attachments: readonly MessageAttachment[] | undefined) {
  if (!attachments?.length) return { rows: [] };
  if (caller.principal !== 'owner') invalid();
  const owner = scopeOf(scope);
  const changed = new Map<string, { version: number; value: AttachmentRow }>();
  const bound = attachments.map((attachment, index) => {
    const { version } = attachment.asset;
    const digest = attachmentDigest(version.artifactId);
    if (!digest || version.digest !== digest || version.version !== 1 || !sameInstance(version.holder, tx.world) ||
        attachment.asset.scope.worldId !== tx.world.worldId) invalid(index);
    const current = changed.get(digest) ?? (tx.readRow(attachmentRef(digest)) as { version: number; value: AttachmentRow } | undefined);
    if (!current || current.value.byteLength !== attachment.byteLength) invalid(index);
    if (!current.value.messages.some(m => m.messageId === messageId && equal(m.scope, owner))) {
      changed.set(digest, { version: current.version, value: { ...current.value, messages: [...current.value.messages, { messageId, scope: owner }] } });
    }
    return { ...attachment, asset: { scope: owner, version } };
  });
  const rows = [...changed].map(([digest, { version, value }]) =>
    ({ ref: attachmentRef(digest), expectedVersion: version, next: { version: version + 1, value } }));
  return { attachments: bound, rows };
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
  const scope = scopeOf(asset.scope);
  const allowed = row.messages.some(m => equal(m.scope, scope) &&
    (!session || session.scope === 'world' || (scope.scope === 'node' && session.scopeId === scope.scopeId)) && mailIsVisible(m.messageId));
  if (!allowed) throw localFailure('ACCESS_DENIED');
  return { contentRef: 'attachments/' + digest, byteLength: row.byteLength, peers: [] };
}
