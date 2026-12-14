import { randomUUID } from 'node:crypto';
import { changeChannel } from './world-changes.js';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import {
  isCreateWorldRequest, platformLayout, type CommandEnvelope, type CreatedOrganization, type FailedReceipt, type Receipt,
  type WireCommandEnvelope, type WorldAddress, type WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { OrganizationObject, OrganizationSubject } from '@rawdesk/contracts/organization';
import { isWorkspaceOperation, localFailure } from '@rawdesk/device-transport/local';
import { markCommand } from '@rawdesk/diagnostics/control-timing';
import { createPluginHost } from '@rawdesk/extensions/host';
import { PluginRegistryError } from '@rawdesk/extensions/registry';
import { organizationObject } from '@rawdesk/organization/relations';
import { toOrgRecord } from '@rawdesk/organization/org';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { startWorldReader, type WorldRead, type WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import { incompleteWorldInstall } from '@rawdesk/sqlite-store/world-db';
import { startWorldWriter } from '@rawdesk/sqlite-store/writer';
import { defaultPreinstalledPluginsDir, type EngineAssembly, type EngineStart } from '../server.js';

export const PLUGIN_RELOAD_METHOD = '__plugins.reload';

export function toolCallFields(host: ReturnType<typeof createPluginHost>, request: WireCommandEnvelope, receipt?: Receipt) {
  const toolName = request.params?.name;
  if (typeof toolName !== 'string') return {};
  const pluginId = receipt && 'result' in receipt ? receipt.result.pluginId : request.params.pluginId;
  if (typeof pluginId === 'string') return { toolName, pluginId };
  const matches = host.listTools().filter(tool => tool.name === toolName);
  return { toolName, pluginId: matches.length === 1 ? matches[0]!.pluginId : undefined };
}

export function pluginErrorReceipt(commandId: string, reason: unknown): FailedReceipt {
  if (reason instanceof PluginRegistryError) {
    const retry = reason.code === 'WRITE_CONFLICT' ? 'reconcileFirst'
      : reason.code === 'ACCESS_DENIED' || reason.code === 'NOT_FOUND' ? 'none'
      : 'correctInput';
    return {
      commandId,
      status: 'failed',
      error: { code: reason.code, location: reason.location, correlationId: commandId, retry },
      ...(reason.hint && { hint: reason.hint }),
    };
  }
  const err = reason as { error?: FailedReceipt['error']; hint?: unknown } | null;
  if (err?.error?.code && err.error.location) {
    return { commandId, status: 'failed', error: { ...err.error, correlationId: commandId }, ...(typeof err.hint === 'string' && { hint: err.hint }) };
  }
  return { commandId, status: 'failed', ...localFailure('INVALID_ARGUMENT', commandId) };
}

export interface ReadWorld {
  readonly changed: AbortSignal;
  read(query?: WorldRead): Promise<WorldSnapshot>;
}
interface WorldRuntime extends ReadWorld {
  readonly firstWrite: Promise<Receipt> | undefined;
  write(command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt>;
  reloadPlugins(): Promise<void>;
  close(): Promise<void>;
}
export interface ReadContext {
  caller: AuthenticatedCaller;
  signal: AbortSignal;
  readonly worldIds?: readonly string[];
  world(id: string): ReadWorld;
  instanceReaders?: Readonly<Record<string, (request: WireCommandEnvelope, context: ReadContext) => AsyncIterable<unknown>>>;
}

function worldRuntime(world: WorldAddress, path: string, assembly: EngineAssembly, defaultWriter: URL, ready: boolean): WorldRuntime {
  const db = { ...assembly.writerData, world, path, rawdeskMailWriter: assembly.writerEntry === undefined };
  const shared = assembly.worldReader?.(world.worldId);
  let writer: ReturnType<typeof startWorldWriter> | undefined;
  let reader: ReturnType<typeof startWorldReader> | undefined;
  let firstWrite: Promise<Receipt> | undefined;
  let changed = new AbortController();
  return {
    get changed() { return changed.signal; },
    get firstWrite() { return firstWrite; },
    async write(command: WireCommandEnvelope, caller: AuthenticatedCaller) {
      writer ??= startWorldWriter({ ...db, initializeEmpty: command.method === 'organization.create' &&
        isCreateWorldRequest(command as CommandEnvelope<'organization.create'>), ...(shared && { readerPort: shared.writerPort() }),
        ...(assembly.samplePort && { samplePort: assembly.samplePort() }) },
        assembly.writerEntry ?? defaultWriter, assembly.firstWorld?.take);
      markCommand(command, 'queuedMs');
      const pending = writer.request({ command, caller });
      if (!ready) firstWrite ??= pending;
      try {
        const receipt = await pending;
        ready = true;
        // Notification preferences have no mailbox or conversation projection.
        if (command.method !== 'notifications.configure') {
          changed.abort();
          changed = new AbortController();
        }
        return receipt;
      } finally { if (firstWrite === pending) firstWrite = undefined; }
    },
    async reloadPlugins() {
      if (!writer || assembly.writerEntry === undefined) return;
      await writer.request({
        command: { protocolMajor: 1, commandId: randomUUID(), method: PLUGIN_RELOAD_METHOD, target: world, params: {} },
        caller: { source: { deviceId: world.deviceId, instanceId: world.instanceId }, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 },
      });
    },
    async read(query: WorldRead = {}) {
      if (!ready) await firstWrite;
      if (shared) return shared.read(query);
      reader ??= startWorldReader(db);
      return reader.request(query);
    },
    async close() { await Promise.all([writer?.close(), reader?.close()]); },
  };
}

// Rebuild the roster from current organization world, node, role and relation rows at one watermark.
function roster(world: WorldAddress, snapshot: WorldSnapshot): CreatedOrganization | undefined {
  const organization = snapshot.rows.find(({ ref }) => ref.domain === 'organization.world' && ref.id === world.worldId);
  if (!organization) return undefined;
  // Each role also looks up its temporary-seat closure. Index just this
  // immutable snapshot, so neither lookup walks the entire organization.
  const rows = new Map<string, Map<string, WorldSnapshot['rows'][number]['row']>>();
  for (const { ref, row } of snapshot.rows) {
    let domain = rows.get(ref.domain);
    if (!domain) rows.set(ref.domain, domain = new Map());
    domain.set(ref.id, row);
  }
  const reader = { world, readRow: (ref: { domain: string; id: string }) => rows.get(ref.domain)?.get(ref.id) };
  const kinds: Readonly<Record<string, OrganizationSubject['kind']>> = {
    'organization.world': 'world', 'organization.org': 'org', 'organization.node': 'node', 'organization.role': 'role',
  };
  const objects: OrganizationObject[] = snapshot.rows.flatMap(({ ref }) => {
    const kind = kinds[ref.domain];
    if (!kind) return [];
    const subject = { kind, id: ref.id } as const;
    const object = organizationObject(reader, subject);
    return object ? [object] : [];
  });
  // Ensure standalone relation rows also surface on their owning org object's relations list.
  const relationIds = new Map<OrganizationObject, Set<string>>();
  const orgById = new Map(objects.filter(obj => obj.subject.kind === 'org').map(obj => [obj.subject.id, obj]));
  for (const { ref, row } of snapshot.rows) {
    if (ref.domain !== 'organization.relation') continue;
    const rel = row.value as Record<string, unknown>;
    const relationId = typeof rel.relationId === 'string' ? rel.relationId : ref.id;
    const orgId = typeof rel.orgId === 'string' ? rel.orgId : undefined;
    const owner = orgId ? orgById.get(orgId) : undefined;
    if (!owner || typeof rel.kind !== 'string' || !rel.from || !rel.to) continue;
    let ids = relationIds.get(owner);
    if (!ids) {
      const existing = owner.values.relations ?? [];
      ids = new Set(existing.map(edge => edge.relationId));
      relationIds.set(owner, ids);
      owner.values = { ...owner.values, relations: [...existing] };
    }
    if (ids.has(relationId)) continue;
    ids.add(relationId);
    owner.values.relations!.push({
      relationId,
      ...(orgId !== undefined && { orgId }),
      kind: rel.kind,
      from: rel.from as OrganizationSubject,
      to: rel.to as OrganizationSubject,
      ...(typeof rel.responsibility === 'string' && { responsibility: rel.responsibility }),
    });
  }
  const roles = objects
    .filter(object => object.subject.kind === 'role' && !object.archived)
    .sort((a, b) => (
      a.subject.id === BUILTIN_RAW_ROLE_ID ? -1 :
        b.subject.id === BUILTIN_RAW_ROLE_ID ? 1 :
          a.subject.id.localeCompare(b.subject.id)
    ))
    .map(object => ({ address: { ...world, roleId: object.subject.id }, displayName: object.values.displayName! }));
  const worldObject = objects.find(item => item.subject.kind === 'world');
  const workspace = (worldObject?.values.office ?? organization.row.value.office) as WorkspaceRef | undefined;
  const orgs = snapshot.rows
    .filter(({ ref }) => ref.domain === 'organization.org')
    .map(({ row }) => toOrgRecord(row.version, row.value))
    .sort((a, b) => a.id.localeCompare(b.id));
  return {
    world,
    version: organization.row.version,
    roles,
    ...(workspace !== undefined && { workspace }),
    structure: {
      orgs,
      objects,
    },
  };
}

export async function readRoster(world: WorldAddress, runtime: Pick<ReadWorld, 'read'>) {
  const snapshot = await runtime.read({ domains: [
    'organization.world', 'organization.org', 'organization.node', 'organization.role', 'organization.worker', 'organization.relation',
  ] });
  return roster(world, snapshot);
}

export function openWorlds(options: EngineStart, assembly: EngineAssembly, defaultWriter: URL, warmFirstPage: () => void) {
  const { endpoint, instance, launch, buildId } = options;
  const pluginHost = createPluginHost({
    preinstalledDir: options.pluginsDir ?? defaultPreinstalledPluginsDir(),
    userDir: join(endpoint.instanceRoot, 'plugins'),
  });
  const directory = join(endpoint.instanceRoot, 'worlds');
  const worlds = new Map<string, WorldRuntime>();
  function openWorld(id: string, create = false) {
    let runtime = worlds.get(id);
    if (!runtime) {
      const path = platformLayout().worldDatabase(endpoint.instanceRoot, id);
      const installed = existsSync(path) && !incompleteWorldInstall(path);
      if (create) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      else if (!installed) return undefined;
      runtime = worldRuntime({ ...instance, worldId: id }, path, assembly, defaultWriter, installed);
      worlds.set(id, runtime);
    }
    return runtime;
  }
  // Rediscover databases from prior launches. Opening a runtime does not start a reader or writer thread.
  if (existsSync(directory)) {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name.startsWith('world-')) openWorld(decodeURIComponent(entry.name.slice('world-'.length)));
    }
  }
  async function* readInstance(request: WireCommandEnvelope) {
    const status = request.method === 'runtime.status';
    const organizations: CreatedOrganization[] = [];
    const watermarks = [];
    const requested = request.params.worldId;
    const ids = typeof requested === 'string' ? (worlds.has(requested) ? [requested] : []) : [...worlds.keys()].sort();
    for (const id of ids) {
      const world = { ...instance, worldId: id };
      const runtime = worlds.get(id)!;
      if (status) {
        const snapshot = await runtime.read({ head: true });
        if (snapshot.installed) watermarks.push({ world, commitSequence: snapshot.watermark });
      } else {
        const current = await readRoster(world, runtime);
        if (current) organizations.push(current);
      }
    }
    yield status ? { instance, engineLaunchId: launch, buildId, worlds: watermarks } : { worlds: organizations };
  }

  async function* readPlugins(request: WireCommandEnvelope, ctx: ReadContext) {
    if (!isDeepStrictEqual(request.target, instance)) throw localFailure('INSTANCE_MISMATCH', request.commandId);
    if (ctx.caller.principal !== 'owner') throw localFailure('ACCESS_DENIED', request.commandId);
    await pluginHost.ready;
    const includeUninstalled = Boolean((request.params as { includeUninstalled?: unknown } | undefined)?.includeUninstalled);
    const errors = pluginHost.errors();
    yield {
      plugins: pluginHost.list(includeUninstalled),
      ...(errors.length > 0 && { errors }),
    };
  }

  async function* readTools(request: WireCommandEnvelope) {
    if (!isDeepStrictEqual(request.target, instance)) throw localFailure('INSTANCE_MISMATCH', request.commandId);
    await pluginHost.ready;
    const pluginId = typeof request.params?.pluginId === 'string' ? request.params.pluginId : undefined;
    yield {
      tools: pluginHost.listTools(pluginId).map(({ pluginId: pid, pluginName, name, mcpName, description, inputSchema }) => ({
        pluginId: pid,
        pluginName,
        name,
        mcpName,
        description,
        inputSchema,
      })),
    };
  }

  let coldWorldPage = worlds.size === 0;
  function requiredWorld(worldId: string, commandId: string) {
    const runtime = openWorld(worldId);
    if (!runtime) throw localFailure('INVALID_ARGUMENT', commandId);
    return runtime;
  }

  async function write(request: WireCommandEnvelope, caller: AuthenticatedCaller, id: string): Promise<Receipt> {
    if (request.method === 'plugins.install' || request.method === 'plugins.uninstall' || request.method === 'plugins.restore') {
      if (!isDeepStrictEqual(request.target, instance)) {
        return { commandId: id, status: 'failed', ...localFailure('INSTANCE_MISMATCH', id) };
      }
      if (caller.principal !== 'owner') {
        return { commandId: id, status: 'failed', ...localFailure('ACCESS_DENIED', id) };
      }
      try {
        await pluginHost.ready;
        let result: Record<string, unknown>;
        if (request.method === 'plugins.install') {
          result = { plugin: await pluginHost.install(String(request.params.path)) };
        } else if (request.method === 'plugins.uninstall') {
          result = await pluginHost.uninstall(String(request.params.id));
        } else {
          result = { plugin: await pluginHost.restore(String(request.params.id)) };
        }
        await Promise.all([...worlds.values()].map(runtime => runtime.reloadPlugins()));
        for (const id of worlds.keys()) {
          const signal = changeChannel(launch, id);
          signal.postMessage({ areas: ['plugins'] });
          signal.close();
        }
        return { commandId: id, status: 'applied', commitSequence: 0, result };
      } catch (reason) {
        return pluginErrorReceipt(id, reason);
      }
    }

    if (request.method === 'tools.call') {
      if (request.target.deviceId !== instance.deviceId || request.target.instanceId !== instance.instanceId) {
        return { commandId: id, status: 'failed', ...localFailure('INSTANCE_MISMATCH', id) };
      }
      if ('worldId' in request.target && typeof request.target.worldId === 'string') {
        return requiredWorld(request.target.worldId, id).write(request, caller);
      }
      try {
        await pluginHost.ready;
        const result = await pluginHost.callTool(
          request.params as { pluginId?: string; name: string; input?: unknown },
          {
            principal: caller.principal,
            subjectId: caller.subjectId,
            commandId: id,
            callerKey: JSON.stringify([caller.source.deviceId, caller.principal, caller.subjectId, caller.sourceGeneration]),
            async applyOrganization() {
              throw new PluginRegistryError('INVALID_ARGUMENT', 'target.worldId', 'Plugin tool requires a target world',
                '【待产品定】调用该插件工具需要指定目标世界地址（worldId）。');
            },
            async readOrganization() {
              throw new PluginRegistryError('INVALID_ARGUMENT', 'target.worldId', 'Plugin tool requires a target world',
                '【待产品定】调用该插件工具需要指定目标世界地址（worldId）。');
            },
          },
        );
        return { commandId: id, status: 'applied', commitSequence: 0, result };
      } catch (reason) {
        return pluginErrorReceipt(id, reason);
      }
    }

    let runtime;
    const create = request.method === 'organization.create' && request as CommandEnvelope<'organization.create'>;
    if (create && isCreateWorldRequest(create)) {
      if (create.params.workspace.ownerDeviceId !== caller.source.deviceId) {
        throw localFailure('INVALID_ARGUMENT', id);
      }
      runtime = openWorld(worldAddressFor(create, caller).worldId, true)!;
    } else {
      const worldId = request.target.worldId ??
        (isWorkspaceOperation(request.method) && worlds.size === 1 ? worlds.keys().next().value : undefined);
      if (!worldId) {
        const failure = localFailure('INVALID_ARGUMENT', id);
        if (isWorkspaceOperation(request.method)) failure.error.location = 'workspace.world';
        throw failure;
      }
      runtime = requiredWorld(worldId, id);
    }
    const writing = runtime.write(request, caller);
    if (coldWorldPage && create && isCreateWorldRequest(create)) {
      coldWorldPage = false;
      warmFirstPage();
    }
    return writing;
  }

  const instanceReaders = {
    'plugins.list': readPlugins,
    'tools.list': readTools,
  };
  async function* read(request: WireCommandEnvelope, caller: AuthenticatedCaller, signal: AbortSignal, id: string,
    reader: NonNullable<EngineAssembly['readers']>[string]) {
    // Some projections use the shared reader directly. Wait here as well as in runtime.read for instance-wide queries.
    const installing = request.target.worldId && worlds.get(request.target.worldId)?.firstWrite;
    if (installing) await installing;
    yield* reader(request, { caller, signal, world: worldId => requiredWorld(worldId, id), worldIds: [...worlds.keys()], instanceReaders });
  }

  return {
    read,
    write,
    toolFields: (request: WireCommandEnvelope, receipt?: Receipt) => toolCallFields(pluginHost, request, receipt),
    readers: {
      'organization.read': readInstance,
      'runtime.status': readInstance,
      'plugins.list': readPlugins,
      'tools.list': readTools,
    },
    prewarm() { if (coldWorldPage) assembly.firstWorld?.prewarm(); },
    async close() { await Promise.all([assembly.firstWorld?.close(), ...[...worlds.values()].map(world => world.close())]); },
  };
}
