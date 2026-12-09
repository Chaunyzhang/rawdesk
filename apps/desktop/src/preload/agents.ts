import { contextBridge, ipcRenderer, type IpcRenderer } from 'electron';
import type { WorldAddress } from '@rawdesk/contracts/base';
import type { Outcome } from './mail.js';

// Read-only channels: the icons of the agent apps installed on this machine (Claude, Codex, Antigravity), the
// agent logins the engine instance can run (no secrets: which agent, its config directory, how it signs in), and the
// models an agent offers for that login (asked from the agent itself). One action: signing an agent in with its own
// login command, which the engine names (agents.login).
export const agentChannels = {
  icons: 'agents:icons',
  logins: 'agents:logins',
  models: 'agents:models',
  login: 'agents:login',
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
  // What the engine last found for an agent it discovered on this machine (loginRequired: installed, not signed in).
  // Absent for a login the profile names without a reading: treat it as usable.
  state?: AgentState;
}

export type AgentState = 'available' | 'loginRequired' | 'exhausted' | 'unknown' | 'unavailable';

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
  // Whether this desktop build can launch an interactive terminal for vendor CLI login.
  canLogin(): boolean;
  // Runs the agent's own login in Terminal (macOS) and resolves when it ends, after the engine has scanned the local
  // agents again. On non-macOS fails with PROTOCOL_UNSUPPORTED carrying the manual login command.
  login(target: WorldAddress, driverId: string): Promise<Outcome<true>>;
}

declare global {
  interface Window {
    [agentGlobal]: AgentApi;
  }
}

export function createAgentApi(ipc: Pick<IpcRenderer, 'invoke'>, platform: NodeJS.Platform = process.platform): AgentApi {
  return {
    icons: () => ipc.invoke(agentChannels.icons),
    logins: () => ipc.invoke(agentChannels.logins),
    models: (driverId) => ipc.invoke(agentChannels.models, driverId),
    canLogin: () => platform === 'darwin',
    login: (target, driverId) => ipc.invoke(agentChannels.login, target, driverId),
  };
}

export function exposeAgentApi(): void {
  contextBridge.exposeInMainWorld(agentGlobal, createAgentApi(ipcRenderer));
}
