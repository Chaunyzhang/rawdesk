import { contextBridge, ipcRenderer, webUtils, type IpcRenderer } from 'electron';
import type { MessageAttachment, WorldAddress } from '@rawdesk/contracts/base';
import type { Outcome } from './mail.js';

// Files for the chat box. The main process shows the system file dialog and returns full paths. Files picked, dropped
// or pasted wait beside the box; on send the main process uploads each one to the engine (artifacts.upload) and the
// message carries the attachments it gets back. A pasted image has no file behind it, so its bytes go instead.
export const fileChannels = {
  pick: 'files:pick',
  pickDirectory: 'files:pick-directory',
  upload: 'files:upload',
  matchesUpload: 'files:matches-upload',
  preview: 'files:preview',
  open: 'files:open',
} as const;

export const fileGlobal = 'rawdeskFiles';

// A file on this machine, or the bytes of one that has none (a screenshot, an image dragged from a page).
export type AttachmentSource =
  | { path: string; name?: string; mediaType?: string }
  | { bytes: ArrayBuffer | Uint8Array; name: string; mediaType?: string };

export interface FileApi {
  // Full paths of the picked files; empty when the owner cancels.
  pick(): Promise<string[]>;
  // Full path of one picked folder on this machine (an account profile, say); nothing is registered. Undefined when cancelled.
  pickDirectory(): Promise<string | undefined>;
  // Full path of a dropped or pasted file on disk; empty when it has none (a pasted screenshot, an image dragged from a page).
  pathOf(file: File): string;
  // Uploads one file to the company's world and returns the attachment to send, or why it could not.
  upload(world: WorldAddress, source: AttachmentSource): Promise<Outcome<MessageAttachment>>;
  // Compare a pending source against the immutable receipt from an interrupted batch.
  matchesUpload(world: WorldAddress, source: AttachmentSource, attachment: MessageAttachment): Promise<boolean>;
  // A png, jpeg, gif or webp attachment as a data URL to show; undefined for other files or when it cannot be read.
  preview(world: WorldAddress, attachment: MessageAttachment): Promise<string | undefined>;
  // Opens a read-only copy with the system's default app.
  open(world: WorldAddress, attachment: MessageAttachment): Promise<boolean>;
}

declare global {
  interface Window {
    [fileGlobal]: FileApi;
  }
}

export function createFileApi(ipc: Pick<IpcRenderer, 'invoke'>, pathOf: (file: File) => string): FileApi {
  return {
    pick: () => ipc.invoke(fileChannels.pick),
    pickDirectory: () => ipc.invoke(fileChannels.pickDirectory),
    pathOf: (file) => {
      try {
        return pathOf(file);
      } catch {
        return '';
      }
    },
    upload: (world, source) => ipc.invoke(fileChannels.upload, world, source),
    matchesUpload: (world, source, attachment) => ipc.invoke(fileChannels.matchesUpload, world, source, attachment),
    preview: (world, attachment) => ipc.invoke(fileChannels.preview, world, attachment),
    open: (world, attachment) => ipc.invoke(fileChannels.open, world, attachment),
  };
}

export function exposeFileApi(): void {
  contextBridge.exposeInMainWorld(fileGlobal, createFileApi(ipcRenderer, (file) => webUtils.getPathForFile(file)));
}
