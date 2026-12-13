import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { BrowserWindow, dialog, shell as desktop, type OpenDialogOptions } from 'electron';
import type { CommandError, MessageAttachment, WorldAddress } from '@rawdesk/contracts/base';
import { fileChannels, type AttachmentSource } from '../preload/files.js';
import type { Outcome } from '../preload/mail.js';
import type { Shell } from './shell.js';

const options: OpenDialogOptions = { title: '选文件', buttonLabel: '放进对话', properties: ['openFile', 'multiSelections'] };
// Account profiles usually live in hidden folders (~/.rawdesk-claude), so hidden folders are shown.
const directory: OpenDialogOptions = { title: '选择目录', buttonLabel: '选择', properties: ['openDirectory', 'createDirectory', 'showHiddenFiles'] };

// Attachments go to the engine (artifacts.upload) in pieces, and the message carries the attachment it returns.
// The engine keeps the file once per content in the company's world; the Agent gets a read-only copy or the image.
export const attachmentLimit = 50 * 1024 * 1024;
const piece = 256 * 1024;
// Shown inline in the chat. Larger pictures show as a file card.
export const previewLimit = 20 * 1024 * 1024;

// The formats shown as pictures, by their first bytes. A file that only claims one of these is sent as a plain file.
const images: Record<string, (b: Uint8Array) => boolean> = {
  'image/png': b => [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((x, i) => b[i] === x),
  'image/jpeg': b => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  'image/gif': b => ['GIF87a', 'GIF89a'].includes(Buffer.from(b.subarray(0, 6)).toString('latin1')),
  'image/webp': b => Buffer.from(b.subarray(0, 4)).toString('latin1') === 'RIFF' && Buffer.from(b.subarray(8, 12)).toString('latin1') === 'WEBP',
};
const byExtension: Record<string, string> = {
  '.pdf': 'application/pdf', '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.json': 'application/json',
  '.html': 'text/html', '.zip': 'application/zip', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};
const mediaPattern = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

export function mediaTypeOf(bytes: Uint8Array, declared: string | undefined, name: string): string {
  const sniffed = Object.entries(images).find(([, magic]) => magic(bytes))?.[0];
  if (sniffed) return sniffed;
  const type = (declared ?? '').toLowerCase().split(';')[0]!.trim();
  if (type && !images[type] && mediaPattern.test(type) && type.length <= 127) return type;
  return byExtension[extname(name).toLowerCase()] ?? 'application/octet-stream';
}

// A name the engine accepts: no folders or NUL, at most 255 characters.
export const attachmentName = (name: string) => name.replace(/[/\\\u0000]/g, '_').trim().slice(0, 255) || '附件';

type Client = { command(request: never): Promise<unknown>; query(request: never): Promise<unknown> };
const failed = (code: CommandError['code'], location: string): { error: CommandError } =>
  ({ error: { code, location, retry: 'correctInput', correlationId: randomUUID() } });

async function bytesOf(source: AttachmentSource): Promise<{ bytes: Uint8Array; name: string }> {
  if ('path' in source) {
    const info = await stat(source.path);
    if (!info.isFile()) throw failed('INVALID_ARGUMENT', 'desktop.attachment.path');
    if (info.size > attachmentLimit) throw failed('INVALID_ARGUMENT', 'desktop.attachment.size');
    return { bytes: await readFile(source.path), name: source.name ?? basename(source.path) };
  }
  const bytes = source.bytes instanceof ArrayBuffer ? new Uint8Array(source.bytes)
    : new Uint8Array(source.bytes.buffer, source.bytes.byteOffset, source.bytes.byteLength);
  if (bytes.byteLength > attachmentLimit) throw failed('INVALID_ARGUMENT', 'desktop.attachment.size');
  return { bytes, name: source.name };
}

/** Files kept on this desktop by content, so a picture shows again without asking the engine. */
export function attachmentCache(dir: string) {
  const path = (digest: string) => join(dir, digest);
  return {
    async get(digest: string, length: number) {
      try {
        const bytes = await readFile(path(digest));
        return bytes.length === length && createHash('sha256').update(bytes).digest('hex') === digest ? bytes : undefined;
      } catch { return undefined; }
    },
    async put(digest: string, bytes: Uint8Array) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const staged = path(digest) + '.' + randomUUID() + '.tmp';
      await writeFile(staged, bytes, { mode: 0o600 });
      await rename(staged, path(digest));
    },
  };
}

