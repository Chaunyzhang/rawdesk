import { contextBridge, ipcRenderer, type IpcRenderer, type IpcRendererEvent } from 'electron';

// System notifications for things that need the owner. The engine only records that a notification is due;
// the desk shows it. When the system refuses or cannot show one, the desk shows its own card instead.
export const notifyChannels = {
  show: 'notify:show',
  click: 'notify:click',
  info: 'notify:info',
  openSettings: 'notify:open-settings',
} as const;

export const notifyGlobal = 'rawdeskNotify';

export interface NotifyRequest {
  // Comes back with a click, so the desk can open the matching item.
  tag: string;
  title: string;
  body: string;
  sound: boolean;
}

// shown: the system accepted it. failed: the system refused (permission off, focus mode, error).
// unsupported: this system has no notifications. invalid: the request was not accepted.
export type NotifyResult = 'shown' | 'failed' | 'unsupported' | 'invalid';

export interface NotifyInfo {
  supported: boolean;
  // Whether this system has a notification settings page the desk can open.
  settings: boolean;
}

export interface NotifyApi {
  show(request: NotifyRequest): Promise<NotifyResult>;
  // Calls back with the tag of a clicked notification; returns the unsubscribe function.
  onClick(listener: (tag: string) => void): () => void;
  info(): Promise<NotifyInfo>;
  // Opens the system notification settings page; false when this system has none.
  openSettings(): Promise<boolean>;
}

declare global {
  interface Window {
    [notifyGlobal]: NotifyApi;
  }
}

export function createNotifyApi(ipc: Pick<IpcRenderer, 'invoke' | 'on' | 'removeListener'>): NotifyApi {
  return {
    show: request => ipc.invoke(notifyChannels.show, request),
    onClick: listener => {
      const handler = (_: IpcRendererEvent, tag: unknown) => {
        if (typeof tag === 'string') listener(tag);
      };
      ipc.on(notifyChannels.click, handler);
      return () => {
        ipc.removeListener(notifyChannels.click, handler);
      };
    },
    info: () => ipc.invoke(notifyChannels.info),
    openSettings: () => ipc.invoke(notifyChannels.openSettings),
  };
}

export function exposeNotifyApi(): void {
  contextBridge.exposeInMainWorld(notifyGlobal, createNotifyApi(ipcRenderer));
}
