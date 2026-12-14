import { contextBridge, ipcRenderer } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type { CommandError, WorldChange, Receipt, RegisteredWorkspaceRoot, WorkspaceRef } from '@rawdesk/contracts/base';
import type { UpdateLookup, UpdateStatus } from '@rawdesk/contracts/update';
import type { Outcome } from './mail.js';

// Channels the new desk reaches besides mail, owner and the four views in preload.ts. Their names match
// organizationChannels in main/shell.ts, runtimeChannels in main/runtime-route.ts and the '<view>:query' /
// '<view>:command' channels that main.ts mounts; the main process checks every method against its catalog.

type ViewRequest = { method: string; target: unknown; params: unknown; expectedVersion?: number; commandId?: string };

export interface ViewApi {
  query(request: ViewRequest): Promise<Outcome<unknown>>;
  command(request: ViewRequest & { commandId: string }): Promise<Receipt<Record<string, unknown>>>;
}

// A folder the owner picked in the system dialog, as the WorkspaceRef requests carry, plus its local path for display.
export interface PickedFolder {
  ref: WorkspaceRef;
  path: string;
}

export interface OrganizationApi extends ViewApi {
  // Folder picker for a workspace root of an existing company; undefined when cancelled.
  chooseFolder(): Promise<Outcome<RegisteredWorkspaceRoot | undefined>>;
  // Folder picker for any folder a request names. Inside a registered root it resolves to that root and the path
  // under it (the deepest root wins); anywhere else the folder is registered as a new root. Undefined when cancelled.
  pickFolder(): Promise<Outcome<PickedFolder | undefined>>;
  folders(): Promise<RegisteredWorkspaceRoot[]>;
}

export interface RuntimeApi {
  followWorld?(worldId: string, change: (value: WorldChange) => void, closed: (error?: CommandError) => void): () => void;
  watermark(worldId: string): Promise<Outcome<{ engineLaunchId: string; commitSequence: number }>>;
  status(): Promise<{ desktopBuild?: string; status: Outcome<UpdateStatus> }>;
  rollback(commandId: string, params: UpdateLookup): Promise<Receipt<UpdateStatus> | { error: CommandError }>;
}

const view = (name: string): ViewApi => ({
  query: request => ipcRenderer.invoke(`${name}:query`, request),
  command: request => ipcRenderer.invoke(`${name}:command`, request),
});

const organizationApi: OrganizationApi = {
  query: request => ipcRenderer.invoke('organization:query', request),
  command: request => ipcRenderer.invoke('organization:command', request),
  chooseFolder: () => ipcRenderer.invoke('organization:choose-folder'),
  pickFolder: () => ipcRenderer.invoke('organization:pick-folder'),
  folders: () => ipcRenderer.invoke('organization:folders'),
};

const runtimeApi: RuntimeApi = {
  followWorld(worldId, change, closed) {
    const token = crypto.randomUUID();
    let active = true;
    const update = (_: IpcRendererEvent, key: string, value: WorldChange) => {
      if (active && key === token && value.worldId === worldId) change(value);
    };
    const end = (_: IpcRendererEvent, key: string, error?: CommandError) => {
      if (key === token && active) { detach(); closed(error); }
    };
    function detach() {
      active = false;
      ipcRenderer.removeListener('runtime:change', update);
      ipcRenderer.removeListener('runtime:closed', end);
    }
    ipcRenderer.on('runtime:change', update);
    ipcRenderer.on('runtime:closed', end);
    void ipcRenderer.invoke('runtime:follow', token, worldId).catch(() => {
      if (active) { detach(); closed(); }
    });
    return () => {
      if (!active) return;
      detach();
      void ipcRenderer.invoke('runtime:unfollow', token).catch(() => {});
    };
  },
  watermark: worldId => ipcRenderer.invoke('runtime:watermark', worldId),
  status: () => ipcRenderer.invoke('runtime:status'),
  rollback: (commandId, params) => ipcRenderer.invoke('runtime:rollback', commandId, params),
};

declare global {
  interface Window {
    rawdeskOrganization: OrganizationApi;
    rawdeskHarness: ViewApi;
    rawdeskCollaboration: ViewApi;
    rawdeskRuntime: RuntimeApi;
  }
}

export function exposeDeskApis(): void {
  contextBridge.exposeInMainWorld('rawdeskOrganization', organizationApi);
  contextBridge.exposeInMainWorld('rawdeskHarness', view('harness'));
  contextBridge.exposeInMainWorld('rawdeskCollaboration', view('collaboration'));
  contextBridge.exposeInMainWorld('rawdeskRuntime', runtimeApi);
}
