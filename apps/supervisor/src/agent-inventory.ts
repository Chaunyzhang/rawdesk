import { isDeepStrictEqual } from 'node:util';
import { readFile, rename } from 'node:fs/promises';
import { join, win32 } from 'node:path';
import { localFailure } from '@rawdesk/device-transport/local';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { AgentModel, AgentModelTable, AgentPermissionMode, LocalAgentList } from '@rawdesk/contracts/harness';
import { getValidator } from '@rawdesk/contracts/harness/validate';
import { installedModels } from './account-probe.js';
import { discoverAgents } from './agent-discovery.js';
import type { DeclaredModelCapacity } from './driver-declaration.js';
import type { DispatchHandler } from './host-dispatch.js';
import { publishRecord, readRecord } from './inventory.js';

type FoundItem = Omit<Awaited<ReturnType<typeof discoverAgents>>[number], 'modelCapacities'> & {
  modelCapacities?: Record<string, DeclaredModelCapacity>;
};
type Found = FoundItem[];
type Inventory = Omit<LocalAgentList, 'registered'>;
type Profile = Record<string, unknown>;
type CapacitySpec = { contextTokens: number; outputReserveTokens: number; estimateMarginTokens: number };

type Defaults = { models: Record<string, string>; currency: string; estimatedMicros: number; estimateSource: string; reservedBps: number };

function sameInstalledPath(a: unknown, b: string) {
  return a === b || typeof a === 'string' && process.platform === 'win32' &&
    win32.isAbsolute(a) && win32.isAbsolute(b) && win32.relative(a, b) === '';
}

