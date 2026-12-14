import { readFileSync, unwatchFile, watch, watchFile } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import type { BroadcastChannel } from 'node:worker_threads';
import { isDeepStrictEqual } from 'node:util';
import { join } from 'node:path';
import type { AccountBudgetState } from '@rawdesk/budget/reserve';
import type { ExecutionScope, RoleAddress } from '@rawdesk/contracts/base';
import type { AccountRegistration, AgentRef, HarnessSelection, LocalAgent, RegisteredAccount } from '@rawdesk/contracts/harness';
import type { InboxItem } from '@rawdesk/contracts/owner';
import type { WindowReservation } from '@rawdesk/contracts/round';
import type { TransactionReader } from '@rawdesk/command-runtime/ports';
import { readAccountStatus } from '@rawdesk/occupancy/account-status';
import { readAppointmentBinding, readRegisteredAccount, registerAccount, sameAgent } from '@rawdesk/occupancy/accounts';
import { openReminder, organizationName } from '@rawdesk/owner-inbox/system-messages';

export interface ModelCapacitySpec {
  contextTokens: number;
  outputReserveTokens: number;
  estimateMarginTokens: number;
}

export interface ExecutionConfig {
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
  // Installed profile for this model, and optional per-model capacities for this Agent installation.
  contextCapacity?: ModelCapacitySpec & { model: string };
  contextCapacities?: Record<string, ModelCapacitySpec>;
  // References to the injection port and their destination environment names.
  credentials?: Record<string, Record<string, string>>;
}

type ExecutionDocument = Record<string, unknown> & {
  localAgents?: LocalAgent[];
  alternateAgents?: LocalAgent[];
  loginCompletedAt?: Record<string, number>;
  agentBalances?: Record<string, Pick<AccountBudgetState, 'ordinaryUsageAllowed' | 'credits'>>;
  accounts?: Record<string, Partial<ExecutionConfig> & { driverId?: string; authMode?: string; sharedRoot?: string; discovered?: boolean }>;
};
type Cached = { document?: ExecutionDocument; error?: unknown };
const configurations = new Map<string, Cached>();

