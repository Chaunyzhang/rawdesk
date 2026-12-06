import { contextBridge, ipcRenderer, type IpcRenderer } from 'electron';

// The only channel for links: the main process opens an http(s) address in the default browser.
export const linkChannels = {
  open: 'link:open',
} as const;

export const linkGlobal = 'rawdeskLinks';

export interface LinkApi {
  // Resolves false when the address is not an allowed http(s) link; nothing is opened then.
  open(url: string): Promise<boolean>;
}

declare global {
  interface Window {
    [linkGlobal]: LinkApi;
  }
}

export function createLinkApi(ipc: Pick<IpcRenderer, 'invoke'>): LinkApi {
  return { open: url => ipc.invoke(linkChannels.open, url) };
}

export function exposeLinkApi(): void {
  contextBridge.exposeInMainWorld(linkGlobal, createLinkApi(ipcRenderer));
}
