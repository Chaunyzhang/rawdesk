import { codexCapacities } from './codex-capacity.js';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { localFailure } from '@rawdesk/device-transport/local';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { AgentModel, AgentModelTable, AgentPermissionMode, LocalAgentList, ProfileCapacity, ProfileCapacitySpec } from '@rawdesk/contracts/harness';
import { resolveProfileCapacity } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { agentLogin } from './agent-login.js';
import { refreshLoginShell } from './login-shell.js';
import { installedAccountStatus, installedModels } from './account-probe.js';
import { discoverAgents } from './agent-discovery.js';
import type { DeclaredModelCapacity } from './driver-declaration.js';
import type { DispatchHandler } from './host-dispatch.js';
import { inventoryKey, publishRecord, readRecord } from './inventory.js';
import { fault } from '@rawdesk/diagnostics/log';

type FoundItem = Omit<Awaited<ReturnType<typeof discoverAgents>>[number], 'modelCapacities'> & {
  modelCapacities?: Record<string, DeclaredModelCapacity>;
};
type Found = FoundItem[];
type Inventory = Omit<LocalAgentList, 'registered'> & {
  alternateAgents: LocalAgentList['agents'];
  details: Record<string, FoundItem['details']>;
  modelRevisions: Record<string, string>;
};
type Profile = Record<string, unknown>;

type Defaults = { models: Record<string, string>; currency: string; estimatedMicros: number; estimateSource: string; reservedBps: number };

function sameInstalledPath(a: unknown, b: string) {
  return a === b || typeof a === 'string' && process.platform === 'win32' &&
    win32.isAbsolute(a) && win32.isAbsolute(b) && win32.relative(a, b) === '';
}

function buildModelCapacities(declared: Record<string, DeclaredModelCapacity>, table?: AgentModelTable, allowDeclaredAliases = true) {
  const byLower = new Map<string, { spec: ProfileCapacitySpec; aliases?: readonly string[] }>();
  for (const [model, entry] of Object.entries(declared)) {
    const spec: ProfileCapacitySpec = { contextTokens: entry.contextTokens, outputReserveTokens: entry.outputReserveTokens,
      estimateMarginTokens: entry.estimateMarginTokens };
    byLower.set(model.toLowerCase(), { spec, ...(entry.aliases && { aliases: entry.aliases }) });
  }
  const map: Record<string, ProfileCapacitySpec> = {};
  const aliasedInTable = new Set<string>();
  if (table?.state === 'listed') {
    for (const row of table.models) {
      for (const alias of row.aliases ?? []) aliasedInTable.add(alias.toLowerCase());
      const hit = byLower.get(row.model.toLowerCase());
      if (!hit) continue;
      map[row.model] = hit.spec;
      for (const alias of row.aliases ?? []) map[alias] = hit.spec;
    }
  }
  for (const [model, entry] of Object.entries(declared)) {
    const spec: ProfileCapacitySpec = { contextTokens: entry.contextTokens, outputReserveTokens: entry.outputReserveTokens,
      estimateMarginTokens: entry.estimateMarginTokens };
    map[model] ??= spec;
    if (allowDeclaredAliases) {
      for (const alias of entry.aliases ?? []) {
        if (!aliasedInTable.has(alias.toLowerCase())) map[alias] ??= spec;
      }
    }
  }
  return map;
}