/** Uploads one file in order, piece by piece, and returns the attachment the message carries. */
export async function uploadAttachment(client: Client, world: WorldAddress, source: AttachmentSource,
  cache = attachmentCache(join(tmpdir(), 'rawdesk-attachments'))): Promise<MessageAttachment> {
  const { bytes, name } = await bytesOf(source);
  const digest = createHash('sha256').update(bytes).digest('hex');
  const fields = { uploadId: randomUUID(), name: attachmentName(name), mediaType: mediaTypeOf(bytes, source.mediaType, name),
    byteLength: bytes.byteLength, digest };
  let attachment: MessageAttachment | undefined;
  for (let offset = 0; offset === 0 || offset < bytes.byteLength; offset += piece) {
    const receipt = await client.command({ protocolMajor: 1, commandId: randomUUID(), method: 'artifacts.upload', target: world,
      params: { ...fields, offset, bytesBase64: Buffer.from(bytes.subarray(offset, offset + piece)).toString('base64') } } as never) as
      { error?: CommandError; result?: { attachment?: MessageAttachment } };
    if (receipt.error) throw { error: receipt.error };
    attachment = receipt.result?.attachment;
  }
  if (!attachment) throw failed('EFFECT_UNKNOWN', 'desktop.attachment.upload');
  await cache.put(digest, bytes).catch(() => undefined);
  return attachment;
}

/** The whole file, from this desktop's copy or read from the engine in 64 KiB ranges and checked against its digest. */
export async function attachmentBytes(client: Client, world: WorldAddress, attachment: MessageAttachment,
  cache = attachmentCache(join(tmpdir(), 'rawdesk-attachments'))): Promise<Buffer> {
  const { digest } = attachment.asset.version;
  const kept = await cache.get(digest, attachment.byteLength);
  if (kept) return kept;
  const parts: Buffer[] = [];
  for (let offset = 0, complete = attachment.byteLength === 0; !complete;) {
    const chunk = await client.query({ protocolMajor: 1, commandId: randomUUID(), method: 'artifacts.read', target: world,
      params: { asset: attachment.asset, offset, length: 64 * 1024 } } as never) as { bytesBase64: string; nextOffset: number; complete: boolean };
    if (chunk.nextOffset <= offset && !chunk.complete) throw failed('EFFECT_UNKNOWN', 'desktop.attachment.read');
    parts.push(Buffer.from(chunk.bytesBase64, 'base64'));
    offset = chunk.nextOffset;
    complete = chunk.complete;
  }
  const bytes = Buffer.concat(parts);
  if (bytes.length !== attachment.byteLength || createHash('sha256').update(bytes).digest('hex') !== digest) {
    throw failed('EFFECT_UNKNOWN', 'desktop.attachment.digest');
  }
  await cache.put(digest, bytes).catch(() => undefined);
  return bytes;
}

/** A picture to show inline, as a data URL built here; undefined for other files and very large pictures. */
export async function attachmentPreview(client: Client, world: WorldAddress, attachment: MessageAttachment, cache = attachmentCache(join(tmpdir(), 'rawdesk-attachments'))) {
  if (!images[attachment.mediaType] || attachment.byteLength > previewLimit) return undefined;
  const bytes = await attachmentBytes(client, world, attachment, cache);
  // The bytes decide, not the declared type, so nothing but these pictures reaches an <img>.
  if (!images[attachment.mediaType]!(bytes)) return undefined;
  return `data:${attachment.mediaType};base64,${bytes.toString('base64')}`;
}

