import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { InstanceAddress, MessageAttachment } from '@rawdesk/contracts/base';
import { inlineImageMatchesHeader, isInlineImageType, sameInstance } from '@rawdesk/contracts/devices';
import type { PreparedImage, PreparedInputs } from '@rawdesk/contracts/driver';
import type { PeerArtifactChunk, ScopedArtifactRef } from '@rawdesk/contracts/work';
import { connectLocal, localFailure } from '@rawdesk/device-transport/local';

// Owner attachments on this round's inputs. Local assets are checked against this host's instance and the
// round role's world, then leased directly through engine artifacts.read (mode: 'path') under RAWDESK_SESSION_TOKEN
// so session scope, expiry, revocation and cleanup stay single-owned by the engine. SHA-256 is verified via
// stream without reading whole non-inline files into memory; inline images (<= 5 MiB base64, up to 20 per
// vendor request batch) have their 16-byte header checked before encoding.
export type { PreparedImage, PreparedInputs };
export type ImageMode = 'base64' | 'path' | 'none';
export interface PrepareAttachmentOptions {
  expected: { instance: InstanceAddress; worldId: string };
  sessionId?: string;
  environment?: Record<string, string | undefined>;
}

export const inlineImageLimit = 5 * 1024 * 1024;
// Counted per vendor request batch (each prepareOpen / intervene call sends one independent multimodal request;
// avoiding per-round cross-call state keeps retry/replay idempotent and bounds single-request image payload size).
export const inlineImageMaxCount = 20;
const notLocal = 'Held by another instance: read it with the artifacts_read tool and this asset.';

const base64Length = (byteLength: number) => 4 * Math.ceil(byteLength / 3);
const attachmentDigest = (artifactId: string) => /^attachment\/([a-f0-9]{64})$/.exec(artifactId)?.[1];

const attachmentsOf = (input: unknown): MessageAttachment[] | undefined => {
  const list = (input as { attachments?: unknown } | null)?.attachments;
  return Array.isArray(list) && list.length ? list as MessageAttachment[] : undefined;
};

async function digestOf(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest('hex');
}

async function readRange(path: string, offset: number, length: number) {
  const handle = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await handle.read(bytes, 0, length, offset);
    return bytes.subarray(0, bytesRead);
  } finally { await handle.close(); }
}

async function statOrMissing(path: string) {
  try { return await stat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

async function kept(instanceRoot: string, attachment: MessageAttachment, expected: { instance: InstanceAddress; worldId: string }) {
  const { scope, version } = attachment.asset;
  const digest = attachmentDigest(version.artifactId);
  if (!digest || version.digest !== digest || version.version !== 1) {
    throw new Error('Malformed message attachment asset');
  }
  if (!sameInstance(version.holder, expected.instance)) return undefined;
  if (scope.worldId !== expected.worldId) {
    throw new Error(`Attachment world mismatch: expected ${expected.worldId}, got ${scope.worldId}`);
  }
  const path = join(instanceRoot, 'worlds', 'world-' + encodeURIComponent(scope.worldId), 'artifacts', 'attachments', digest);
  const info = await statOrMissing(path);
  if (!info) return undefined;
  if (info.size !== attachment.byteLength) {
    throw new Error(`Attachment size mismatch for ${digest}: expected ${attachment.byteLength}, got ${info.size}`);
  }
  if (await digestOf(path) !== digest) {
    throw new Error(`Attachment digest mismatch for ${digest}`);
  }
  return { path, digest };
}

function createLeaseReader(instanceRoot: string, options: PrepareAttachmentOptions) {
  let clientPromise: ReturnType<typeof connectLocal> | undefined;
  return async (asset: ScopedArtifactRef): Promise<Pick<PeerArtifactChunk, 'readOnlyCopy' | 'pathUnavailableReason'>> => {
    const secret = options.environment?.RAWDESK_SESSION_TOKEN;
    if (!secret) throw new Error('Read-only copy unavailable: noVendorSession');
    const commandId = randomUUID();
    const root = options.environment?.RAWDESK_INSTANCE_ROOT ?? instanceRoot;
    const instanceId = options.environment?.RAWDESK_INSTANCE ?? options.expected.instance.instanceId;
    clientPromise ??= connectLocal({ instanceId, instanceRoot: root });
    const client = await clientPromise;
    if (!sameInstance(client.instance, options.expected.instance)) {
      throw localFailure('INSTANCE_MISMATCH', commandId);
    }
    const target = { ...options.expected.instance, worldId: options.expected.worldId };
    const command = { protocolMajor: 1 as const, method: 'artifacts.read', commandId, target,
      params: { asset, offset: 0, length: 1, mode: 'path' as const } };
    return await client.query({ protocolMajor: 1, method: 'session.query', commandId, target,
      params: { secret, command } } as unknown as Parameters<typeof client.query>[0]) as Pick<PeerArtifactChunk, 'readOnlyCopy' | 'pathUnavailableReason'>;
  };
}

/** Undefined when no input carries attachments, so the vendor input stays exactly as before. */
export async function prepareAttachments(checkpointFile: string, inputs: readonly unknown[], imageMode: ImageMode,
  options: PrepareAttachmentOptions): Promise<PreparedInputs | undefined> {
  if (!inputs.some(attachmentsOf)) return;
  const instanceRoot = resolve(dirname(checkpointFile), '..', '..');
  const readLease = createLeaseReader(instanceRoot, options);
  const images: PreparedImage[] = [];
  const shown = [];
  for (const input of inputs) {
    const list = attachmentsOf(input);
    if (!list) { shown.push(input); continue; }
    const attachments = [];
    for (const attachment of list) {
      const { name, mediaType, byteLength, asset } = attachment;
      const local = await kept(instanceRoot, attachment, options.expected);
      if (!local) { attachments.push({ name, mediaType, byteLength, asset, note: notLocal }); continue; }
      const chunk = await readLease(asset);
      if (chunk.pathUnavailableReason === 'sessionOnAnotherInstance') {
        attachments.push({ name, mediaType, byteLength, asset, note: notLocal });
        continue;
      }
      if (chunk.pathUnavailableReason || !chunk.readOnlyCopy) {
        throw new Error('Read-only copy unavailable: ' + (chunk.pathUnavailableReason ?? 'missingCopy'));
      }
      const copyPath = chunk.readOnlyCopy.path;
      const copyInfo = await statOrMissing(copyPath);
      if (!copyInfo) throw new Error(`Leased copy missing: ${copyPath}`);
      if (copyInfo.size !== byteLength) {
        throw new Error(`Leased attachment size mismatch for ${local.digest}: expected ${byteLength}, got ${copyInfo.size}`);
      }
      if (await digestOf(copyPath) !== local.digest) {
        throw new Error(`Leased attachment digest mismatch for ${local.digest}`);
      }
      const canInline = imageMode !== 'none' && isInlineImageType(mediaType) &&
        base64Length(byteLength) <= inlineImageLimit && images.length < inlineImageMaxCount &&
        inlineImageMatchesHeader(mediaType, await readRange(copyPath, 0, 16));
      if (canInline) {
        if (imageMode === 'path') images.push({ mediaType, path: copyPath });
        else images.push({ mediaType, path: copyPath, data: (await readFile(copyPath)).toString('base64') });
      }
      attachments.push({ name, mediaType, byteLength, path: copyPath, ...(canInline && { shownAsImage: true }) });
    }
    shown.push({ ...input as object, attachments });
  }
  return { inputs: shown, images };
}