function buildModelCapacities(declared: Record<string, DeclaredModelCapacity>, table?: AgentModelTable, allowDeclaredAliases = true) {
  const byLower = new Map<string, { spec: CapacitySpec; aliases?: readonly string[] }>();
  for (const [model, entry] of Object.entries(declared)) {
    const spec: CapacitySpec = { contextTokens: entry.contextTokens, outputReserveTokens: entry.outputReserveTokens,
      estimateMarginTokens: entry.estimateMarginTokens };
    byLower.set(model.toLowerCase(), { spec, ...(entry.aliases && { aliases: entry.aliases }) });
  }
  const map: Record<string, CapacitySpec> = {};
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
    const spec: CapacitySpec = { contextTokens: entry.contextTokens, outputReserveTokens: entry.outputReserveTokens,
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

function capacityForModel(map: Record<string, CapacitySpec>, model: string) {
  const lower = model.toLowerCase();
  const key = Object.keys(map).find(candidate => candidate.toLowerCase() === lower);
  return key ? map[key] : undefined;
}

export function resolveProfileCapacity(options: {
  table?: AgentModelTable | undefined;
  model?: string | undefined;
  officialDefaultModel?: boolean | undefined;
  contextCapacity?: ({ model: string } & CapacitySpec) | undefined;
  contextCapacities?: Record<string, CapacitySpec> | undefined;
}): ({ model: string } & CapacitySpec) | undefined {
  const { table, officialDefaultModel, contextCapacity, contextCapacities } = options;
  const listedTable = table?.state === 'listed' ? table : undefined;
  const targetModel = officialDefaultModel ? listedTable?.models.find(m => m.isDefault)?.model : options.model;
  if (!targetModel) return;
  const canonical = listedTable?.models.find(m => m.model === targetModel || m.aliases?.includes(targetModel))?.model;
  if (contextCapacity && (contextCapacity.model === targetModel || (canonical && contextCapacity.model === canonical))) {
    return { ...contextCapacity, model: targetModel };
  }
  if (!contextCapacities) return;
  for (const candidate of [canonical, targetModel]) {
    if (!candidate) continue;
    const spec = capacityForModel(contextCapacities, candidate);
    if (spec) return { model: targetModel, ...spec };
  }
}

async function publishProfiles(root: string, versionRoot: string, found: Found) {
  const path = join(root, 'execution.json');
  const [prior, defaults, modelRecord] = await Promise.all([
    readRecord<{ accounts?: Record<string, Profile>; localAgents?: Inventory['agents']; agentLoginObservations?: unknown; agentSubjects?: unknown; agentBalances?: unknown }>(path),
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
  for (const { agent, windowIds, modelCapacities } of found) {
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
    const table = modelEntry?.driverId === driverId && modelEntry.table.state === 'listed' ? modelEntry.table : undefined;
    let capacityFields: { contextCapacity?: { model: string } & CapacitySpec; contextCapacities?: Record<string, CapacitySpec> } = {};
    if (modelCapacities) {
      const map = buildModelCapacities(modelCapacities, table, table?.state === 'listed' || agent.state !== 'loginRequired');
      const resolvedModel = model === 'official-default' ? table?.models.find(m => m.isDefault)?.model : model;
      const matched = resolvedModel ? capacityForModel(map, resolvedModel) : undefined;
      capacityFields = {
        ...(resolvedModel && matched && { contextCapacity: { model: resolvedModel, ...matched } }),
        ...(Object.keys(map).length && { contextCapacities: map }),
      };
    } else {
      const existingCap = existing?.contextCapacity as ({ model: string } & CapacitySpec) | undefined;
      const existingCaps = existing?.contextCapacities as Record<string, CapacitySpec> | undefined;
      capacityFields = { ...(existingCap && { contextCapacity: existingCap }), ...(existingCaps && { contextCapacities: existingCaps }) };
    }
    const baseProfile = { ...existing };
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
  const agentLoginObservations = Object.fromEntries(found.flatMap(({ agent, loginObservation }) =>
    loginObservation && agent.observation ? [[agent.registration.configRef, { sourceRef: agent.observation.sourceRef,
      observedAtMs: agent.observation.observedAtMs, capabilities: loginObservation }]] : []));
  const agentSubjects = Object.fromEntries(found.flatMap(({ agent, subject }) => subject ? [[agent.registration.configRef, subject]] : []));
  const agentBalances = Object.fromEntries(found.flatMap(({ agent, balance }) => balance ? [[agent.registration.configRef, balance]] : []));
  if (!isDeepStrictEqual(accounts, prior?.accounts) || !isDeepStrictEqual(localAgents, prior?.localAgents) ||
      !isDeepStrictEqual(agentLoginObservations, prior?.agentLoginObservations) ||
      !isDeepStrictEqual(agentSubjects, prior?.agentSubjects) || !isDeepStrictEqual(agentBalances, prior?.agentBalances))
    await publishRecord(path, { ...prior, accounts, localAgents, agentSubjects, agentBalances, agentLoginObservations });
}

// The model list each discovered Agent reported, keyed by the installation's configRef.
// A list belongs to one executable, configuration directory, Agent and driver version, and login.
export type ModelEntry = { driverId: string; executable: string; configDir: string; executableVersion?: string; driverVersion?: string;
  subjectId?: string; table: AgentModelTable };
type ModelRecord = { entries: Record<string, ModelEntry> };
export type ProbeModels = (agent: Found[number]['agent']) => Promise<{ models: AgentModel[]; permissionModes?: AgentPermissionMode[];
  observedAtMs: number; sourceRef: string }>;

export const agentModelsPath = (root: string) => join(root, 'agent-models.json');
const modelWrites = new Map<string, Promise<unknown>>();
const validTable = getValidator('#/definitions/AgentModelTable');
const text = (value: unknown) => typeof value === 'string' && value.length > 0;

function validEntry(entry: unknown): entry is ModelEntry {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  const { driverId, executable, configDir, table } = entry as Record<string, unknown>;
  return text(driverId) && text(executable) && text(configDir) && validTable(table);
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
export function updateModels(root: string, change: (entries: ModelRecord['entries']) => ModelRecord['entries']) {
  const run: Promise<void> = (modelWrites.get(root) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const prior = await readModels(root);
    const entries = change({ ...prior.entries });
    if (!isDeepStrictEqual(entries, prior.entries)) await publishRecord(agentModelsPath(root), { entries });
  }).finally(() => { if (modelWrites.get(root) === run) modelWrites.delete(root); });
  modelWrites.set(root, run);
  return run;
}

const unavailable = (reason: NonNullable<AgentModelTable['reason']>): AgentModelTable => ({ state: 'unavailable', reason, models: [] });

function installationOf(agent: Found[number]['agent'], subject: Found[number]['subject']) {
  return { driverId: agent.registration.driverId, executable: agent.executable, configDir: agent.configDir,
    ...(agent.version && { executableVersion: agent.version }), ...(agent.driverVersion && { driverVersion: agent.driverVersion }),
    ...(subject && { subjectId: subject.subjectId }) };
}

// The same installation and login as the prior list. Paths compare as the platform does.
// An unknown current login keeps the prior one.
function sameInstallation(prior: ModelEntry | undefined, next: Omit<ModelEntry, 'table'>): prior is ModelEntry {
  return !!prior && prior.driverId === next.driverId && sameInstalledPath(prior.executable, next.executable) &&
    sameInstalledPath(prior.configDir, next.configDir) && prior.executableVersion === next.executableVersion &&
    prior.driverVersion === next.driverVersion && (next.subjectId === undefined || next.subjectId === prior.subjectId);
}

// Claude and Codex are asked once per installation, login and version, and again on an explicit rescan.
// agy has no side-effect-free query; its list comes from the sessions it opens.
// A shutdown during the questions leaves the file as it was.
export async function refreshModels(root: string, found: Found, force: boolean, probe: ProbeModels, signal?: AbortSignal) {
  const { entries: before } = await readModels(root);
  const asked = new Map<string, Promise<Awaited<ReturnType<ProbeModels>> | undefined>>();
  for (const { agent, subject } of found) {
    const { driverId, configRef } = agent.registration;
    const prior = before[configRef];
    if (driverId === 'agy' || agent.state === 'unavailable' || agent.state === 'loginRequired') continue;
    if (!force && prior?.table.state === 'listed' && !prior.table.stale && sameInstallation(prior, installationOf(agent, subject))) continue;
    asked.set(configRef, probe(agent).catch(error => {
      if (!signal?.aborted) console.error('Agent model list', driverId, String(error));
      return undefined;
    }));
  }
  const answers = new Map<string, Awaited<ReturnType<ProbeModels>> | undefined>();
  for (const [ref, answer] of asked) answers.set(ref, await answer);
  signal?.throwIfAborted();
  await updateModels(root, entries => Object.fromEntries(found.map(({ agent, subject }) => {
    const { driverId, configRef } = agent.registration;
    const installed = installationOf(agent, subject);
    const prior = entries[configRef];
    const same = sameInstallation(prior, installed);
    const subjectId = installed.subjectId ?? (same ? prior.subjectId : undefined);
    const kept = { ...installed, ...(subjectId && { subjectId }) };
    let table: AgentModelTable;
    if (agent.state === 'loginRequired') table = unavailable('loginRequired');
    else if (agent.state === 'unavailable') table = unavailable('probeFailed');
    else if (driverId === 'agy') table = same && prior.table.state === 'listed' ? prior.table : unavailable('notObserved');
    // Not asked because the list was current. It may have gone from the file while others were asked.
    else if (!answers.has(configRef)) table = prior?.table ?? before[configRef]?.table ?? unavailable('probeFailed');
    else {
      const answer = answers.get(configRef);
      if (answer) table = { state: 'listed', models: answer.models,
        ...(answer.permissionModes?.length && { permissionModes: answer.permissionModes }), observedAtMs: answer.observedAtMs, sourceRef: answer.sourceRef,
        ...(agent.version && { executableVersion: agent.version }) };
      // A failed refresh of the same login and version keeps the last list, marked stale.
      else table = same && prior.table.state === 'listed' ? { ...prior.table, stale: true, reason: 'probeFailed' } : unavailable('probeFailed');
    }
    return [configRef, { ...kept, table }];
  })));
}

// A session of this installation reported its list while opening. Only a non-empty list is recorded.
// A restored session marks no default; the default a new session reported stays while that model is listed.
export function recordObservedModels(root: string, installation: { configRef: string; driverId: string; executable: string;
  configDir: string; driverVersion: string }, observed: { models: AgentModel[]; permissionModes?: AgentPermissionMode[]; sourceRef: string;
  observedAtMs: number; executableVersion?: string }) {
  if (!observed.models.length) return Promise.resolve();
  const { configRef, ...installed } = installation;
  return updateModels(root, entries => {
    const prior = entries[configRef];
    const executableVersion = observed.executableVersion ?? prior?.executableVersion;
    const samePrior = prior?.table.state === 'listed' && prior.executableVersion === executableVersion;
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
    return { ...entries, [configRef]: { ...installed, ...(executableVersion && { executableVersion }),
      ...(prior?.subjectId && { subjectId: prior.subjectId }),
      table: { state: 'listed', models, ...(permissionModes?.length && { permissionModes }),
        observedAtMs: observed.observedAtMs, sourceRef: observed.sourceRef,
        ...(executableVersion && { executableVersion }) } } };
  });
}

export function startAgentInventory(root: string, versionRoot: string, instance: InstanceAddress,
  signal: AbortSignal, discover = () => discoverAgents(root, versionRoot, instance, signal),
  probeModels: ProbeModels = agent => installedModels(root, versionRoot,
    { driverId: agent.registration.driverId, executable: agent.executable, configDir: agent.configDir }, signal)) {
  let current: Inventory | undefined;
  let pending: Promise<Inventory> | undefined;
  // The scan in flight. An explicit rescan joins it while its model lists are not yet being refreshed.
  type Scan = { force: boolean; refreshing: boolean };
  let scan: Scan | undefined;
  let forcedAfter: Promise<Inventory> | undefined;
  function rescan(force = false): Promise<Inventory> {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (pending && scan) {
      if (!force || scan.force || !scan.refreshing) {
        if (force) scan.force = true;
        return pending;
      }
      // The lists are already being refreshed without force. Ask again once this scan ends.
      return forcedAfter ??= pending.catch(() => {}).then(() => { forcedAfter = undefined; return rescan(true); });
    }
    const own: Scan = { force, refreshing: false };
    scan = own;
    pending = discover().then(async found => {
      signal.throwIfAborted();
      await publishProfiles(root, versionRoot, found);
      own.refreshing = true;
      // The lists are written before a rescan returns, so the next agents.list reads them.
      await refreshModels(root, found, own.force, probeModels, signal).catch(error => {
        if (signal.aborted) throw signal.reason;
        console.error('Agent model lists', error);
      });
      signal.throwIfAborted();
      await publishProfiles(root, versionRoot, found);
      current = { scannedAtMs: Date.now(), agents: found.map(({ agent }) => agent) };
      return current;
    }).catch(error => {
      if (!signal.aborted) console.error('Local agent inventory', error);
      throw error;
    }).finally(() => { pending = undefined; scan = undefined; });
    return pending;
  }
  // Keep startup responsive. The first list joins this scan and sees its outcome.
  void rescan().catch(() => {});
  const list = () => pending ?? (current ? Promise.resolve(current) : rescan());
  const dispatch: DispatchHandler = async (request, socket) => {
    try {
      if (request !== 'list' && request !== 'status' && request !== 'rescan') throw localFailure('INVALID_ARGUMENT');
      const inventory = await (request === 'rescan' ? rescan(true) : list());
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