async function publishProfiles(root: string, versionRoot: string, found: Found, loginCompletedAt: Record<string, number>, skipSync = false) {
  const path = join(root, 'execution.json');
  const [prior, defaults, modelRecord] = await Promise.all([
    readRecord<{ accounts?: Record<string, Profile>; localAgents?: Inventory['agents']; alternateAgents?: Inventory['agents']; agentBalances?: unknown; loginCompletedAt?: Record<string, number> }>(path),
    readRecord<Defaults>(join(versionRoot, 'apps/supervisor/config/agent-profiles.json')),
    readModels(root).catch(() => ({ entries: {} as ModelRecord['entries'] })),
  ]);
  if (!found.length && !prior?.localAgents?.length) return;
  if (found.length && !defaults) throw Error('工作台缺少 Agent 默认配置。');
  if ((prior !== undefined && (!prior || typeof prior !== 'object' || Array.isArray(prior))) ||
      (prior?.accounts !== undefined && (!prior.accounts || typeof prior.accounts !== 'object' || Array.isArray(prior.accounts)))) {
    throw Error('本机 Agent 配置格式有误，请检查后重新查找。');
  }
  const accounts = { ...prior?.accounts };
  for (const item of found) {
    const { agent, windowIds, modelCapacities } = item;
    const { driverId, authMode } = agent.registration;
    let { configRef } = agent.registration;
    if (agent.state === 'unavailable' || !agent.version || !agent.driverVersion) continue;
    // Retain existing registration keys, pricing, and model choices for this installation.
    const priorAgent = prior?.localAgents?.find(old => old.registration.driverId === driverId && old.registration.authMode === authMode &&
      isDeepStrictEqual(old.registration.execution, agent.registration.execution) && sameInstalledPath(old.configDir, agent.configDir));
    if (priorAgent && accounts[priorAgent.registration.configRef]?.discovered === true)
      agent.registration.configRef = configRef = priorAgent.registration.configRef;
    else if (!Object.hasOwn(accounts, configRef)) {
      const matches = Object.entries(accounts).filter(([, profile]) => profile?.discovered === true &&
        profile.driverId === driverId && profile.authMode === authMode && sameInstalledPath(profile.configDir, agent.configDir));
      if (matches.length === 1) agent.registration.configRef = configRef = matches[0]![0];
    }
    const manual = Object.entries(accounts).filter(([, profile]) => profile && !profile.discovered &&
      profile.driverId === driverId && (profile.authMode ?? 'subscription') === authMode &&
      sameInstalledPath(profile.configDir, agent.configDir) && sameInstalledPath(profile.executable, agent.executable) &&
      typeof profile.driverVersion === 'string' && typeof profile.model === 'string' && Array.isArray(profile.windows) &&
      typeof profile.currency === 'string' && typeof profile.estimatedMicros === 'number' && typeof profile.estimateSource === 'string');
    if (manual.some(([ref]) => ref === configRef)) continue;
    if (!Object.hasOwn(accounts, configRef) && manual.length === 1) {
      agent.registration.configRef = manual[0]![0];
      continue;
    }
    const existing = accounts[configRef];
    if (existing && existing.discovered !== true) throw Error('本机已有同名 Agent 配置。');
    const windows = (existing?.windows ?? []) as { windowId: string; reservedBps: number }[];
    const model = typeof existing?.model === 'string' && existing.model ? existing.model : defaults!.models[driverId]!;
    const modelEntry = modelRecord.entries[configRef];
    const installed = installationOf(item);
    const table = sameInstallation(modelEntry, installed) && modelEntry.subjectId === installed.subjectId &&
      modelEntry.table.state === 'listed' && agent.state !== 'loginRequired' ? modelEntry.table : undefined;
    let capacityFields: { inferredCodexCapacities?: Record<string, ProfileCapacitySpec>; contextCapacity?: ProfileCapacity; contextCapacities?: Record<string, ProfileCapacitySpec> } = {};
    if (modelCapacities) {
      const map = buildModelCapacities(modelCapacities, table, table?.state === 'listed' || agent.state !== 'loginRequired');
      const { capacity: contextCapacity } = resolveProfileCapacity(
        { model, officialDefaultModel: model === 'official-default', contextCapacities: map },
        table,
      );
      capacityFields = {
        ...(contextCapacity && { contextCapacity }),
        ...(Object.keys(map).length && { contextCapacities: map }),
      };
    } else {
      const existingCap = existing?.contextCapacity as ProfileCapacity | undefined;
      const existingCaps = existing?.contextCapacities as Record<string, ProfileCapacitySpec> | undefined;
      const inferred = driverId === 'codex' && modelEntry?.executableVersion === agent.version &&
        modelEntry.configDir === agent.configDir && modelEntry.executable === agent.executable
        ? await codexCapacities(agent.configDir, agent.version, table) : {};
      // Remove only values generated by the previous scan. Preserve explicit local overrides.
      const priorInferred = existing?.inferredCodexCapacities as Record<string, ProfileCapacitySpec> | undefined;
      const overrides = Object.fromEntries(Object.entries(existingCaps ?? {}).filter(([name, spec]) =>
        !isDeepStrictEqual(priorInferred?.[name], spec)));
      const merged = { ...inferred, ...overrides };
      capacityFields = { ...(existingCap && { contextCapacity: existingCap }),
        ...(Object.keys(inferred).length && { inferredCodexCapacities: inferred }),
        ...(Object.keys(merged).length && { contextCapacities: merged }) };
    }
    const baseProfile = { ...existing };
    delete baseProfile.inferredCodexCapacities;
    delete baseProfile.contextCapacity;
    delete baseProfile.contextCapacities;
    accounts[configRef] = {
      model, currency: defaults!.currency,
      estimatedMicros: defaults!.estimatedMicros, estimateSource: defaults!.estimateSource,
      ...baseProfile, discovered: true, driverId, authMode, configDir: agent.configDir,
      ...(driverId === 'agy' && { sharedRoot: agent.configDir }),
      executable: agent.executable, executableVersion: agent.version, driverVersion: agent.driverVersion,
      windows: windowIds?.map(windowId => windows.find(w => w.windowId === windowId) ??
        { windowId, reservedBps: defaults!.reservedBps }) ?? windows,
      ...capacityFields,
    };
  }
  const localAgents = found.map(({ agent }) => agent);
  const alternates = found.flatMap(entry => entry.alternates ?? []);
  const alternateAgents = alternates.map(({ agent }) => agent);
  const agentBalances = Object.fromEntries([...found, ...alternates].flatMap(({ agent, balance }) => balance ? [[agent.registration.configRef, balance]] : []));
  if (!isDeepStrictEqual(loginCompletedAt, prior?.loginCompletedAt ?? {}) ||
      !isDeepStrictEqual(accounts, prior?.accounts) || !isDeepStrictEqual(localAgents, prior?.localAgents) ||
      !isDeepStrictEqual(alternateAgents, prior?.alternateAgents) || !isDeepStrictEqual(agentBalances, prior?.agentBalances))
    await publishRecord(path, { ...prior, accounts, localAgents, alternateAgents, agentBalances, loginCompletedAt }, false, skipSync);
}

