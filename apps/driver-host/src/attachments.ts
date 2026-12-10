import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, copyFile, mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { InstanceAddress, MessageAttachment } from '@rawdesk/contracts/base';
import { sameInstance } from '@rawdesk/contracts/devices';
import type { PreparedImage, PreparedInputs } from '@rawdesk/contracts/driver';
import type { PeerArtifactChunk, ScopedArtifactRef } from '@rawdesk/contracts/work';
import { connectLocal, localFailure } from '@rawdesk/device-transport/local';

// Owner attachments on this round's inputs. Local assets are checked against this host's instance and the
// round role's world, bound to a leased read-only copy, and streamed to check SHA-256 without loading whole
// non-inline files into memory. Supported inline image formats (<= 5 MiB base64, up to 20 per round) are
// re-checked by file header before handing to a vendor; remote assets keep their reference for artifacts.read.
export type { PreparedImage, PreparedInputs };
export type ImageMode = 'base64' | 'path' | 'none';
export type LeaseRequest = (asset: ScopedArtifactRef) => Promise<Pick<PeerArtifactChunk, 'readOnlyCopy' | 'pathUnavailableReason'>>;
export interface PrepareAttachmentOptions {
  expected: { instance: InstanceAddress; worldId: string };
  sessionId?: string;
  environment?: Record<string, string | undefined>;
  requestLease?: LeaseRequest;
  now?: () => number;
}

export const inlineImageLimit = 5 * 1024 * 1024;
export const inlineImageMaxCount = 20;
const defaultLeaseMs = 5 * 60_000;
const notLocal = 'Held by another instance: read it with the artifacts_read tool and this asset.';
const windowsReservedName = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i;

const imageFormats: Record<string, (head: Buffer) => boolean> = {
  'image/png': head => head.length >= 8 && head.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
  'image/jpeg': head => head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff,
  'image/gif': head => head.length >= 6 && ['GIF87a', 'GIF89a'].includes(head.toString('latin1', 0, 6)),
  'image/webp': head => head.length >= 12 && head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WEBP',
};

const base64Length = (byteLength: number) => 4 * Math.ceil(byteLength / 3);
const attachmentDigest = (artifactId: string) => /^attachment\/([a-f0-9]{64})$/.exec(artifactId)?.[1];
const tokenDigestOf = (secret: string | undefined) => secret ? createHash('sha256').update(secret).digest('hex') : undefined;

const attachmentsOf = (input: unknown): MessageAttachment[] | undefined => {
  const list = (input as { attachments?: unknown } | null)?.attachments;
  return Array.isArray(list) && list.length ? list as MessageAttachment[] : undefined;
};

