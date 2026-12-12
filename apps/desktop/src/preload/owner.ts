import { contextBridge, ipcRenderer, type IpcRenderer } from 'electron';
import type { WorldAddress, Receipt, RoleAddress } from '@rawdesk/contracts/base';
import type {
  GrantSnapshot, InboxItem, InboxSnapshot, ListGrantsParams, ListInboxParams, SetGrantParams, SetLimitParams, SystemMessagePage,
} from '@rawdesk/contracts/owner';
import type { ReadUsageHistoryParams, UsageHistory } from '@rawdesk/contracts/accounting';
import type { BudgetSnapshot, ReadBudgetParams, RoundBinding } from '@rawdesk/contracts/round';
import type { Outcome } from './mail.js';

// The only channels for owner items, budget, usage and grant reads and owner-confirmed changes. No channel signs.
export const ownerChannels = {
  inboxList: 'owner:inbox-list',
  systemMessages: 'owner:system-messages',
  inboxRead: 'owner:inbox-read',
  budget: 'owner:budget',
  usageHistory: 'owner:usage-history',
  grants: 'owner:grants',
  prepare: 'owner:prepare',
  confirm: 'owner:confirm',
} as const;

export const ownerGlobal = 'rawdeskOwner';

// One owner change in the shape of a trusted owner command, without its proof. The main process
// accepts only operations registered with it. expectedVersion is the row version the owner looked at.
export interface OwnerChange<Operation extends string = string, Params extends Record<string, unknown> = Record<string, unknown>> {
  operation: Operation;
  commandId: string;
  company: WorldAddress;
  params: Params;
  expectedVersion: number;
}

export type LimitChange = OwnerChange<'budget.setLimit', Omit<SetLimitParams, 'proof'>>;
export type GrantChange = OwnerChange<'privacy.setGrant', Omit<SetGrantParams, 'proof'>>;

// What the main process will have the owner sign for this change.
export interface OwnerPreview {
  targetId: string;
  targetVersion: number;
  // Canonical JSON of {method, target, params, expectedVersion} and its lowercase SHA-256.
  canonical: string;
  digest: string;
}

// Cancelled means the owner declined the system confirmation and nothing was sent to the engine.
export type OwnerResult = { status: 'cancelled' } | Receipt;

// Either the round a role is running now, or a business picked by the owner.
export type BudgetSource =
  | { role: RoleAddress }
  | { company: WorldAddress; params: ReadBudgetParams };

export interface BudgetView {
  company: WorldAddress;
  // Present when the view follows a role's current round.
  binding?: RoundBinding;
  // Absent when the role has no round and so nothing applies yet.
  snapshot?: BudgetSnapshot;
}

export interface OwnerApi {
  inboxList(company: WorldAddress, params: ListInboxParams): Promise<Outcome<InboxSnapshot>>;
  // The engine's own notices to the owner (a role without an Agent, a failed runtime, a budget alert), apart from the agents' items.
  systemMessages(company: WorldAddress, params: ListInboxParams): Promise<Outcome<SystemMessagePage>>;
  inboxRead(company: WorldAddress, itemId: string): Promise<Outcome<InboxItem>>;
  budget(source: BudgetSource): Promise<Outcome<BudgetView>>;
  // Each round's reconciled usage in a time range, for the statistics page.
  usageHistory(company: WorldAddress, params: ReadUsageHistoryParams): Promise<Outcome<UsageHistory>>;
  // One page of a business's grants with their row versions.
  grants(company: WorldAddress, params: ListGrantsParams): Promise<Outcome<GrantSnapshot>>;
  prepare(change: OwnerChange): Promise<Outcome<OwnerPreview>>;
  // digest is the one shown to the owner. A different change is refused before any challenge.
  confirm(change: OwnerChange, digest: string): Promise<OwnerResult>;
}

declare global {
  interface Window {
    [ownerGlobal]: OwnerApi;
  }
}

export function createOwnerApi(ipc: Pick<IpcRenderer, 'invoke'>): OwnerApi {
  return {
    inboxList: (company, params) => ipc.invoke(ownerChannels.inboxList, company, params),
    systemMessages: (company, params) => ipc.invoke(ownerChannels.systemMessages, company, params),
    inboxRead: (company, itemId) => ipc.invoke(ownerChannels.inboxRead, company, itemId),
    budget: source => ipc.invoke(ownerChannels.budget, source),
    usageHistory: (company, params) => ipc.invoke(ownerChannels.usageHistory, company, params),
    grants: (company, params) => ipc.invoke(ownerChannels.grants, company, params),
    prepare: change => ipc.invoke(ownerChannels.prepare, change),
    confirm: (change, digest) => ipc.invoke(ownerChannels.confirm, change, digest),
  };
}

export function exposeOwnerApi(): void {
  contextBridge.exposeInMainWorld(ownerGlobal, createOwnerApi(ipcRenderer));
}