const worldOf = (value: unknown): WorldAddress | undefined => {
  const w = value as Partial<WorldAddress> | null;
  return w && typeof w.deviceId === 'string' && typeof w.instanceId === 'string' && typeof w.worldId === 'string'
    ? { deviceId: w.deviceId, instanceId: w.instanceId, worldId: w.worldId } : undefined;
};

// The system file dialog, attached to the window that asked; uploading, showing and opening attachments.
// `cacheDir` is inside the instance folder.
export function mountFiles(shell: Pick<Shell, 'handle' | 'client'>, cacheDir: string): void {
  const cache = attachmentCache(cacheDir);
  const connected = async () => {
    const local = await shell.client();
    if ('code' in local) throw { error: local };
    return local as unknown as Client;
  };
  shell.handle(fileChannels.pick, async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
    return result.canceled ? [] : result.filePaths;
  });
  shell.handle(fileChannels.pickDirectory, async (event) => {
    const window = BrowserWindow.fromWebContents(event.sender);
    const result = window ? await dialog.showOpenDialog(window, directory) : await dialog.showOpenDialog(directory);
    return result.canceled ? undefined : result.filePaths[0];
  });
  // An Outcome, because a rejected invoke reaches the page without its CommandError.
  shell.handle(fileChannels.upload, async (_, world: unknown, source: AttachmentSource): Promise<Outcome<MessageAttachment>> => {
    const target = worldOf(world);
    if (!target) return { ok: false, error: failed('INVALID_ARGUMENT', 'desktop.attachment.world').error };
    try {
      return { ok: true, value: await uploadAttachment(await connected(), target, source, cache) };
    } catch (reason) {
      const error = (reason as { error?: CommandError } | undefined)?.error;
      return { ok: false, error: error ?? failed(reason instanceof Error && 'code' in reason ? 'INVALID_ARGUMENT' : 'EFFECT_UNKNOWN', 'desktop.attachment.upload').error };
    }
  });
  // Re-read a disk source even if the name and size are unchanged. The engine still
  // authorizes the sender and binds every reference atomically in conversation.send.
  shell.handle(fileChannels.matchesUpload, async (_, world: unknown, source: AttachmentSource, attachment: MessageAttachment) => {
    const target = worldOf(world);
    try {
      const { version, scope } = attachment.asset;
      if (!target || scope.scope !== 'world' || scope.worldId !== target.worldId ||
          version.holder.instanceId !== target.instanceId || version.holder.deviceId !== target.deviceId) return false;
      const { bytes, name } = await bytesOf(source);
      return attachment.name === attachmentName(name) && attachment.byteLength === bytes.byteLength &&
        attachment.mediaType === mediaTypeOf(bytes, source.mediaType, name) &&
        version.digest === createHash('sha256').update(bytes).digest('hex');
    } catch {
      return false;
    }
  });
  shell.handle(fileChannels.preview, async (_, world: unknown, attachment: MessageAttachment) => {
    const target = worldOf(world);
    return target ? attachmentPreview(await connected(), target, attachment, cache).catch(() => undefined) : undefined;
  });
  // Opens a read-only copy with the system's default app; the copy keeps the original name.
  shell.handle(fileChannels.open, async (_, world: unknown, attachment: MessageAttachment) => {
    const target = worldOf(world);
    if (!target) return false;
    const bytes = await attachmentBytes(await connected(), target, attachment, cache);
    const folder = join(cacheDir, 'opened', attachment.asset.version.digest);
    const path = join(folder, attachmentName(attachment.name));
    try { await stat(path); } catch {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(path, bytes, { mode: 0o400 });
      await chmod(path, 0o400);
    }
    return (await desktop.openPath(path)) === '';
  });
}