// The model list each discovered Agent reported, keyed by the installation's configRef.
// A list belongs to one executable, configuration directory, Agent and driver version, and login.
export type ModelEntry = { driverId: string; executable: string; configDir: string; executableVersion?: string; driverVersion?: string;
  subjectId?: string; loginRevision?: string; unconfirmed?: true; repairAttempted?: true; table: AgentModelTable };
type ModelRecord = { entries: Record<string, ModelEntry> };
export type ProbeModels = (agent: Found[number]['agent']) => Promise<{ models: AgentModel[]; permissionModes?: AgentPermissionMode[];
  observedAtMs: number; sourceRef: string }>;

export const agentModelsPath = (root: string) => join(root, 'agent-models.json');
const modelWrites = new Map<string, Promise<unknown>>();
const validTable = getValidator('#/definitions/AgentModelTable');
const text = (value: unknown) => typeof value === 'string' && value.length > 0;

function validEntry(entry: unknown): entry is ModelEntry {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { driverId, executable, configDir, subjectId, loginRevision, unconfirmed, repairAttempted, table } = entry as Record<string, unknown>;
  return text(driverId) && text(executable) && text(configDir) && validTable(table) &&
    (subjectId === undefined || text(subjectId)) && (loginRevision === undefined || text(loginRevision)) &&
    (unconfirmed === undefined || unconfirmed === true) && (repairAttempted === undefined || repairAttempted === true);
}