function readExecutionDocument(root: string): Cached {
  const value: Cached = {};
  try {
    const document = JSON.parse(readFileSync(join(root, 'execution.json'), 'utf8'));
    if (document && typeof document === 'object' && !Array.isArray(document)) {
      value.document = document;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') value.error = error;
  }
  return value;
}

// This switch has its own small instance-level file. A world writer never
// needs the login vault to decide whether to queue a terminal for switching.
export function automaticSince(root: string) {
  try {
    const since = Number(readFileSync(join(root, 'agent-accounts', 'automatic'), 'utf8'));
    if (Number.isSafeInteger(since) && since > 0) return since;
  } catch { /* An absent or unreadable switch is off. */ }
}

export function refreshExecutionConfig(root: string) {
  const value = readExecutionDocument(root);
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
    const configChanged = !isDeepStrictEqual(previous.document?.accounts, next.document?.accounts) ||
      !isDeepStrictEqual(installations(previous), installations(next));
    previous = next;
    updated?.(configChanged);
  };
  const publish = () => { refresh(); channel.postMessage('changed'); };
  channel.onmessage = refresh;
  let watcher: ReturnType<typeof watch> | undefined;
  let fallback = false;
  let closed = false;
  let queued: ReturnType<typeof setImmediate> | undefined;
  function schedule() {
    if (!closed && !queued) queued = setImmediate(() => { queued = undefined; publish(); });
  }
  const recover = () => {
    if (closed || fallback || pollInterval === undefined) return;
    watcher?.close();
    fallback = true;
    watchFile(path, { persistent: false, interval: pollInterval }, schedule);
    schedule();
  };
  if (pollInterval !== undefined) {
    try {
      // The supervisor replaces the file atomically. Watching its inode can miss later changes.
      watcher = watch(root, { persistent: false }, (_, name) => {
        if (!name || name === 'execution.json') schedule();
      });
      watcher.on('error', recover);
      schedule(); // Close the gap between loading the cache and registering the watcher.
    } catch { recover(); }
  }
  const startup = updated && !previous.error ? setImmediate(updated, false) : undefined;
  return { publish, close() {
    closed = true;
    if (queued) clearImmediate(queued);
    if (startup) clearImmediate(startup);
    watcher?.close();
    if (fallback) unwatchFile(path, schedule);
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

function cachedConfig(root: string, fresh = false) {
  const cached = fresh ? readExecutionDocument(root) : configurations.get(root) ?? refreshExecutionConfig(root);
  if (cached.error) throw cached.error;
  return cached;
}

function installedFromDocument(document: ExecutionDocument | undefined, ref: AgentRef) {
  const list = document?.localAgents;
  return Array.isArray(list) ? list.find(a => sameAgent(a.registration, ref)) : undefined;
}

export function installedAgent(root: string, ref: AgentRef, fresh = false) {
  return installedFromDocument(cachedConfig(root, fresh).document, ref);
}

export function defaultLogin(installed: LocalAgent): { registration: LocalAgent['registration'] } {
  return { registration: installed.registration };
}

export function discoveredLogin(root: string, login: RegisteredAccount, fresh = false) {
  const document = cachedConfig(root, fresh).document;
  const installed = installedFromDocument(document, login.registration);
  const agent = installed?.registration.configRef === login.registration.configRef ? installed : document?.alternateAgents?.find(candidate =>
    sameAgent(candidate.registration, login.registration) && candidate.registration.configRef === login.registration.configRef);
  if (!agent || agent.registration.authMode !== login.registration.authMode || agent.registration.configRef !== login.registration.configRef) return;
  const key = agent.registration.configRef;
  return { agent, loginCompletedAt: document?.loginCompletedAt?.[key], balance: document?.agentBalances?.[key] };
}

export function registeredLogin(tx: TransactionReader, agent: AgentRef, loginRef: string) {
  const account = readRegisteredAccount(tx, loginRef)?.account;
  return account && sameAgent(account.registration, agent) ? account : undefined;
}

// Shared loginRef check for agents.login and occupancy.selectAgent on this instance.
export function verifyLocalLogin(root: string, tx: TransactionReader, agent: AgentRef, loginRef: string,
  installed?: LocalAgent): { registration: AccountRegistration; accountRef?: string; profile?: LaunchProfile } | undefined {
  if (installed && installed.state !== 'unavailable') {
    const selected = defaultLogin(installed);
    if (loginRef === registerAccount(tx, selected.registration).result.accountRef) return selected;
  }
  const account = registeredLogin(tx, agent, loginRef);
  if (!account) return;
  const profile = explicitProfile(root, account, { accountRef: loginRef });
  if (!profile) return;
  return { registration: account.registration, accountRef: account.accountRef, profile };
}

export function selectLocalLogin(root: string, tx: TransactionReader, ref: AgentRef, _previous?: HarnessSelection,
  loginRef?: string): { registration: LocalAgent['registration']; accountRef?: string } | undefined {
  const installed = installedAgent(root, ref);
  if (loginRef !== undefined) {
    const resolved = verifyLocalLogin(root, tx, ref, loginRef, installed);
    return resolved && { registration: resolved.registration, ...(resolved.accountRef && { accountRef: resolved.accountRef }) };
  }
  if (!installed || installed.state === 'unavailable') return;
  return defaultLogin(installed);
}

function parseProfile(document: object): ExecutionConfig | undefined {
  const { executable, configDir, model, accountRef, accountConfigVersion, driverVersion, currency, estimatedMicros,
    estimateSource, windows, credentials, contextCapacity, contextCapacities } = document as ExecutionConfig;
  if (![executable, configDir, model, accountRef, accountConfigVersion, driverVersion, currency, estimateSource]
    .every(value => typeof value === 'string' && value.length > 0) ||
    !Number.isSafeInteger(estimatedMicros) || estimatedMicros < 0 || !Array.isArray(windows)) return;
  const capacities = contextCapacities && typeof contextCapacities === 'object' && !Array.isArray(contextCapacities)
    ? contextCapacities : undefined;
  return { executable, configDir, model, accountRef, accountConfigVersion, driverVersion, currency, estimatedMicros,
    estimateSource, windows, ...(contextCapacity && { contextCapacity }), ...(capacities && { contextCapacities: capacities }),
    ...(credentials !== undefined && { credentials }) };
}

export type LaunchProfile = ExecutionConfig & { authMode?: RegisteredAccount['registration']['authMode'];
  account?: RegisteredAccount; officialDefaultModel?: boolean; sharedRoot?: string; reasoningEffort?: string; permissionMode?: string };

// Config refs select holder-installed profiles. Public commands never supply executable paths.
export function explicitProfile(root: string, account: RegisteredAccount, selection: HarnessSelection, fresh = false): LaunchProfile | undefined {
  const { configRef, driverId, authMode } = account.registration;
  const { document } = cachedConfig(root, fresh);
  if (!document) return;
  const entry = Object.hasOwn(document.accounts ?? {}, configRef) ? document.accounts?.[configRef] : undefined;
  if (entry?.discovered && Array.isArray(document.localAgents)) {
    const installed = installedFromDocument(document, account.registration);
    if (!installed || installed.state === 'unavailable') return;
  }
  if (entry?.authMode !== undefined && entry.authMode !== authMode) return;
  const identity = { accountRef: account.accountRef, accountConfigVersion: String(account.version) };
  const profile = entry?.driverId === driverId
    ? parseProfile({ ...entry, ...identity, model: selection.model ?? entry.model ?? (selection.model === null ? 'official-default' : undefined) })
    : undefined;
  if (!profile) return;
  return { ...profile, ...identity, account, authMode, model: selection.model ?? profile.model,
    ...((selection.model === null || selection.model === undefined && profile.model === 'official-default') && { officialDefaultModel: true }), ...(entry?.sharedRoot && { sharedRoot: entry.sharedRoot }),
    ...(typeof selection.reasoningEffort === 'string' && { reasoningEffort: selection.reasoningEffort }),
    ...(typeof selection.permissionMode === 'string' && { permissionMode: selection.permissionMode }) };
}

function sameWorld(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope) {
  return tx.world.worldId === scope.worldId && role.worldId === scope.worldId &&
    role.deviceId === tx.world.deviceId && role.instanceId === tx.world.instanceId;
}

export function resolveAccountConfig(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope) {
  if (!sameWorld(tx, role, scope)) return { source: 'missing' } as const;
  const { binding, appointed } = readAppointmentBinding(tx, role, scope);
  if (appointed && !binding) return { source: 'unavailable', binding, agent: appointed.agent, version: appointed.version, model: appointed.model,
    reasoningEffort: appointed.reasoningEffort, permissionMode: appointed.permissionMode } as const;
  if (binding) {
    const registered = readRegisteredAccount(tx, binding.selection.accountRef);
    const agent = appointed?.agent;
    if (!registered || agent && !sameAgent(agent, registered.account.registration)) return { source: 'unavailable', binding, agent, version: binding.version, model: binding.selection.model } as const;
    if (registered.suspectedIdentitySourceRef) {
      return { source: 'suspectedIdentityChange', binding, ...registered } as const;
    }
    return { source: 'explicit', binding, account: registered.account } as const;
  }
  return { source: 'missing' } as const;
}

// Reuse the Stage-1 item identity so repeated wakes and upgrade do not file a
// second notice. The wake remains pending and the mailbox is untouched.
export const DEFAULT_WINDOW_RESERVED_BPS = 1;

export function windowsForIds(ids: readonly string[], configured: readonly WindowReservation[] = []): WindowReservation[] {
  const byId = new Map(configured.map(w => [w.windowId, w]));
  return [...new Set(ids)].map(windowId => byId.get(windowId) ?? { windowId, reservedBps: DEFAULT_WINDOW_RESERVED_BPS });
}

// Merge driver profile windows with any quota windows already observed or limited on the account.
export function windowsForAccount(
  tx: TransactionReader, db: DatabaseSync | undefined, accountRef: string,
  configured: readonly WindowReservation[], authMode?: string,
): WindowReservation[] {
  if (authMode === 'apiKey') return [...configured];
  const byId = new Map<string, WindowReservation>();
  for (const window of configured) {
    if (!byId.has(window.windowId)) byId.set(window.windowId, window);
  }
  const status = readAccountStatus(tx, accountRef);
  for (const sample of status.windows ?? []) {
    if (!byId.has(sample.windowId)) byId.set(sample.windowId, { windowId: sample.windowId, reservedBps: DEFAULT_WINDOW_RESERVED_BPS });
  }
  if (db) {
    const prefix = JSON.stringify(['accountWindow', accountRef]);
    const lo = prefix.slice(0, -1) + ',';
    const rows = db.prepare(`SELECT DISTINCT value_json->>'$.scope.windowId' AS windowId FROM current_rows
      WHERE domain IN ('budget.limit','budget.ledger') AND id >= ? AND id < ?
      AND value_json->>'$.scope.kind'='accountWindow' AND value_json->>'$.scope.scopeId'=?
      AND json_type(value_json, '$.scope.windowId')='text' ORDER BY windowId`).all(lo, prefix, accountRef);
    for (const row of rows) {
      const windowId = String(row.windowId);
      if (windowId && !byId.has(windowId)) byId.set(windowId, { windowId, reservedBps: DEFAULT_WINDOW_RESERVED_BPS });
    }
  }
  return [...byId.values()];
}

export function missingAccountNotice(tx: TransactionReader, role: RoleAddress, scope: ExecutionScope, connectedProfileMissing = false) {
  const scopeId = scope.scope === 'node' ? scope.scopeId : undefined;
  const kind = 'execution.accountMissing';
  const itemId = JSON.stringify([kind, scopeId ?? null, role.roleId]);
  const ref = { domain: 'owner-inbox.item', id: itemId };
  if (tx.readRow(ref)?.value.status === 'open') return { rows: [] };
  const name = organizationName(tx, 'role', role.roleId) ?? '这个岗位';
  const body = connectedProfileMissing ? name + ' 还没连上 Agent，暂时不能开始工作。' : name + '还没选 Agent。选好后就能开工。';
  const item: InboxItem = {
    itemId, sourceId: itemId, kind, body, status: 'open',
    sourceRole: role, conversationId: 'owner/' + role.roleId,
    ...scope, visibility: scope.scope,
  };
  return openReminder(tx, item, { roleId: role.roleId, ...scope });
}
