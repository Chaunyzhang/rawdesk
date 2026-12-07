import { isDeepStrictEqual } from 'node:util';
import { join, win32 } from 'node:path';
import { localFailure } from '@rawdesk/device-transport/local';
import type { InstanceAddress } from '@rawdesk/contracts/base';
import type { LocalAgentList } from '@rawdesk/contracts/harness';
import { discoverAgents } from './agent-discovery.js';
import type { DispatchHandler } from './host-dispatch.js';
import { publishRecord, readRecord } from './inventory.js';

type Found = Awaited<ReturnType<typeof discoverAgents>>;
type Inventory = Omit<LocalAgentList, 'registered'>;
type Profile = Record<string, unknown>;

type Defaults = { models: Record<string, string>; currency: string; estimatedMicros: number; estimateSource: string; reservedBps: number };

function sameInstalledPath(a: unknown, b: string) {
  return a === b || typeof a === 'string' && process.platform === 'win32' &&
    win32.isAbsolute(a) && win32.isAbsolute(b) && win32.relative(a, b) === '';
}

async function publishProfiles(root: string, versionRoot: string, found: Found) {
  const path = join(root, 'execution.json');
  const [prior, defaults] = await Promise.all([
    readRecord<{ accounts?: Record<string, Profile>; localAgents?: Inventory['agents']; agentLoginObservations?: unknown; agentSubjects?: unknown; agentBalances?: unknown }>(path),
    readRecord<Defaults>(join(versionRoot, 'presets/default/agent-profiles.json')),
  ]);
  if (!found.length && !prior?.localAgents?.length) return;
  if (found.length && !defaults) throw Error('工作台缺少 Agent 默认配置。');
  if ((prior !== undefined && (!prior || typeof prior !== 'object' || Array.isArray(prior))) ||
      (prior?.accounts !== undefined && (!prior.accounts || typeof prior.accounts !== 'object' || Array.isArray(prior.accounts)))) {
    throw Error('本机 Agent 配置格式有误，请检查后重新查找。');
  }
  const accounts = { ...prior?.accounts };
  for (const { agent, windowIds } of found) {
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
    accounts[configRef] = {
      model: defaults!.models[driverId], currency: defaults!.currency,
      estimatedMicros: defaults!.estimatedMicros, estimateSource: defaults!.estimateSource,
      ...existing, discovered: true, driverId, authMode, configDir: agent.configDir,
      ...(driverId === 'agy' && { sharedRoot: agent.configDir }),
      executable: agent.executable, executableVersion: agent.version, driverVersion: agent.driverVersion,
      windows: windowIds?.map(windowId => windows.find(w => w.windowId === windowId) ??
        { windowId, reservedBps: defaults!.reservedBps }) ?? windows,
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

export function startAgentInventory(root: string, versionRoot: string, instance: InstanceAddress,
  signal: AbortSignal, discover = () => discoverAgents(root, versionRoot, instance, signal)) {
  let current: Inventory | undefined;
  let pending: Promise<Inventory> | undefined;
  function rescan() {
    if (signal.aborted) return Promise.reject(signal.reason);
    pending ??= discover().then(async found => {
      signal.throwIfAborted();
      await publishProfiles(root, versionRoot, found);
      current = { scannedAtMs: Date.now(), agents: found.map(({ agent }) => agent) };
      return current;
    }).catch(error => {
      if (!signal.aborted) console.error('Local agent inventory', error);
      throw error;
    }).finally(() => { pending = undefined; });
    return pending;
  }
  // Keep startup responsive. The first list joins this scan and sees its outcome.
  void rescan().catch(() => {});
  const list = () => pending ?? (current ? Promise.resolve(current) : rescan());
  const dispatch: DispatchHandler = async (request, socket) => {
    try {
      if (request !== 'list' && request !== 'status' && request !== 'rescan') throw localFailure('INVALID_ARGUMENT');
      const inventory = await (request === 'rescan' ? rescan() : list());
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