async function readModels(root: string): Promise<ModelRecord> {
  const path = agentModelsPath(root);
  let contents: string;
  try { contents = await readFile(path, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { entries: {} }; throw error; }
  try {
    const record = JSON.parse(contents) as ModelRecord;
    const entries = record?.entries;
    if (entries && typeof entries === 'object' && !Array.isArray(entries) && Object.values(entries).every(validEntry)) return record;
  } catch { /* Set the damaged copy aside below. */ }
  // This file is regenerated from the Agents. Keep the damaged copy for diagnosis and start over.
  await rename(path, path + '.corrupt-' + Date.now()).catch(error => { if (error.code !== 'ENOENT') throw error; });
  return { entries: {} };
}

// Inventory scans and opened sessions both record lists. Each change applies to the latest file in turn.
export function updateModels(root: string, change: (entries: ModelRecord['entries']) => ModelRecord['entries'], skipSync = false) {
  const run: Promise<void> = (modelWrites.get(root) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const prior = await readModels(root);
    const entries = change({ ...prior.entries });
    if (!isDeepStrictEqual(entries, prior.entries)) await publishRecord(agentModelsPath(root), { entries }, false, skipSync);
  }).finally(() => { if (modelWrites.get(root) === run) modelWrites.delete(root); });
  modelWrites.set(root, run);
  return run;
}

const unavailable = (reason: NonNullable<AgentModelTable['reason']>): AgentModelTable => ({ state: 'unavailable', reason, models: [] });

function installationOf({ agent, subject, details }: FoundItem) {
  const { driverId } = agent.registration;
  // agy usage can report an email without a subject. This local catalog key never participates in account registration.
  const email = driverId === 'agy' ? details?.email?.trim().toLowerCase() : undefined;
  const subjectId = subject?.subjectId || (email && inventoryKey(['agy', email]));
  return { driverId, executable: agent.executable, configDir: agent.configDir,
    ...(agent.version && { executableVersion: agent.version }), ...(agent.driverVersion && { driverVersion: agent.driverVersion }),
    ...(subjectId && { subjectId }) };
}

function sameInstallation(prior: ModelEntry | undefined, next: Omit<ModelEntry, 'table'>): prior is ModelEntry {
  return !!prior && prior.driverId === next.driverId && sameInstalledPath(prior.executable, next.executable) &&
    sameInstalledPath(prior.configDir, next.configDir) && prior.executableVersion === next.executableVersion &&
    prior.driverVersion === next.driverVersion;
}

function failedRefresh(prior?: ModelEntry): AgentModelTable {
  return prior?.table.state === 'listed' && prior.table.models.length
    ? { ...prior.table, stale: true, reason: 'probeFailed' } : unavailable('probeFailed');
}

function complete(table: AgentModelTable) {
  return table.state === 'listed' && table.models.length > 0 && !!table.permissionModes?.length;
}

// This marker distinguishes a missing login observation from an unsuccessful model probe.
// Only the former can be cleared without a fresh model list, once the same login is seen again.
function unconfirmed(prior: ModelEntry): ModelEntry {
  return { ...prior, ...(!prior.table.stale && { unconfirmed: true }), table: failedRefresh(prior) };
}

