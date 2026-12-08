import { contextBridge, ipcRenderer, type IpcRenderer } from 'electron';

// Read-only channels: the icons of the agent apps installed on this machine (Claude, Codex, Antigravity), the
// agent logins the engine instance can run (no secrets: which agent, its config directory, how it signs in), and the
// models an agent offers for that login (asked from the agent itself).
export const agentChannels = {
  icons: 'agents:icons',
  logins: 'agents:logins',
  models: 'agents:models',
} as const;

export const agentGlobal = 'rawdeskAgents';

// harness id -> PNG data URL; a harness whose app is not installed is absent.
export type AgentIcons = Partial<Record<'claude' | 'codex' | 'agy', string>>;

// A login the instance's execution profile names. Registering it as an account (occupancy.registerAccount with this
// configRef) is idempotent: the same directory always yields the same account.
export interface AgentLogin {
  driverId: string;
  configRef: string;
  authMode: 'subscription' | 'apiKey';
}

// A model the agent offers. id is the exact model to store in a role's configuration: an alias such as "sonnet" is
// replaced by the model it points at, so the role keeps its version when the agent moves the alias. aliases are the
// other names that mean this model ("sonnet", "default"); efforts are the reasoning levels it accepts (empty: none).
export interface AgentModel {
  id: string;
  name: string;
  aliases: string[];
  efforts: string[];
  recommended: boolean;
}

export interface AgentApi {
  icons(): Promise<AgentIcons>;
  logins(): Promise<AgentLogin[]>;
  models(driverId: string): Promise<AgentModel[]>;
}

declare global {
  interface Window {
    [agentGlobal]: AgentApi;
  }
}

export function createAgentApi(ipc: Pick<IpcRenderer, 'invoke'>): AgentApi {
  return {
    icons: () => ipc.invoke(agentChannels.icons),
    logins: () => ipc.invoke(agentChannels.logins),
    models: (driverId) => ipc.invoke(agentChannels.models, driverId),
  };
}

export function exposeAgentApi(): void {
  contextBridge.exposeInMainWorld(agentGlobal, createAgentApi(ipcRenderer));
}