// A file name safe on both POSIX and Windows: no separators, control or disallowed characters,
// trailing dots/spaces, leading dots or reserved DOS device names.
export function safeName(name: string) {
  const cleaned = name
    .replace(/[/\\<>:"|?*\u0000-\u001f\u007f]/g, '_')
    .replace(/^\.+/, '_')
    .replace(/[. ]+$/, '');
  const guarded = windowsReservedName.test(cleaned) ? '_' + cleaned : cleaned;
  const bounded = guarded.slice(0, 200).replace(/[. ]+$/, '');
  return bounded || 'attachment';
}

type TreeLeaseRecord = {
  leaseId: string;
  digest: string;
  byteLength: number;
  name: string;
  copyPath: string;
  expiresAtMs: number;
  sessionId?: string;
  tokenDigest?: string;
  engineLeasePath?: string;
};

const activeLeaseTimers = new Map<string, Map<string, NodeJS.Timeout>>();

function clearLeaseTimer(copyRoot: string, leaseId: string) {
  const map = activeLeaseTimers.get(copyRoot);
  const timer = map?.get(leaseId);
  if (timer) {
    clearTimeout(timer);
    map!.delete(leaseId);
    if (!map!.size) activeLeaseTimers.delete(copyRoot);
  }
}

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

async function removeReadOnly(target: string) {
  const walk = async (entry: string): Promise<void> => {
    let entries: string[];
    try { entries = await readdir(entry); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOTDIR') {
        await chmod(entry, 0o600).catch(e => { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; });
        return;
      }
      if (code === 'ENOENT') return;
      throw error;
    }
    await chmod(entry, 0o700).catch(e => { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; });
    for (const child of entries) await walk(join(entry, child));
  };
  await walk(target);
  await rm(target, { recursive: true, force: true });
}

async function removeLeaseFiles(copyRoot: string, record: Pick<TreeLeaseRecord, 'leaseId' | 'engineLeasePath'>, removeEngineLeases = false) {
  clearLeaseTimer(copyRoot, record.leaseId);
  await removeReadOnly(join(copyRoot, record.leaseId));
  await rm(join(copyRoot, record.leaseId + '.json'), { force: true });
  if (removeEngineLeases && record.engineLeasePath) {
    await chmod(record.engineLeasePath, 0o600).catch(e => { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; });
    await rm(record.engineLeasePath, { force: true });
    await rm(record.engineLeasePath + '.json', { force: true });
  }
}

function scheduleLeaseExpiry(copyRoot: string, record: TreeLeaseRecord, now: number) {
  clearLeaseTimer(copyRoot, record.leaseId);
  let map = activeLeaseTimers.get(copyRoot);
  if (!map) activeLeaseTimers.set(copyRoot, map = new Map());
  const delay = Math.max(0, record.expiresAtMs - now);
  const timer = setTimeout(() => {
    map!.delete(record.leaseId);
    if (!map!.size) activeLeaseTimers.delete(copyRoot);
    void removeLeaseFiles(copyRoot, record).catch(() => {});
  }, delay).unref();
  map.set(record.leaseId, timer);
}

async function listLeaseRecords(copyRoot: string): Promise<TreeLeaseRecord[]> {
  let names: string[];
  try { names = await readdir(copyRoot); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records: TreeLeaseRecord[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    try {
      const raw = await readFile(join(copyRoot, name), 'utf8');
      records.push(JSON.parse(raw) as TreeLeaseRecord);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return records;
}

export async function cleanupTreeAttachments(checkpointFile: string, options?: { removeEngineLeases?: boolean }) {
  const copyRoot = join(dirname(checkpointFile), 'attachments');
  for (const record of await listLeaseRecords(copyRoot)) {
    await removeLeaseFiles(copyRoot, record, options?.removeEngineLeases !== false);
  }
  await removeReadOnly(copyRoot);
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

function engineLeaseRequester(instanceRoot: string, options: PrepareAttachmentOptions): LeaseRequest | undefined {
  if (options.requestLease) return options.requestLease;
  const secret = options.environment?.RAWDESK_SESSION_TOKEN;
  if (!secret) return undefined;
  const root = options.environment?.RAWDESK_INSTANCE_ROOT ?? instanceRoot;
  const instanceId = options.environment?.RAWDESK_INSTANCE ?? options.expected.instance.instanceId;
  return async asset => {
    const commandId = randomUUID();
    const client = await connectLocal({ instanceId, instanceRoot: root });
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

async function reusableCopy(copyRoot: string, attachment: MessageAttachment, digest: string,
  expectedSessionId: string | undefined, expectedTokenDigest: string | undefined, now: number) {
  const fileName = safeName(attachment.name);
  for (const record of await listLeaseRecords(copyRoot)) {
    if (record.expiresAtMs <= now) {
      await removeLeaseFiles(copyRoot, record);
      continue;
    }
    if (record.digest !== digest || record.name !== fileName || record.sessionId !== expectedSessionId ||
        record.tokenDigest !== expectedTokenDigest) continue;
    if (record.engineLeasePath) {
      const [leaseFile, leaseMeta] = await Promise.all([
        statOrMissing(record.engineLeasePath),
        statOrMissing(record.engineLeasePath + '.json'),
      ]);
      if (!leaseFile || !leaseMeta) {
        await removeLeaseFiles(copyRoot, record);
        continue;
      }
    }
    const copyInfo = await statOrMissing(record.copyPath);
    if (!copyInfo || copyInfo.size !== attachment.byteLength || await digestOf(record.copyPath) !== digest) {
      await removeLeaseFiles(copyRoot, record);
      continue;
    }
    return record;
  }
  return undefined;
}

async function readOnlyCopy(treeDirectory: string, instanceRoot: string, localPath: string, digest: string,
  attachment: MessageAttachment, options: PrepareAttachmentOptions): Promise<{ path?: string; notLocal?: true }> {
  const copyRoot = join(treeDirectory, 'attachments');
  const now = (options.now ?? Date.now)();
  const tokenDigest = tokenDigestOf(options.environment?.RAWDESK_SESSION_TOKEN);
  const existing = await reusableCopy(copyRoot, attachment, digest, options.sessionId, tokenDigest, now);
  if (existing) {
    scheduleLeaseExpiry(copyRoot, existing, now);
    return { path: existing.copyPath };
  }

  let leaseId: string = randomUUID();
  let expiresAtMs = now + defaultLeaseMs;
  let engineLeasePath: string | undefined;
  let source = localPath;
  const requester = engineLeaseRequester(instanceRoot, options);
  if (requester) {
    const chunk = await requester(attachment.asset);
    if (chunk.pathUnavailableReason === 'sessionOnAnotherInstance') return { notLocal: true };
    if (chunk.pathUnavailableReason || !chunk.readOnlyCopy) {
      throw new Error('Read-only copy unavailable: ' + (chunk.pathUnavailableReason ?? 'missingCopy'));
    }
    leaseId = chunk.readOnlyCopy.leaseId;
    expiresAtMs = chunk.readOnlyCopy.expiresAtMs;
    engineLeasePath = chunk.readOnlyCopy.path;
    if (await statOrMissing(engineLeasePath)) {
      if (await digestOf(engineLeasePath) !== digest) {
        throw new Error(`Leased attachment digest mismatch for ${digest}`);
      }
      source = engineLeasePath;
    }
  }

  const fileName = safeName(attachment.name);
  const leaseDir = join(copyRoot, leaseId);
  const copyPath = join(leaseDir, fileName);
  await mkdir(leaseDir, { recursive: true, mode: 0o700 });
  await copyFile(source, copyPath);
  await chmod(copyPath, 0o400);
  const record: TreeLeaseRecord = {
    leaseId, digest, byteLength: attachment.byteLength, name: fileName, copyPath, expiresAtMs,
    ...(options.sessionId !== undefined && { sessionId: options.sessionId }),
    ...(tokenDigest !== undefined && { tokenDigest }),
    ...(engineLeasePath !== undefined && { engineLeasePath }),
  };
  await writeFile(join(copyRoot, leaseId + '.json'), JSON.stringify(record), { mode: 0o600 });
  scheduleLeaseExpiry(copyRoot, record, now);
  return { path: copyPath };
}

/** Undefined when no input carries attachments, so the vendor input stays exactly as before. */
export async function prepareAttachments(checkpointFile: string, inputs: readonly unknown[], imageMode: ImageMode,
  options: PrepareAttachmentOptions): Promise<PreparedInputs | undefined> {
  if (!inputs.some(attachmentsOf)) return;
  const treeDirectory = dirname(checkpointFile);
  const instanceRoot = resolve(treeDirectory, '..', '..');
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
      const copy = await readOnlyCopy(treeDirectory, instanceRoot, local.path, local.digest, attachment, options);
      if (copy.notLocal || !copy.path) { attachments.push({ name, mediaType, byteLength, asset, note: notLocal }); continue; }
      const format = imageFormats[mediaType];
      const canInline = imageMode !== 'none' && format !== undefined &&
        base64Length(byteLength) <= inlineImageLimit && images.length < inlineImageMaxCount &&
        format(await readRange(local.path, 0, 16));
      if (canInline) {
        if (imageMode === 'path') images.push({ mediaType, path: copy.path });
        else images.push({ mediaType, path: copy.path, data: (await readFile(local.path)).toString('base64') });
      }
      attachments.push({ name, mediaType, byteLength, path: copy.path, ...(canInline && { shownAsImage: true }) });
    }
    shown.push({ ...input as object, attachments });
  }
  return { inputs: shown, images };
}