// Claude and Codex support an explicit refresh. agy needs a bare ACP session, so even a manual scan reuses
// a complete list for the current login. A list missing modes gets one automatic repair attempt per login
// and version. Further attempts require an explicit refresh or the Agent's own session report.
export async function refreshModels(root: string, found: Found, force: boolean, probe: ProbeModels, signal?: AbortSignal,
  skipSync = false, changedLogins: ReadonlySet<string> = new Set()): Promise<Record<string, string>> {
  const { entries: before } = await readModels(root);
  const updates = await Promise.all(found.map(async (item): Promise<{ configRef: string; entry: ModelEntry }> => {
    const { agent } = item;
    const { driverId, configRef } = agent.registration;
    const installed = installationOf(item);
    const prior = before[configRef];
    const previous = sameInstallation(prior, installed) ? prior : undefined;
    if (agent.state === 'loginRequired') return { configRef, entry: { ...installed, table: unavailable('loginRequired') } };
    if (agent.state === 'unavailable') return { configRef, entry: { ...installed, table: unavailable('probeFailed') } };
    const changed = changedLogins.has(driverId === 'agy' ? 'agy' : 'config:' + configRef);
    const same = previous && installed.subjectId === previous.subjectId && (!changed || installed.subjectId) ? previous : undefined;
    const loginRevision = driverId === 'agy' ? same?.loginRevision ?? randomUUID() : undefined;
    const base = { ...installed, ...(loginRevision && { loginRevision }) };

    // An unidentified login never inherits an identified catalog. If credentials were explicitly changed,
    // even a prior anonymous login is ineligible. Do not open ACP on every failed background login check.
    const lostIdentity = !changed && !installed.subjectId && previous?.subjectId;
    const noLoginEvidence = driverId === 'agy' && !installed.subjectId && agent.state === 'unknown' && !agent.authenticated;
    if (!force && (lostIdentity || noLoginEvidence)) {
      const entry = !changed && previous?.table.state === 'listed' ? unconfirmed(previous) :
        { ...base, table: unavailable('notObserved') };
      return { configRef, entry };
    }
    if (same && !noLoginEvidence && (!force || driverId === 'agy')) {
      const { stale, reason, ...table } = same.table;
      if (complete(table) && (!stale || same.unconfirmed)) return { configRef, entry: { ...base, table } };
      if (!force && same.repairAttempted) {
        const entry: ModelEntry = same.unconfirmed ? { ...base, table, repairAttempted: true } : same;
        return { configRef, entry };
      }
    }

    const answer = await probe(agent).catch(error => {
      if (!signal?.aborted) fault(error, { segment: 'agent-model-list', callId: driverId, category: 'vendor' });
      return undefined;
    });
    const listed: AgentModelTable | undefined = answer && { state: 'listed', models: answer.models,
      ...(answer.permissionModes?.length && { permissionModes: answer.permissionModes }),
      observedAtMs: answer.observedAtMs, sourceRef: answer.sourceRef,
      ...(agent.version && { executableVersion: agent.version }) };
    const valid = listed && validTable(listed) && listed.models.length > 0;
    if (!valid && lostIdentity && previous) return { configRef, entry: unconfirmed(previous) };
    const partial = !valid || !complete(listed);
    const repairing = same?.table.state === 'listed' && (!complete(same.table) || (listed && same.table.stale));
    const table = valid && !(partial && same && complete(same.table)) ? listed : failedRefresh(same);
    const entry: ModelEntry = { ...base, ...(partial && (repairing || same?.repairAttempted) && { repairAttempted: true }), table };
    return { configRef, entry };
  }));
  signal?.throwIfAborted();
  await updateModels(root, entries => Object.fromEntries(updates.map(({ configRef, entry }) => {
    const latest = entries[configRef];
    // An opening session can report a fresher list while a different Agent's probe is pending.
    if (!entry.unconfirmed && latest && latest.loginRevision === entry.loginRevision && sameInstallation(latest, entry) &&
        latest.subjectId === entry.subjectId && !isDeepStrictEqual(latest, before[configRef]) &&
        latest.table.state === 'listed' && (latest.table.observedAtMs ?? 0) >= (entry.table.observedAtMs ?? 0))
      return [configRef, latest];
    return [configRef, entry];
  })), skipSync);
  // A reader can see a newer catalog on disk between receiving status and reading the file.
  // Publish only the revisions from this scan, and only after the corresponding write succeeded.
  return Object.fromEntries(updates.flatMap(({ configRef, entry }) => entry.loginRevision ? [[configRef, entry.loginRevision]] : []));
}

// Pin a vendor process to the login that was active when it was allocated, including unnamed agy logins.
export async function modelLoginRevision(root: string, configRef: string) {
  const record = await readRecord<ModelRecord>(agentModelsPath(root));
  return record?.entries?.[configRef]?.loginRevision;
}

