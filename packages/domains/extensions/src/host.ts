import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import type { ErrorCode } from '@rawdesk/contracts/base';
import type {
  PluginInfo,
  PluginToolDef,
} from '@rawdesk/contracts/organization';
import { createValidators } from '@rawdesk/contracts/validation';
import type {
  ApplyReceipt,
  ApplyStep,
  ConstraintAnswer,
  ConstraintQuery,
  InstalledPlugin,
  OrgSnapshot,
  PluginManifest,
  PluginModule,
  ToolDef,
} from './plugin-api.js';
import {
  installPluginFiles,
  PluginRegistryError,
  resolveInsidePluginDir,
  restorePluginFiles,
  scanPlugins,
  uninstallPluginFiles,
  type DiscoveredPlugin,
} from './registry.js';

export type PluginCallerContext = {
  principal: 'owner' | 'role';
  subjectId: string;
  applyOrganization(params: {
    asPlugin: { id: string; version: string };
    requestId: string;
    steps: ApplyStep[];
  }): Promise<ApplyReceipt>;
  readOrganization(orgId: string): Promise<OrgSnapshot>;
};

export type ConstraintPort = {
  check(orgPluginId: string, query: ConstraintQuery, snapshot: OrgSnapshot): ConstraintCheckOutcome;
};

export type ConstraintCheckOutcome =
  | { allow: true }
  | { allow: false; code: 'CONSTRAINT_REJECTED'; pluginId: string; reason: string }
  | { allow: false; code: 'CONSTRAINT_UNAVAILABLE'; pluginId: string };

export interface RegisteredTool extends PluginToolDef {
  rawTool: ToolDef;
  validateInput: (input: unknown) => { valid: true } | { valid: false; hint: string };
}

type LoadedModule = {
  plugin: DiscoveredPlugin;
  module: PluginModule;
};

// The three product brakes are reserved for the owner and never exposed to plugins.
const FORBIDDEN_PLUGIN_CAPABILITIES = new Set([
  'budget.setLimit',
  'privacy.setGrant',
  'devices.pair',
  'devices.unpair',
  'approvals.setRules',
  'approvals.approve',
  'approvals.reject',
]);

