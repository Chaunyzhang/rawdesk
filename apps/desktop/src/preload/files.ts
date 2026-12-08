import { contextBridge, ipcRenderer, type IpcRenderer } from 'electron';

// Picking files for the chat box. The main process shows the system file dialog; the desk gets back full paths
// and writes them into the message as `@/path`, so the agent (on the same machine) can read them. Nothing is uploaded.
export const fileChannels = {
  pick: 'files:pick',
  pickDirectory: 'files:pick-directory',
} as const;

export const fileGlobal = 'rawdeskFiles';

export interface FileApi {
  // Full paths of the picked files; empty when the owner cancels.
  pick(): Promise<string[]>;
  // Full path of one picked folder on this machine (an account profile, say); nothing is registered. Undefined when cancelled.
  pickDirectory(): Promise<string | undefined>;
}

declare global {
  interface Window {
    [fileGlobal]: FileApi;
  }
}

export function createFileApi(ipc: Pick<IpcRenderer, 'invoke'>): FileApi {
  return { pick: () => ipc.invoke(fileChannels.pick), pickDirectory: () => ipc.invoke(fileChannels.pickDirectory) };
}

export function exposeFileApi(): void {
  contextBridge.exposeInMainWorld(fileGlobal, createFileApi(ipcRenderer));
}
