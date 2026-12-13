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
  ConstraintQuery,
  InstalledPlugin,
  OrgSnapshot,
  PluginManifest,
  PluginHost,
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
  type PluginScanIssue,
} from './registry.js';

export type PluginCallerContext = {
  principal: 'owner' | 'role';
  subjectId: string;
  commandId: string;
  callerKey: string;
  applyOrganization(params: {
    asPlugin: { id: string; version: string };
    requestId: string;
    steps: ApplyStep[];
    inheritCreatorAgentFor?: string;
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

export function createPluginHost(options: { preinstalledDir?: string; userDir: string }) {
  const moduleCache = new Map<string, PluginModule>();
  let activePlugins = new Map<string, { plugin: DiscoveredPlugin; info: PluginInfo }>();
  let activeModules = new Map<string, LoadedModule>();
  let interfaceProviders = new Map<string, LoadedModule>();
  let toolsByKey = new Map<string, RegisteredTool>();
  let toolsByMcpName = new Map<string, RegisteredTool>();
  let currentDependentsByProvider = new Map<string, InstalledPlugin[]>();
  let scanErrors: PluginScanIssue[] = [];
  let reloadQueue: Promise<void> = Promise.resolve();

  async function importModule(plugin: DiscoveredPlugin): Promise<PluginModule> {
    const entryPath = resolveInsidePluginDir(plugin.dir, plugin.manifest.entry!, 'plugin.json.entry');
    const cached = moduleCache.get(entryPath);
    if (cached) return cached;
    const loaded = (await import(pathToFileURL(entryPath).href)) as { default?: unknown };
    if (!isValidPluginModule(loaded?.default)) {
      throw new PluginRegistryError('INVALID_ARGUMENT', 'plugin.json.entry', `Invalid module export in ${entryPath}`,
        `【待产品定】插件入口文件未导出合法模块：${plugin.manifest.entry}`);
    }
    moduleCache.set(entryPath, loaded.default);
    return loaded.default;
  }

  function applyProviderDependents(
    provider: LoadedModule,
    candidates: InstalledPlugin[],
  ): { accepted: InstalledPlugin[]; rejected: Map<string, PluginScanIssue> } {
    const rejected = new Map<string, PluginScanIssue>();
    try {
      provider.module.setDependents(candidates);
      return { accepted: candidates, rejected };
    } catch {
      const accepted: InstalledPlugin[] = [];
      for (const candidate of candidates) {
        try {
          provider.module.setDependents([...accepted, candidate]);
          accepted.push(candidate);
        } catch (err) {
          const formatted = formatValidationError(err);
          rejected.set(candidate.manifest.id, {
            location: formatted.location,
            reason: formatted.hint ?? formatted.message,
          });
          provider.module.setDependents(accepted);
        }
      }
      return { accepted, rejected };
    }
  }

  async function reloadState(): Promise<void> {
    const scan = scanPlugins(options);
    const nextModules = new Map<string, LoadedModule>();
    const brokenModuleReasons = new Map<string, PluginScanIssue>();
    const nextScanErrors: PluginScanIssue[] = scan.uninstalledError ? [scan.uninstalledError] : [];

    for (const [id, plugin] of scan.merged) {
      if (scan.uninstalled.has(id) || plugin.error || plugin.manifest.kind !== 'module') continue;
      if (scan.uninstalledError && scan.preinstalled.has(id)) continue;
      if (plugin.source !== 'preinstalled') {
        brokenModuleReasons.set(id, {
          location: 'plugin.json.kind',
          reason: '【待产品定】用户插件目录只允许安装只写文件的插件，带代码的插件只能来自软件预装目录。',
        });
        continue;
      }
      try {
        const mod = await importModule(plugin);
        nextModules.set(id, { plugin, module: mod });
      } catch (err) {
        const formatted = formatValidationError(err);
        brokenModuleReasons.set(id, {
          location: formatted.location === 'plugin' ? 'plugin.json.entry' : formatted.location,
          reason: formatted.hint ?? formatted.message,
        });
      }
    }

    const nextProviders = new Map<string, LoadedModule>();
    for (const loaded of nextModules.values()) {
      for (const iface of loaded.plugin.manifest.provides ?? []) {
        if (!nextProviders.has(iface)) nextProviders.set(iface, loaded);
      }
    }

    const activeSet = new Map<string, { plugin: DiscoveredPlugin; info: PluginInfo }>();
    const dependentsByProvider = new Map<string, InstalledPlugin[]>();
    for (const providerId of nextModules.keys()) dependentsByProvider.set(providerId, []);

    const sortedEntries = [...scan.merged.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    for (const [id, plugin] of sortedEntries) {
      if (scan.uninstalled.has(id)) continue;

      let issue: PluginScanIssue | undefined = plugin.error;
      if (!issue && scan.uninstalledError && scan.preinstalled.has(id)) {
        issue = scan.uninstalledError;
      }
      if (!issue) {
        issue = brokenModuleReasons.get(id);
      }
      const missingRequires = !issue
        ? (plugin.manifest.requires ?? []).filter(req => !nextProviders.has(req))
        : [];
      if (!issue && missingRequires.length > 0) {
        issue = {
          location: 'plugin.json.requires',
          reason: `【待产品定】缺少所需接口：${missingRequires.join('、')}。`,
        };
      }

      const available = issue === undefined &&
        (plugin.manifest.kind !== 'module' || nextModules.has(id)) &&
        missingRequires.length === 0;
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
        ...(issue !== undefined && { location: issue.location, reason: issue.reason }),
      };
      activeSet.set(id, { plugin, info });
      if (available && plugin.manifest.kind === 'template') {
        // Multiple interfaces of the same provider still identify one dependent.
        for (const provider of new Set(plugin.manifest.requires?.map(req => nextProviders.get(req)))) {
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
    for (const [providerId, loaded] of nextModules) {
      const candidates = dependentsByProvider.get(providerId) ?? [];
      const { accepted, rejected } = applyProviderDependents(loaded, candidates);
      nextAccepted.set(providerId, accepted);
      for (const [id, issue] of rejected) {
        const entry = activeSet.get(id);
        if (entry) {
          entry.info = { ...entry.info, available: false, location: issue.location, reason: issue.reason };
        }
      }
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
    scanErrors = nextScanErrors;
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
          ...(plugin.error !== undefined && { location: plugin.error.location, reason: plugin.error.reason }),
        });
      }
      return all;
    },

    errors(): PluginScanIssue[] {
      return [...scanErrors];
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

      let applySeq = 0;
      const hostPort: PluginHost = {
        async apply(asPlugin, steps, options) {
          const acting = resolveAsPlugin(asPlugin);
          // Permission comes from both installed packages and the selected provider.
          // A copied user manifest, a module acting for itself or a second provider
          // advertising the same interface must not acquire a caller's appointment.
          const capability = 'organization.inheritCreatorAgent@1';
          const roleKey = options?.inheritCreatorAgentFor;
          const inherit = caller.principal === 'role' && typeof roleKey === 'string' &&
            acting.kind === 'template' && acting.requires?.includes(capability) &&
            activePlugins.get(acting.id)?.plugin.source === 'preinstalled' &&
            interfaceProviders.get(capability) === loaded && loaded.plugin.source === 'preinstalled' &&
            steps.some(step => step.op === 'role' && step.key === roleKey);
          applySeq += 1;
          const requestId = createHash('sha256')
            .update(JSON.stringify([
              'tools.call.apply',
              caller.callerKey,
              caller.commandId,
              applySeq,
            ]))
            .digest('hex');
          return caller.applyOrganization({
            asPlugin: { id: acting.id, version: acting.version },
            requestId,
            steps,
            ...(inherit && { inheritCreatorAgentFor: roleKey }),
          });
        },
        async readOrg(orgId: string) {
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
          // Uninstalled or unavailable plugins (missing interface, malformed manifest, rejected dependent) act as not installed.
          if (!entry || !entry.info.available) return { allow: true };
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
          if (!checker?.module.check) return { allow: true };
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
