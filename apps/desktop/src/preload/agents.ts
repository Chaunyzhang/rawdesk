import { contextBridge, ipcRenderer, type IpcRenderer } from 'electron';

// One read-only channel: the icons of the agent apps installed on this machine (Claude, Codex, Antigravity).
export const agentChannels = {
  icons: 'agents:icons',
} as const;

export const agentGlobal = 'rawdeskAgents';

// harness id -> PNG data URL; a harness whose app is not installed is absent.
export type AgentIcons = Partial<Record<'claude' | 'codex' | 'agy', string>>;

export interface AgentApi {
  icons(): Promise<AgentIcons>;
}

declare global {
  interface Window {
    [agentGlobal]: AgentApi;
  }
}

export function createAgentApi(ipc: Pick<IpcRenderer, 'invoke'>): AgentApi {
  return { icons: () => ipc.invoke(agentChannels.icons) };
}

export function exposeAgentApi(): void {
  contextBridge.exposeInMainWorld(agentGlobal, createAgentApi(ipcRenderer));
}
