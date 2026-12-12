import { contextBridge, ipcRenderer } from 'electron';
import { exposeAgentApi } from './preload/agents.js';
import { exposeDeskApis } from './preload/desk.js';
import { exposeDiagnosticsApi } from './preload/diagnostics.js';
import { exposeFileApi } from './preload/files.js';
import { exposeLinkApi } from './preload/links.js';
import { exposeMailApi } from './preload/mail.js';
import { exposeNotifyApi } from './preload/notify.js';
import { exposeOwnerApi } from './preload/owner.js';
import type { ApprovalApi } from './renderer/approval/DecisionCard.js';
import type { RulesApi } from './renderer/approval/RuleList.js';
import type { InterventionApi } from './renderer/chat/Intervene.js';
import type { OriginalApi } from './renderer/chat/Originals.js';
import type { TimelineParams, TimelineSnapshot } from '@rawdesk/contracts/original';
import type { RoleAddress } from '@rawdesk/contracts/base';
import type { Outcome } from './preload/mail.js';
import type { RoundsApi } from './renderer/chat/Rounds.js';
import type { WorkApi } from './renderer/work/Workers.js';

// Channel names are '<view>:query' and '<view>:command', the same as in main.ts. The main process accepts
// on each only that view's operations.
const workGlobal = 'rawdeskWork';
const interventionGlobal = 'rawdeskIntervention';
const originalGlobal = 'rawdeskOriginals';
const approvalGlobal = 'rawdeskApproval';

export interface TimelineApi {
  timeline(role: RoleAddress, params: TimelineParams): Promise<Outcome<TimelineSnapshot>>;
}

declare global {
  interface Window {
    [workGlobal]: WorkApi;
    [interventionGlobal]: InterventionApi;
    [originalGlobal]: OriginalApi & RoundsApi & TimelineApi;
    [approvalGlobal]: ApprovalApi & RulesApi;
  }
}

const workApi: WorkApi = {
  query: request => ipcRenderer.invoke('work:query', request),
  command: request => ipcRenderer.invoke('work:command', request),
};

const interventionApi: InterventionApi = {
  query: request => ipcRenderer.invoke('intervention:query', request),
  command: request => ipcRenderer.invoke('intervention:command', request),
};

// Originals and the round activity they come from: the original group's reads.
const originalApi: OriginalApi & RoundsApi & TimelineApi = {
  graph: request => ipcRenderer.invoke('original:query', { ...request, method: 'memory.graph' }),
  timeline: (role, params) => ipcRenderer.invoke('original:query', { method: 'conversation.timeline', target: role, params }),
  rounds: (role, params) => ipcRenderer.invoke('original:query', { method: 'conversation.readRounds', target: role, params }),
};

const approvalApi: ApprovalApi & RulesApi = {
  approval: (company, params) => ipcRenderer.invoke('approval:query', { method: 'approvals.read', target: company, params }),
  rules: company => ipcRenderer.invoke('approval:query', { method: 'approvals.readRules', target: company, params: {} }),
};

exposeMailApi();
exposeLinkApi();
exposeFileApi();
exposeNotifyApi();
exposeAgentApi();
exposeOwnerApi();
exposeDeskApis();
exposeDiagnosticsApi();
contextBridge.exposeInMainWorld(workGlobal, workApi);
contextBridge.exposeInMainWorld(interventionGlobal, interventionApi);
contextBridge.exposeInMainWorld(originalGlobal, originalApi);
contextBridge.exposeInMainWorld(approvalGlobal, approvalApi);
