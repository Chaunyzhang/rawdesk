import { contextBridge, ipcRenderer } from 'electron';
import type { CommandError, Receipt, RegisteredWorkspaceRoot } from '@rawdesk/contracts/base';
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

export interface OrganizationApi extends ViewApi {
  // Folder picker for a workspace root of an existing company; undefined when cancelled.
  chooseFolder(): Promise<Outcome<RegisteredWorkspaceRoot | undefined>>;
  folders(): Promise<RegisteredWorkspaceRoot[]>;
}

export interface RuntimeApi {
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
  folders: () => ipcRenderer.invoke('organization:folders'),
};

const runtimeApi: RuntimeApi = {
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
