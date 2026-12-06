import { contextBridge, ipcRenderer, type IpcRenderer } from 'electron';

// Picking files for the chat box. The main process shows the system file dialog; the desk gets back full paths
// and writes them into the message as `@/path`, so the agent (on the same machine) can read them. Nothing is uploaded.
export const fileChannels = {
  pick: 'files:pick',
} as const;

export const fileGlobal = 'rawdeskFiles';

export interface FileApi {
  // Full paths of the picked files; empty when the owner cancels.
  pick(): Promise<string[]>;
}

declare global {
  interface Window {
    [fileGlobal]: FileApi;
  }
}

export function createFileApi(ipc: Pick<IpcRenderer, 'invoke'>): FileApi {
  return { pick: () => ipc.invoke(fileChannels.pick) };
}

export function exposeFileApi(): void {
  contextBridge.exposeInMainWorld(fileGlobal, createFileApi(ipcRenderer));
}
