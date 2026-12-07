import { readFileSync, unwatchFile, watchFile } from 'node:fs';
import type { BroadcastChannel } from 'node:worker_threads';
import { join } from 'node:path';
import type { PriceTable } from '@rawdesk/budget/settle';
import type { ExecutionScope, RoleAddress } from '@rawdesk/contracts/base';
import type { HarnessSelection, RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { WindowReservation } from '@rawdesk/contracts/round';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { readAccountBinding, readRegisteredAccount } from '@rawdesk/occupancy/accounts';
import { occupancyOf } from '@rawdesk/occupancy/close-worker';
import { canAppointRole } from '@rawdesk/organization/workers';
import { openReminder, organizationName } from '@rawdesk/owner-inbox/system-messages';

export interface LegacyExecutionConfig {
  executable: string;
  configDir: string;
  model: string;
  accountRef: string;
  accountConfigVersion: string;
  driverVersion: string;
  currency: string;
  estimatedMicros: number;
  estimateSource: string;
  windows: WindowReservation[];
  priceTable?: PriceTable;
  // Installed profile for this model. No capacity is inferred from a vendor name.
  contextCapacity?: { model: string; contextTokens: number; outputReserveTokens: number; estimateMarginTokens: number };
  estimatedCredits?: { currency: string; amount: number };
  // References to the injection port and their destination environment names.
  credentials?: Record<string, Record<string, string>>;
}

type ExecutionDocument = Record<string, unknown> & {
  accounts?: Record<string, Partial<LegacyExecutionConfig> & { driverId?: string; authMode?: string; sharedRoot?: string }>;
};
type Cached = { document?: ExecutionDocument; legacy?: LegacyExecutionConfig; error?: unknown };
const configurations = new Map<string, Cached>();

export function refreshExecutionConfig(root: string) {
  const value: Cached = {};
  try {
    const document = JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8'));
    if (document && typeof document === 'object' && !Array.isArray(document)) {
      value.document = document;
      const legacy = parseProfile(document);
      if (legacy) value.legacy = legacy;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') value.error = error;
  }
  configurations.set(root, value);
  return value;
}

// The main thread watches for external edits. Each writer subscribes before loading its cache.
export function watchExecutionConfig(root: string, channel: BroadcastChannel, pollInterval?: number) {
  const path = join(root, 'execution.json');
  const refresh = () => { refreshExecutionConfig(root); };
  const publish = () => { refresh(); channel.postMessage('changed'); };
  channel.onmessage = refresh;
  if (pollInterval !== undefined) watchFile(path, { persistent: false, interval: pollInterval }, publish);
  refresh();
  return { publish, close() {
    if (pollInterval !== undefined) unwatchFile(path, publish);
    channel.close();
  } };
}

function cachedConfig(root: string) {
  const cached = configurations.get(root) ?? refreshExecutionConfig(root);
  if (cached.error) throw cached.error;
  return cached;
}

export function readLegacyExecutionConfig(root: string): LegacyExecutionConfig | undefined {
  return cachedConfig(root).legacy;
}

function parseProfile(document: object): LegacyExecutionConfig | undefined {
  const { executable, configDir, model, accountRef, accountConfigVersion, driverVersion, currency, estimatedMicros,
    estimateSource, windows, priceTable, credentials, contextCapacity, estimatedCredits } = document as LegacyExecutionConfig;
  if (![executable, configDir, model, accountRef, accountConfigVersion, driverVersion, currency, estimateSource]
    .every(value => typeof value === 'string' && value.length > 0) ||
    !Number.isSafeInteger(estimatedMicros) || estimatedMicros < 0 || !Array.isArray(windows)) return;
  if (estimatedCredits !== undefined && (!estimatedCredits || typeof estimatedCredits.currency !== 'string' || !estimatedCredits.currency ||
      !Number.isSafeInteger(estimatedCredits.amount) || estimatedCredits.amount < 0)) return;
  return { executable, configDir, model, accountRef, accountConfigVersion, driverVersion, currency, estimatedMicros,
    estimateSource, windows, ...(contextCapacity && { contextCapacity }), ...(estimatedCredits && { estimatedCredits }), ...(priceTable !== undefined && { priceTable }), ...(credentials !== undefined && { credentials }) };
}

export type LaunchProfile = LegacyExecutionConfig & { authMode?: RegisteredAccount['registration']['authMode'];
  account?: RegisteredAccount; officialDefaultModel?: boolean; sharedRoot?: string };

// Config refs select holder-installed profiles. Public commands never supply executable paths.
export function explicitProfile(root: string, account: RegisteredAccount, selection: HarnessSelection,
  local?: LegacyExecutionConfig): LaunchProfile | undefined {
  const { configRef, driverId, authMode } = account.registration;
  const { document } = cachedConfig(root);
  if (!document) return;
  const entry = Object.hasOwn(document.accounts ?? {}, configRef) ? document.accounts?.[configRef] : undefined;
  if (entry?.authMode !== undefined && entry.authMode !== authMode) return;
  const identity = { accountRef: account.accountRef, accountConfigVersion: String(account.version) };
  // Stage-1 execution.json stored the single subscription at the document root.
  const profile = entry?.driverId === driverId ? parseProfile({ ...entry, ...identity, model: selection.model ?? entry.model ?? (selection.model === null ? 'official-default' : undefined) }) :
    driverId === 'claude' && authMode === 'subscription' && local?.configDir === configRef ? local : undefined;
  if (!profile) return;
  return { ...profile, ...identity, account, authMode, model: selection.model ?? profile.model,
    ...((selection.model === null || selection.model === undefined && profile.model === 'official-default') && { officialDefaultModel: true }), ...(entry?.sharedRoot && { sharedRoot: entry.sharedRoot }) };
}

function sameCompany(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope) {
  return tx.company.companyId === scope.companyId && role.companyId === scope.companyId &&
    role.deviceId === tx.company.deviceId && role.instanceId === tx.company.instanceId;
}

export function legacyAccountSelection(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope,
  config: LegacyExecutionConfig | undefined): HarnessSelection | undefined {
  if (!config || !sameCompany(tx, role, scope) || !canAppointRole(tx, role)) return;
  const company = tx.readRow({ domain: 'organization.company', id: role.companyId })?.value;
  const definition = tx.readRow({ domain: 'organization.role', id: role.roleId })!.value;
  const originalBusiness = company?.businessId;
  if (scope.scope === 'company' ? definition.businessId !== undefined :
    scope.businessId !== originalBusiness || (definition.businessId !== undefined && definition.businessId !== originalBusiness)) return;

  const { current } = occupancyOf(tx, role, false);
  const presetRole = typeof company?.presetId === 'string' && definition.presetId === company.presetId;
  const previouslyUsingLegacy = current?.accountRef === config.accountRef &&
    (current.businessId === originalBusiness || (scope.scope === 'company' && current.businessId === undefined));
  // These unregistered Stage-1 presets used the single Claude subscription.
  if (presetRole || previouslyUsingLegacy) return { accountRef: config.accountRef, driverId: 'claude', model: config.model };
}

export function resolveAccountConfig(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope,
  legacy: LegacyExecutionConfig | undefined) {
  if (!sameCompany(tx, role, scope)) return { source: 'missing' } as const;
  const binding = readAccountBinding(tx, role, scope);
  if (binding) {
    const registered = readRegisteredAccount(tx, binding.selection.accountRef);
    if (!registered) return { source: 'unavailable', binding } as const;
    if (registered.suspectedIdentitySourceRef) {
      return { source: 'suspectedIdentityChange', binding, ...registered } as const;
    }
    return { source: 'explicit', binding, account: registered.account } as const;
  }
  const selection = legacyAccountSelection(tx, role, scope, legacy);
  if (legacy && selection) {
    return { source: 'legacy', selection, config: legacy,
      execution: { deviceId: tx.company.deviceId, instanceId: tx.company.instanceId }, version: 0 } as const;
  }
  return { source: 'missing' } as const;
}

// Reuse the Stage-1 item identity so repeated wakes and upgrade do not file a
// second notice. The wake remains pending and the mailbox is untouched.
export function missingAccountNotice(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope) {
  const { businessId } = scope;
  const kind = 'execution.accountMissing';
  const itemId = JSON.stringify([kind, businessId ?? null, role.roleId]);
  const ref = { domain: 'owner-inbox.item', id: itemId };
  if (tx.readRow(ref)?.value.status === 'open') return { rows: [] };
  const name = organizationName(tx, 'role', role.roleId) ?? '这个岗位';
  const notice = { itemId, sourceId: itemId, kind, body: name + ' 还没连上 Agent，暂时不能开始工作。', status: 'open' as const,
    sourceRole: role, conversationId: 'owner/' + role.roleId };
  const item: InboxItem<'wire'> = businessId !== undefined ? { ...notice, businessId, visibility: 'business' } :
    { ...notice, scope: 'company', companyId: role.companyId, visibility: 'company' };
  return openReminder(tx, item, { roleId: role.roleId, ...scope });
}
