import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { MessageAttachment } from '@rawdesk/contracts/base';

// Owner attachments on this round's inputs. The engine dispatched these inputs to this role, which is the
// authorization; the host only reads the content-addressed copy kept by this instance and checks its digest.
// Every attachment gets a read-only copy beside this tree (outside the Git worktree) so the Agent can open it by
// path; png, jpeg, gif and webp up to 5 MiB are also handed to a vendor that takes images. An attachment held by
// another instance keeps only its asset reference: the Agent reads it with artifacts.read.
export type InlineImage = { mediaType: string; data: string };
export type PreparedInputs = { inputs: unknown[]; images: InlineImage[] };

export const inlineImageLimit = 5 * 1024 * 1024;
const inlineTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const notLocal = 'Held by another instance: read it with the artifacts_read tool and this asset.';

const attachmentsOf = (input: unknown): MessageAttachment[] | undefined => {
  const list = (input as { attachments?: unknown } | null)?.attachments;
  return Array.isArray(list) && list.length ? list as MessageAttachment[] : undefined;
};

// A file name the Agent can see, without directories or control characters.
const safeName = (name: string) => name.replace(/[/\\\u0000-\u001f]/g, '_').replace(/^\.+/, '_').slice(0, 200) || 'attachment';

async function kept(instanceRoot: string, attachment: MessageAttachment) {
  const { scope, version } = attachment.asset;
  const path = join(instanceRoot, 'worlds', 'world-' + encodeURIComponent(scope.worldId), 'artifacts', 'attachments', version.digest);
  try {
    if ((await stat(path)).size !== attachment.byteLength) return;
    const bytes = await readFile(path);
    return createHash('sha256').update(bytes).digest('hex') === version.digest ? { path, bytes } : undefined;
  } catch { return undefined; }
}

async function readOnlyCopy(treeDirectory: string, source: string, attachment: MessageAttachment) {
  const directory = join(treeDirectory, 'attachments', attachment.asset.version.digest);
  const path = join(directory, safeName(attachment.name));
  try { if ((await stat(path)).size === attachment.byteLength) return path; } catch { /* make it */ }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await copyFile(source, path);
  await chmod(path, 0o400);
  return path;
}

/** Undefined when no input carries attachments, so the vendor input stays exactly as before. */
export async function prepareAttachments(checkpointFile: string, inputs: readonly unknown[], acceptsImages: boolean): Promise<PreparedInputs | undefined> {
  if (!inputs.some(attachmentsOf)) return;
  const treeDirectory = dirname(checkpointFile);
  const instanceRoot = resolve(treeDirectory, '..', '..');
  const images: InlineImage[] = [];
  const shown = [];
  for (const input of inputs) {
    const list = attachmentsOf(input);
    if (!list) { shown.push(input); continue; }
    const attachments = [];
    for (const attachment of list) {
      const { name, mediaType, byteLength, asset } = attachment;
      const local = await kept(instanceRoot, attachment);
      if (!local) { attachments.push({ name, mediaType, byteLength, asset, note: notLocal }); continue; }
      const path = await readOnlyCopy(treeDirectory, local.path, attachment);
      const image = acceptsImages && inlineTypes.has(mediaType) && byteLength <= inlineImageLimit;
      if (image) images.push({ mediaType, data: local.bytes.toString('base64') });
      attachments.push({ name, mediaType, byteLength, path, ...(image && { shownAsImage: true }) });
    }
    shown.push({ ...input as object, attachments });
  }
  return { inputs: shown, images };
}