// A session of this installation reported its list while opening. Only a non-empty list is recorded.
// A restored session marks no default; the default a new session reported stays while that model is listed.
export function recordObservedModels(root: string, installation: { configRef: string; driverId: string; executable: string;
  configDir: string; driverVersion: string }, observed: { models: AgentModel[]; permissionModes?: AgentPermissionMode[]; sourceRef: string;
  observedAtMs: number; executableVersion?: string }, options?: { testSkipSync?: boolean; loginRevision?: string | undefined }) {
  if (!observed.models.length) return Promise.resolve();
  const { configRef, ...installed } = installation;
  return updateModels(root, entries => {
    const prior = entries[configRef];
    if (options?.loginRevision !== prior?.loginRevision || prior?.unconfirmed || prior?.table.reason === 'loginRequired') return entries;
    const executableVersion = observed.executableVersion ?? prior?.executableVersion;
    const same = sameInstallation(prior, { ...installed, ...(executableVersion && { executableVersion }) });
    if (prior?.loginRevision && !same) return entries;
    const samePrior = same && prior.table.state === 'listed';
    const recommended = !observed.models.some(model => model.isDefault) && samePrior
      ? prior.table.models.find(model => model.isDefault)?.model : undefined;
    const models = recommended ? observed.models.map(model => model.model === recommended ? { ...model, isDefault: true } : model)
      : observed.models;
    const priorModes = samePrior ? prior.table.permissionModes : undefined;
    let permissionModes: AgentPermissionMode[] | undefined;
    if (observed.permissionModes?.length) {
      const defaultMode = !observed.permissionModes.some(mode => mode.isDefault)
        ? priorModes?.find(mode => mode.isDefault)?.mode : undefined;
      permissionModes = defaultMode
        ? observed.permissionModes.map(mode => mode.mode === defaultMode ? { ...mode, isDefault: true } : mode)
        : observed.permissionModes;
    } else if (priorModes?.length) {
      permissionModes = priorModes;
    }
    const table: AgentModelTable = { state: 'listed', models, ...(permissionModes?.length && { permissionModes }),
      observedAtMs: observed.observedAtMs, sourceRef: observed.sourceRef, ...(executableVersion && { executableVersion }) };
    if (!validTable(table)) return entries;
    return { ...entries, [configRef]: { ...installed, ...(executableVersion && { executableVersion }),
      ...(same && prior.subjectId && { subjectId: prior.subjectId }),
      ...(same && prior.loginRevision && { loginRevision: prior.loginRevision }),
      ...(same && prior.repairAttempted && !permissionModes?.length && { repairAttempted: true }), table } };
  }, Boolean(options?.testSkipSync));
}