function pluginError(code: ErrorCode, location: string, message: string, hint = message): never {
  throw new PluginRegistryError(code, location, message, hint);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidPluginModule(mod: unknown): mod is PluginModule {
  return isRecord(mod) &&
    typeof mod.setDependents === 'function' &&
    typeof mod.tools === 'function' &&
    typeof mod.callTool === 'function' &&
    (mod.check === undefined || typeof mod.check === 'function');
}

function formatValidationError(err: unknown): PluginRegistryError {
  if (err instanceof PluginRegistryError) return err;
  if (isRecord(err) && typeof err.file === 'string' && typeof err.location === 'string' && typeof err.reason === 'string') {
    const location = `${err.file}:${err.location}`;
    return new PluginRegistryError('INVALID_ARGUMENT', location, String(err.message ?? err.reason),
      `【待产品定】模板校验未通过（${location}）：${err.reason}`);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new PluginRegistryError('INVALID_ARGUMENT', 'plugin', msg, `【待产品定】插件校验未通过：${msg}`);
}

function compileToolValidator(key: string, inputSchema: object): RegisteredTool['validateInput'] {
  const schemaId = `urn:rawdesk:plugin-tool:${encodeURIComponent(key)}`;
  const validate = createValidators(schemaId, [{ $id: schemaId, ...(inputSchema as Record<string, unknown>) }])('#');
  return (input: unknown) => {
    try {
      if (validate(input)) return { valid: true };
      const first = validate.errors?.[0];
      const path = first?.instancePath ? `${first.instancePath}: ` : '';
      return { valid: false, hint: `【待产品定】工具参数不合法（${path}${first?.message ?? 'invalid input'}）。` };
    } catch (error) {
      return { valid: false, hint: `【待产品定】工具参数结构无效：${error instanceof Error ? error.message : String(error)}` };
    }
  };
}

function mapMcpName(pluginId: string, toolName: string, used: Set<string>): string {
  const base = toolName.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '') || 'tool';
  const direct = base.slice(0, 64);
  if (!used.has(direct)) {
    used.add(direct);
    return direct;
  }
  const digest = createHash('sha256').update(`${pluginId}\0${toolName}`).digest('hex').slice(0, 8);
  const suffixed = `${base.slice(0, 55)}_${digest}`;
  used.add(suffixed);
  return suffixed;
}

function allowsOperation(manifest: PluginManifest, operation: 'organization.apply' | 'organization.read'): boolean {
  if (FORBIDDEN_PLUGIN_CAPABILITIES.has(operation)) return false;
  if (manifest.capabilities === undefined) return true;
  return manifest.capabilities.includes(operation);
}

export function createPluginHost(options: { preinstalledDir?: string; userDir: string }) {
  const moduleCache = new Map<string, PluginModule>();
  let activePlugins = new Map<string, { plugin: DiscoveredPlugin; info: PluginInfo }>();
  let activeModules = new Map<string, LoadedModule>();
  let interfaceProviders = new Map<string, LoadedModule>();
  let toolsByKey = new Map<string, RegisteredTool>();
  let toolsByMcpName = new Map<string, RegisteredTool>();
  let currentDependentsByProvider = new Map<string, InstalledPlugin[]>();
  let reloadQueue: Promise<void> = Promise.resolve();

  async function importModule(plugin: DiscoveredPlugin): Promise<PluginModule> {
    const entryPath = resolveInsidePluginDir(plugin.dir, plugin.manifest.entry!, 'plugin.json.entry');
    const cached = moduleCache.get(entryPath);
    if (cached) return cached;
    const loaded = (await import(pathToFileURL(entryPath).href)) as { default?: unknown };
    if (!isValidPluginModule(loaded?.default)) {
      throw new Error(`Invalid module export in ${entryPath}`);
    }
    moduleCache.set(entryPath, loaded.default);
    return loaded.default;
  }

  function applyProviderDependents(provider: LoadedModule, candidates: InstalledPlugin[]): InstalledPlugin[] {
    try {
      provider.module.setDependents(candidates);
      return candidates;
    } catch {
      const accepted: InstalledPlugin[] = [];
      for (const candidate of candidates) {
        try {
          provider.module.setDependents([...accepted, candidate]);
          accepted.push(candidate);
        } catch {
          // Leave corrupted dependent disabled while preserving valid ones.
          provider.module.setDependents(accepted);
        }
      }
      return accepted;
    }
  }

  async function reloadState(): Promise<void> {
    const scan = scanPlugins(options);
    const nextModules = new Map<string, LoadedModule>();
    const brokenModuleIds = new Set<string>();

    for (const [id, plugin] of scan.merged) {
      if (scan.uninstalled.has(id) || plugin.manifest.kind !== 'module') continue;
      if (plugin.source !== 'preinstalled') {
        brokenModuleIds.add(id);
        continue;
      }
      try {
        const mod = await importModule(plugin);
        nextModules.set(id, { plugin, module: mod });
      } catch {
        brokenModuleIds.add(id);
      }
    }

    const nextProviders = new Map<string, LoadedModule>();
    for (const [id, loaded] of nextModules) {
      for (const iface of loaded.plugin.manifest.provides ?? []) {
        if (!nextProviders.has(iface)) nextProviders.set(iface, loaded);
      }
      // Validate self requires if any later.
      void id;
    }

    const activeSet = new Map<string, { plugin: DiscoveredPlugin; info: PluginInfo }>();
    const dependentsByProvider = new Map<string, InstalledPlugin[]>();
    for (const providerId of nextModules.keys()) dependentsByProvider.set(providerId, []);

    const sortedEntries = [...scan.merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [id, plugin] of sortedEntries) {
      if (scan.uninstalled.has(id)) continue;
      const missingRequires = (plugin.manifest.requires ?? []).filter(req => !nextProviders.has(req));
      const moduleLoaded = plugin.manifest.kind !== 'module' || (!brokenModuleIds.has(id) && nextModules.has(id));
      const available = moduleLoaded && missingRequires.length === 0;
      const info: PluginInfo = {
        id: plugin.manifest.id,
        version: plugin.manifest.version,
        name: plugin.manifest.name,
        description: plugin.manifest.description,
        kind: plugin.manifest.kind,
        source: plugin.source,
        available,
        ...(plugin.manifest.provides !== undefined && { provides: plugin.manifest.provides }),
        ...(plugin.manifest.requires !== undefined && { requires: plugin.manifest.requires }),
        ...(missingRequires.length > 0 && { missingRequires }),
      };
      activeSet.set(id, { plugin, info });
      if (available && plugin.manifest.kind === 'template') {
        for (const req of plugin.manifest.requires ?? []) {
          const provider = nextProviders.get(req);
          if (provider) {
            dependentsByProvider.get(provider.plugin.manifest.id)!.push({
              manifest: plugin.manifest,
              dir: plugin.dir,
            });
          }
        }
      }
    }

    const nextAccepted = new Map<string, InstalledPlugin[]>();
    const rejectedIds = new Set<string>();
    for (const [providerId, loaded] of nextModules) {
      const candidates = dependentsByProvider.get(providerId) ?? [];
      const accepted = applyProviderDependents(loaded, candidates);
      nextAccepted.set(providerId, accepted);
      const acceptedIds = new Set(accepted.map(item => item.manifest.id));
      for (const candidate of candidates) {
        if (!acceptedIds.has(candidate.manifest.id)) rejectedIds.add(candidate.manifest.id);
      }
    }
    for (const id of rejectedIds) {
      const entry = activeSet.get(id);
      if (entry) entry.info = { ...entry.info, available: false };
    }

    const nextToolsByKey = new Map<string, RegisteredTool>();
    const nextToolsByMcp = new Map<string, RegisteredTool>();
    const usedMcpNames = new Set<string>();
    for (const [pluginId, loaded] of [...nextModules.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const entry = activeSet.get(pluginId);
      if (!entry?.info.available) continue;
      let defs: ToolDef[];
      try {
        defs = [...loaded.module.tools()];
      } catch {
        continue;
      }
      defs.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const tool of defs) {
        const key = `${pluginId}\0${tool.name}`;
        const mcpName = mapMcpName(pluginId, tool.name, usedMcpNames);
        const registered: RegisteredTool = {
          pluginId,
          pluginName: loaded.plugin.manifest.name,
          name: tool.name,
          mcpName,
          description: tool.description,
          inputSchema: tool.inputSchema as Record<string, unknown>,
          rawTool: tool,
          validateInput: compileToolValidator(key, tool.inputSchema),
        };
        nextToolsByKey.set(key, registered);
        nextToolsByMcp.set(mcpName, registered);
      }
    }

    activePlugins = activeSet;
    activeModules = nextModules;
    interfaceProviders = nextProviders;
    toolsByKey = nextToolsByKey;
    toolsByMcpName = nextToolsByMcp;
    currentDependentsByProvider = nextAccepted;
  }

  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = reloadQueue.then(fn, fn);
    reloadQueue = next.then(() => undefined, () => undefined);
    return next;
  }

  function validateDependentAgainstProviders(candidate: InstalledPlugin): void {
    for (const req of candidate.manifest.requires ?? []) {
      const provider = interfaceProviders.get(req);
      if (!provider) {
        pluginError('INVALID_ARGUMENT', 'plugin.json.requires',
          `Missing provider for required interface ${req}`,
          `【待产品定】当前实例没有提供所需接口 ${req} 的可用插件。`);
      }
      const prev = currentDependentsByProvider.get(provider.plugin.manifest.id) ?? [];
      const next = [...prev.filter(item => item.manifest.id !== candidate.manifest.id), candidate];
      try {
        provider.module.setDependents(next);
      } catch (reason) {
        try { provider.module.setDependents(prev); } catch { /* Best effort restore */ }
        throw formatValidationError(reason);
      }
      try {
        provider.module.setDependents(prev);
      } catch {
        /* Ignore restore error when switching cleanly right after copy */
      }
    }
  }

  const ready = serialize(() => reloadState());

  return {
    ready,

    async reload(): Promise<void> {
      await serialize(() => reloadState());
    },

    list(includeUninstalled = false): PluginInfo[] {
      if (!includeUninstalled) return [...activePlugins.values()].map(entry => entry.info);
      const scan = scanPlugins(options);
      const all: PluginInfo[] = [...activePlugins.values()].map(entry => entry.info);
      for (const [id, plugin] of [...scan.preinstalled.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
        if (!scan.uninstalled.has(id) || activePlugins.has(id)) continue;
        all.push({
          id: plugin.manifest.id,
          version: plugin.manifest.version,
          name: plugin.manifest.name,
          description: plugin.manifest.description,
          kind: plugin.manifest.kind,
          source: plugin.source,
          available: false,
          ...(plugin.manifest.provides !== undefined && { provides: plugin.manifest.provides }),
          ...(plugin.manifest.requires !== undefined && { requires: plugin.manifest.requires }),
        });
      }
      return all;
    },

    async install(sourcePath: string): Promise<PluginInfo> {
      return serialize(async () => {
        await reloadState();
        const installed = installPluginFiles({
          sourcePath,
          userDir: options.userDir,
          ...(options.preinstalledDir !== undefined && { preinstalledDir: options.preinstalledDir }),
          validateCandidate: validateDependentAgainstProviders,
        });
        await reloadState();
        const entry = activePlugins.get(installed.manifest.id);
        if (!entry) {
          pluginError('INVALID_ARGUMENT', 'plugin.json', `Installed plugin failed to activate: ${installed.manifest.id}`);
        }
        return entry.info;
      });
    },

    async uninstall(id: string): Promise<{ id: string; uninstalled: true }> {
      return serialize(async () => {
        await reloadState();
        uninstallPluginFiles({
          ...(options.preinstalledDir !== undefined && { preinstalledDir: options.preinstalledDir }),
          userDir: options.userDir,
          id,
        });
        await reloadState();
        return { id, uninstalled: true };
      });
    },

    async restore(id: string): Promise<PluginInfo> {
      return serialize(async () => {
        await reloadState();
        restorePluginFiles({
          ...(options.preinstalledDir !== undefined && { preinstalledDir: options.preinstalledDir }),
          userDir: options.userDir,
          id,
        });
        await reloadState();
        const entry = activePlugins.get(id);
        if (!entry) {
          pluginError('NOT_FOUND', 'params.id', `Restored plugin is unavailable: ${id}`);
        }
        return entry.info;
      });
    },

    listTools(pluginId?: string): RegisteredTool[] {
      return [...toolsByKey.values()].filter(tool => pluginId === undefined || tool.pluginId === pluginId);
    },

    findToolByMcpName(mcpName: string): RegisteredTool | undefined {
      return toolsByMcpName.get(mcpName);
    },

    async callTool(
      params: { pluginId?: string; name: string; input?: unknown },
      caller: PluginCallerContext,
    ): Promise<{ pluginId: string; name: string; output: Record<string, unknown> }> {
      await ready;
      let target: RegisteredTool | undefined;
      if (params.pluginId !== undefined) {
        target = toolsByKey.get(`${params.pluginId}\0${params.name}`);
      } else {
        const matches = [...toolsByKey.values()].filter(tool => tool.name === params.name);
        if (matches.length > 1) {
          pluginError('INVALID_ARGUMENT', 'params.pluginId',
            `Multiple plugins expose tool ${params.name}`,
            `【待产品定】多个插件提供工具 ${params.name}，请指定 pluginId。`);
        }
        target = matches[0];
      }
      if (!target) {
        pluginError('NOT_FOUND', 'params.name', `Plugin tool not found: ${params.name}`,
          `【待产品定】找不到已启用的插件工具：${params.name}。`);
      }
      const loaded = activeModules.get(target.pluginId);
      if (!loaded || !activePlugins.get(target.pluginId)?.info.available) {
        pluginError('NOT_FOUND', 'params.name', `Plugin is unavailable: ${target.pluginId}`,
          `【待产品定】插件 ${target.pluginId} 当前不可用。`);
      }
      const normalizedInput = params.input === undefined ? {} : params.input;
      const valid = target.validateInput(normalizedInput);
      if (!valid.valid) {
        pluginError('INVALID_ARGUMENT', 'params.input', valid.hint, valid.hint);
      }

      const callerModule = loaded.plugin.manifest;
      const providedInterfaces = new Set(callerModule.provides ?? []);

      const resolveAsPlugin = (asPlugin: string): PluginManifest => {
        if (asPlugin === callerModule.id) return callerModule;
        const dep = activePlugins.get(asPlugin);
        if (!dep || !dep.info.available) {
          pluginError('ACCESS_DENIED', 'asPlugin', `Dependent plugin is not installed or unavailable: ${asPlugin}`,
            `【待产品定】插件 ${asPlugin} 未安装或不可用。`);
        }
        const usesProvider = (dep.plugin.manifest.requires ?? []).some(req => providedInterfaces.has(req));
        if (!usesProvider) {
          pluginError('ACCESS_DENIED', 'asPlugin',
            `Plugin ${callerModule.id} cannot act on behalf of ${asPlugin}`,
            `【待产品定】插件 ${callerModule.id} 无权以 ${asPlugin} 的身份执行操作。`);
        }
        return dep.plugin.manifest;
      };

      const checkCapabilities = (targetManifest: PluginManifest, requiredOp: 'organization.apply' | 'organization.read') => {
        // Intersection of the loaded module plugin's capabilities, dependent manifest capabilities, and caller principal.
        if (!allowsOperation(callerModule, requiredOp) || !allowsOperation(targetManifest, requiredOp)) {
          pluginError('ACCESS_DENIED', 'plugin.capabilities',
            `Plugin capability intersection denies ${requiredOp}`,
            `【待产品定】插件能力交集不允许执行 ${requiredOp}。`);
        }
        if (caller.principal !== 'owner' && caller.principal !== 'role') {
          pluginError('ACCESS_DENIED', 'caller', `Caller is not permitted for ${requiredOp}`);
        }
      };

      const hostPort = {
        async apply(asPlugin: string, requestId: string, steps: ApplyStep[]) {
          const acting = resolveAsPlugin(asPlugin);
          checkCapabilities(acting, 'organization.apply');
          return caller.applyOrganization({
            asPlugin: { id: acting.id, version: acting.version },
            requestId,
            steps,
          });
        },
        async readOrg(orgId: string) {
          checkCapabilities(callerModule, 'organization.read');
          return caller.readOrganization(orgId);
        },
      };

      const output = await loaded.module.callTool(target.name, normalizedInput, hostPort);
      if (!isRecord(output)) {
        return { pluginId: target.pluginId, name: target.name, output: { value: output } };
      }
      return { pluginId: target.pluginId, name: target.name, output };
    },

    constraintPort(): ConstraintPort {
      return {
        check(orgPluginId: string, query: ConstraintQuery, snapshot: OrgSnapshot): ConstraintCheckOutcome {
          const entry = activePlugins.get(orgPluginId);
          // Uninstalled plugins are no longer asked (organizations stay intact).
          if (!entry) return { allow: true };
          let checker: LoadedModule | undefined;
          if (entry.plugin.manifest.kind === 'module') {
            checker = activeModules.get(orgPluginId);
          } else {
            for (const req of entry.plugin.manifest.requires ?? []) {
              const provider = interfaceProviders.get(req);
              if (provider?.module.check) {
                checker = provider;
                break;
              }
            }
          }
          if (!entry.info.available || !checker?.module.check) {
            return { allow: false, code: 'CONSTRAINT_UNAVAILABLE', pluginId: orgPluginId };
          }
          try {
            const answer = checker.module.check(orgPluginId, query, snapshot);
            if (!isRecord(answer) || typeof answer.allow !== 'boolean') {
              return { allow: false, code: 'CONSTRAINT_UNAVAILABLE', pluginId: orgPluginId };
            }
            if (answer.allow === true) return { allow: true };
            if (typeof answer.reason !== 'string' || answer.reason.trim().length === 0) {
              return { allow: false, code: 'CONSTRAINT_UNAVAILABLE', pluginId: orgPluginId };
            }
            return { allow: false, code: 'CONSTRAINT_REJECTED', pluginId: orgPluginId, reason: answer.reason };
          } catch {
            return { allow: false, code: 'CONSTRAINT_UNAVAILABLE', pluginId: orgPluginId };
          }
        },
      };
    },
  };
}
