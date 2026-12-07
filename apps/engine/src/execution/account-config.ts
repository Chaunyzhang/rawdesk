import { readFileSync, unwatchFile, watchFile } from 'node:fs';
import type { BroadcastChannel } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { join, win32 } from 'node:path';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import type { PriceTable } from '@rawdesk/budget/settle';
import type { ExecutionScope, RoleAddress } from '@rawdesk/contracts/base';
import type { AgentRef, HarnessSelection, LocalAgent, LoginObservationCapabilities, RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { WindowReservation } from '@rawdesk/contracts/round';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { readAppointmentBinding, readRegisteredAccount, sameAgent } from '@rawdesk/occupancy/accounts';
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
  localAgents?: LocalAgent[];
  agentBalances?: Record<string, Pick<AccountBudgetState, 'ordinaryUsageAllowed' | 'credits'>>;
  agentLoginObservations?: Record<string, { sourceRef: string; observedAtMs: number; capabilities: LoginObservationCapabilities }>;
  agentSubjects?: Record<string, { subjectId: string; sourceRef: string }>;
  accounts?: Record<string, Partial<LegacyExecutionConfig> & { driverId?: string; authMode?: string; sharedRoot?: string; discovered?: boolean }>;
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
export function watchExecutionConfig(root: string, channel: BroadcastChannel, pollInterval?: number, updated?: (configChanged: boolean) => void) {
  const path = join(root, 'execution.json');
  const installations = (cached: Cached) => Array.isArray(cached.document?.localAgents) && cached.document.localAgents.map(agent => ({
    registration: agent?.registration, executable: agent?.executable, configDir: agent?.configDir, available: agent?.state !== 'unavailable',
  }));
  let previous = refreshExecutionConfig(root);
  const refresh = () => {
    const next = refreshExecutionConfig(root);
    if (next.error) return;
    const configChanged = !isDeepStrictEqual(previous.legacy, next.legacy) ||
      !isDeepStrictEqual(previous.document?.accounts, next.document?.accounts) ||
      !isDeepStrictEqual(installations(previous), installations(next));
    previous = next;
    updated?.(configChanged);
  };
  const publish = () => { refresh(); channel.postMessage('changed'); };
  channel.onmessage = refresh;
  if (pollInterval !== undefined) watchFile(path, { persistent: false, interval: pollInterval }, publish);
  const startup = updated && !previous.error ? setImmediate(updated, false) : undefined;
  return { publish, close() {
    if (startup) clearImmediate(startup);
    if (pollInterval !== undefined) unwatchFile(path, publish);
    channel.close();
  } };
}

// A single subscription refreshes account evidence and wakes rounds waiting for a local profile.
export function watchRoundProfiles(root: string, channel: BroadcastChannel, wake: () => void,
  refresh: (configChanged: boolean) => boolean = changed => changed) {
  const profiles = watchExecutionConfig(root, channel, undefined, configChanged => {
    if (refresh(configChanged)) wake();
  });
  return { ...profiles, rescanned: profiles.publish };
}

function cachedConfig(root: string) {
  const cached = configurations.get(root) ?? refreshExecutionConfig(root);
  if (cached.error) throw cached.error;
  return cached;
}

export function readLegacyExecutionConfig(root: string): LegacyExecutionConfig | undefined {
  return cachedConfig(root).legacy;
}

export function installedAgent(root: string, ref: AgentRef) {
  const list = cachedConfig(root).document?.localAgents;
  return Array.isArray(list) ? list.find(a => sameAgent(a.registration, ref)) : undefined;
}

export function legacyLogin(root: string, installed: LocalAgent) {
  const legacy = readLegacyExecutionConfig(root);
  if (installed.registration.driverId === 'claude' && legacy)
    return { registration: { ...installed.registration, configRef: legacy.configDir }, legacyLoginRef: legacy.accountRef };
}

// Only directory-valued legacy references follow native path rules. Named slots stay exact.
function sameLoginDirectory(a: string, b: string) {
  return a === b || process.platform === 'win32' && win32.isAbsolute(a) && win32.isAbsolute(b) && win32.relative(a, b) === '';
}

export function defaultLogin(root: string, installed: LocalAgent): { registration: LocalAgent['registration']; legacyLoginRef?: string } {
  const legacy = legacyLogin(root, installed);
  return legacy && sameLoginDirectory(legacy.registration.configRef, installed.configDir) ? legacy : { registration: installed.registration };
}

export function discoveredLogin(root: string, login: RegisteredAccount) {
  const agent = installedAgent(root, login.registration);
  if (!agent || agent.registration.authMode !== login.registration.authMode || agent.registration.configRef !== login.registration.configRef &&
      !sameLoginDirectory(defaultLogin(root, agent).registration.configRef, login.registration.configRef)) return;
  const key = agent.registration.configRef;
  const document = cachedConfig(root).document;
  const evidence = document?.agentLoginObservations?.[key];
  const capabilities = evidence && evidence.sourceRef === agent.observation?.sourceRef &&
    evidence.observedAtMs === agent.observation?.observedAtMs ? evidence.capabilities : undefined;
  return { agent, capabilities, legacyReady: document?.agentLoginObservations === undefined && agent.state === 'available',
    subject: document?.agentSubjects?.[key], balance: document?.agentBalances?.[key] };
}

export function selectLocalLogin(root: string, tx: TransactionReader, ref: AgentRef, previous?: HarnessSelection) {
  const installed = installedAgent(root, ref);
  if (!installed || installed.state === 'unavailable') return;
  if (previous) {
    const known = readRegisteredAccount(tx, previous.accountRef);
    if (known && sameAgent(known.account.registration, ref)) return { registration: known.account.registration };
    const legacy = legacyLogin(root, installed);
    if (!known && legacy?.legacyLoginRef === previous.accountRef) return legacy;
  }
  return defaultLogin(root, installed);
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
  if (entry?.discovered && Array.isArray(document.localAgents)) {
    const installed = installedAgent(root, account.registration);
    if (!installed || installed.state === 'unavailable') return;
  }
  if (entry?.authMode !== undefined && entry.authMode !== authMode) return;
  const identity = { accountRef: account.accountRef, accountConfigVersion:
    !entry && local?.accountRef === account.accountRef ? local.accountConfigVersion : String(account.version) };
  // Stage-1 execution.json stored the single subscription at the document root.
  const profile = entry?.driverId === driverId ? parseProfile({ ...entry, ...identity, model: selection.model ?? entry.model ?? (selection.model === null ? 'official-default' : undefined) }) :
    driverId === 'claude' && authMode === 'subscription' && local && sameLoginDirectory(local.configDir, configRef) ? local : undefined;
  if (!profile) return;
  return { ...profile, ...identity, account, authMode, model: selection.model ?? profile.model,
    ...((selection.model === null || selection.model === undefined && profile.model === 'official-default') && { officialDefaultModel: true }), ...(entry?.sharedRoot && { sharedRoot: entry.sharedRoot }) };
}

function sameWorld(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope) {
  return tx.world.worldId === scope.worldId && role.worldId === scope.worldId &&
    role.deviceId === tx.world.deviceId && role.instanceId === tx.world.instanceId;
}

export function legacyAccountSelection(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope,
  config: LegacyExecutionConfig | undefined): HarnessSelection | undefined {
  if (!config || !sameWorld(tx, role, scope) || !canAppointRole(tx, role)) return;
  const world = tx.readRow({ domain: 'organization.world', id: role.worldId })?.value;
  const definition = tx.readRow({ domain: 'organization.role', id: role.roleId })!.value;
  const originalBusiness = world?.businessId;
  if (scope.scope === 'world' ? definition.businessId !== undefined :
    scope.businessId !== originalBusiness || (definition.businessId !== undefined && definition.businessId !== originalBusiness)) return;

  const { current } = occupancyOf(tx, role, false);
  const presetRole = typeof world?.presetId === 'string' && definition.presetId === world.presetId;
  const previouslyUsingLegacy = current?.accountRef === config.accountRef &&
    (current.businessId === originalBusiness || (scope.scope === 'world' && current.businessId === undefined));
  // These unregistered Stage-1 presets used the single Claude subscription.
  if (presetRole || previouslyUsingLegacy) return { accountRef: config.accountRef, driverId: 'claude', model: config.model };
}

export function resolveAccountConfig(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope,
  legacy: LegacyExecutionConfig | undefined) {
  if (!sameWorld(tx, role, scope)) return { source: 'missing' } as const;
  const { binding, appointed } = readAppointmentBinding(tx, role, scope);
  if (appointed && !binding) return { source: 'unavailable', binding, agent: appointed.agent, version: appointed.version, model: appointed.model } as const;
  if (binding) {
    const registered = readRegisteredAccount(tx, binding.selection.accountRef);
    const agent = appointed?.agent;
    if (!registered || agent && !sameAgent(agent, registered.account.registration)) return { source: 'unavailable', binding, agent, version: binding.version, model: binding.selection.model } as const;
    if (registered.suspectedIdentitySourceRef) {
      return { source: 'suspectedIdentityChange', binding, ...registered } as const;
    }
    return { source: 'explicit', binding, account: registered.account } as const;
  }
  const selection = legacyAccountSelection(tx, role, scope, legacy);
  if (legacy && selection) {
    return { source: 'legacy', selection, config: legacy,
      execution: { deviceId: tx.world.deviceId, instanceId: tx.world.instanceId }, version: 0 } as const;
  }
  return { source: 'missing' } as const;
}

// Reuse the Stage-1 item identity so repeated wakes and upgrade do not file a
// second notice. The wake remains pending and the mailbox is untouched.
export function missingAccountNotice(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope, connectedProfileMissing = false) {
  const { businessId } = scope;
  const kind = 'execution.accountMissing';
  const itemId = JSON.stringify([kind, businessId ?? null, role.roleId]);
  const ref = { domain: 'owner-inbox.item', id: itemId };
  if (tx.readRow(ref)?.value.status === 'open') return { rows: [] };
  const name = organizationName(tx, 'role', role.roleId) ?? '这个岗位';
  const body = connectedProfileMissing ? name + ' 还没连上 Agent，暂时不能开始工作。' : name + '还没选 Agent。选好后就能开工。';
  const notice = { itemId, sourceId: itemId, kind, body, status: 'open' as const,
    sourceRole: role, conversationId: 'owner/' + role.roleId };
  const item: InboxItem<'wire'> = businessId !== undefined ? { ...notice, businessId, visibility: 'business' } :
    { ...notice, scope: 'world', worldId: role.worldId, visibility: 'world' };
  return openReminder(tx, item, { roleId: role.roleId, ...scope });
}