export function startAgentInventory(root: string, versionRoot: string, instance: InstanceAddress,
  signal: AbortSignal, discover = async (force = false) => {
    if (force) await refreshLoginShell(signal);
    return discoverAgents(root, versionRoot, instance, signal);
  },
  probeModels: ProbeModels = agent => installedModels(root, versionRoot,
    { driverId: agent.registration.driverId, executable: agent.executable, configDir: agent.configDir }, signal, undefined, { execution: instance }),
  options?: { testSkipSync?: boolean; changed?: (area: 'accounts' | 'catalog') => void }) {
  const skipSync = Boolean(options?.testSkipSync);
  let timer: NodeJS.Timeout | undefined;
  signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
  let current: Inventory | undefined;
  let pending: Promise<Inventory> | undefined;
  let failure: unknown;
  // The scan in flight. An explicit rescan joins it while its model lists are not yet being refreshed.
  type Scan = { force: boolean; refreshing: boolean };
  let scan: Scan | undefined;
  let queued: Promise<Inventory> | undefined;
  let forceQueued = false;
  const loginCompletedAt: Record<string, number> = {};
  let changedLogins = new Set<string>();
  function rescan(force = false, changedLogin?: string): Promise<Inventory> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (changedLogin) changedLogins.add(changedLogin);
    if (pending && scan) {
      if (!queued && !changedLogin && (!force || scan.force || !scan.refreshing)) {
        if (force) scan.force = true;
        return pending;
      }
      // A login completed after discovery started, or an explicit refresh arrived during model probing.
      // Coalesce those requests into one scan that starts after the credential write.
      forceQueued ||= force;
      return queued ??= pending.catch(() => {}).then(() => {
        queued = undefined;
        const next = forceQueued;
        forceQueued = false;
        return rescan(next);
      });
    }
    const own: Scan = { force, refreshing: false };
    scan = own;
    const changes = changedLogins;
    changedLogins = new Set();
    const completed = { ...loginCompletedAt };
    clearTimeout(timer);
    let delay = 30000;
    pending = discover(force).then(async found => {
      signal.throwIfAborted();
      await publishProfiles(root, versionRoot, found, completed, skipSync);
      own.refreshing = true;
      // The lists are written before a rescan returns, so the next agents.list reads them.
      let modelRevisions: Record<string, string> = {};
      try {
        modelRevisions = await refreshModels(root, found, own.force, probeModels, signal, skipSync, changes);
        changes.clear();
      } catch (error) {
        if (signal.aborted) throw signal.reason;
        fault(error, { segment: 'agent-model-lists', category: 'vendor' });
      }
      signal.throwIfAborted();
      await publishProfiles(root, versionRoot, found, completed, skipSync);
      const alternates = found.flatMap(entry => entry.alternates ?? []);
      const samples = [...found, ...alternates];
      const alternateAgents = alternates.map(({ agent }) => agent);
      const details = Object.fromEntries(samples.map(({ agent, details }) => [agent.registration.configRef, details]));
      const previous = current;
      current = { scannedAtMs: Date.now(), agents: found.map(({ agent }) => agent), alternateAgents, details, modelRevisions };
      // File replacement can precede publication of this in-memory snapshot. Notify only
      // after list/status can serve it, including changes to details kept off disk.
      if (options?.changed) {
        const catalog = !previous || !isDeepStrictEqual(previous.modelRevisions, modelRevisions);
        if (catalog || !isDeepStrictEqual(previous?.agents, current.agents) ||
            !isDeepStrictEqual(previous?.alternateAgents, alternateAgents) || !isDeepStrictEqual(previous?.details, details)) {
          try { options.changed(catalog ? 'catalog' : 'accounts'); }
          catch (error) { fault(error, { segment: 'agent-inventory-notice' }); }
        }
      }
      if (samples.every(({ agent }) => agent.state === 'available')) delay = 300000;
      return current;
    }).catch(error => {
      failure = error;
      if (!signal.aborted) fault(error, { segment: 'agent-inventory', category: 'vendor' });
      throw error;
    }).finally(() => {
      for (const key of changes) changedLogins.add(key);
      pending = undefined;
      scan = undefined;
      // Check login and quota on schedule. Only rediscover models when the
      // installation, login or table requires it, or the owner requests it.
      if (!signal.aborted) timer = setTimeout(() => void rescan().catch(() => {}), delay).unref();
    });
    return pending;
  }
  // Only the first observation can delay a read. After a failed start the timer or an explicit refresh retries.
  void rescan().catch(() => {});
  const list = () => current ? Promise.resolve(current) : pending ?? Promise.reject(failure ?? signal.reason);
  const login = agentLogin(root, versionRoot, signal, configRef => {
    loginCompletedAt[configRef] = Date.now();
    return rescan(true, 'config:' + configRef);
  });
  const dispatch: DispatchHandler = async (request, socket) => {
    try {
      if (request === 'verifyAgy') {
        // Never join an inventory scan started before a credential write.
        const agy = (await list()).agents.find(agent => agent.registration.driverId === 'agy');
        if (!agy?.version) throw localFailure('NOT_FOUND');
        const value = await installedAccountStatus(root, versionRoot, { driverId: 'agy', version: agy.version,
          configDir: agy.configDir, executable: agy.executable, accountRef: agy.registration.configRef }, signal);
        socket.end(JSON.stringify({ value }) + '\n');
        return;
      }
      if (request?.login) {
        const value = await login(request, (await list()).agents);
        socket.end(JSON.stringify({ value }) + '\n');
        return;
      }
      if (request !== 'list' && request !== 'status' && request !== 'rescan' && request !== 'agyChanged') throw localFailure('INVALID_ARGUMENT');
      const inventory = await (request === 'rescan' ? rescan(true) : request === 'agyChanged' ? rescan(false, 'agy') : list());
      const { agents, scannedAtMs } = inventory;
      // 'list' drops internal probe observations so non-view callers receive a plain inventory.
      const value = request === 'list' ? { scannedAtMs, agents: agents.map(({ observation, ...plain }) => plain) } :
        request === 'status' ? inventory : { scannedAtMs };
      socket.end(JSON.stringify({ value }) + '\n');
    } catch (error) {
      socket.end(JSON.stringify({ error: (error as { error?: unknown }).error ?? localFailure('EFFECT_UNKNOWN').error }) + '\n');
    }
  };
  return { list, rescan, dispatch };
}
