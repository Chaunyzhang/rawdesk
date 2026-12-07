import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { BroadcastChannel } from 'node:worker_threads';
import { publishInboxChanges } from '@rawdesk/command-runtime/inbox-commands';
import type { AuthenticatedCaller } from '@rawdesk/command-runtime/ports';
import {
  isCreateWorldRequest, platformLayout, type CommandEnvelope, type CreatedOrganization, type Receipt,
  type WireCommandEnvelope, type WorldAddress, type WorkspaceRef,
} from '@rawdesk/contracts/base';
import type { OrganizationSubject } from '@rawdesk/contracts/organization';
import { isWorkspaceOperation, localFailure } from '@rawdesk/device-transport/local';
import { markCommand } from '@rawdesk/diagnostics/control-timing';
import { worldAddressFor } from '@rawdesk/organization/preset';
import { organizationObject } from '@rawdesk/organization/relations';
import { startWorldReader, type WorldRead, type WorldSnapshot } from '@rawdesk/sqlite-store/read-worker';
import { incompleteWorldInstall, type WorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { startWorldWriter } from '@rawdesk/sqlite-store/writer';
import type { EngineAssembly, EngineStart } from '../server.js';
import { startCollection } from './final-collection.js';
import type { FinalReaders } from './final-reader.js';
import { bindWorldWriter, presetManifest, type Start } from './writer-config.js';

export interface ReadWorld {
  readonly changed: AbortSignal;
  read(query?: WorldRead): Promise<WorldSnapshot>;
}
interface WorldRuntime extends ReadWorld {
  readonly firstWrite: Promise<Receipt> | undefined;
  write(command: WireCommandEnvelope, caller: AuthenticatedCaller): Promise<Receipt>;
  close(): Promise<void>;
}
export interface ReadContext {
  caller: AuthenticatedCaller;
  signal: AbortSignal;
  readonly worldIds?: readonly string[];
  world(id: string): ReadWorld;
}

function worldRuntime(world: WorldAddress, path: string, presets: string, assembly: EngineAssembly, defaultWriter: URL, ready: boolean): WorldRuntime {
  const db = { ...assembly.writerData, world, path, presets, rawdeskMailWriter: assembly.writerEntry === undefined };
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
        isCreateWorldRequest(command as CommandEnvelope<'organization.create'>), ...(shared && { readerPort: shared.writerPort() }) },
        assembly.writerEntry ?? defaultWriter, assembly.firstWorld?.take);
      markCommand(command, 'queuedMs');
      const pending = writer.request({ command, caller });
      if (!ready) firstWrite ??= pending;
      try {
        const receipt = await pending;
        ready = true;
        changed.abort();
        changed = new AbortController();
        return receipt;
      } finally { if (firstWrite === pending) firstWrite = undefined; }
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

// Rebuild the roster from the current organization, business and role rows at one committed watermark.
function roster(world: WorldAddress, snapshot: WorldSnapshot): CreatedOrganization | undefined {
  const organization = snapshot.rows.find(({ ref }) => ref.domain === 'organization.world' && ref.id === world.worldId);
  if (!organization) return undefined;
  const { businessId, roleIds } = organization.row.value;
  const business = snapshot.rows.find(({ ref }) => ref.domain === 'organization.business' && ref.id === businessId);
  if (!business) throw new Error('Missing organization business');
  const reader = { world, readRow: (ref: { domain: string; id: string }) =>
    snapshot.rows.find(item => item.ref.domain === ref.domain && item.ref.id === ref.id)?.row };
  const kinds: Readonly<Record<string, OrganizationSubject['kind']>> = {
    'organization.world': 'world', 'organization.business': 'node', 'organization.role': 'role',
  };
  const objects = snapshot.rows.flatMap(({ ref }) => {
    const kind = kinds[ref.domain];
    const object = kind && organizationObject(reader, { kind, id: ref.id });
    return object ? [object] : [];
  });
  const roles = (roleIds as string[]).flatMap(id => {
    const object = objects.find(item => item.subject.kind === 'role' && item.subject.id === id);
    if (!object) throw new Error('Missing organization role');
    return object.archived ? [] : [{ address: { ...world, roleId: id }, displayName: object.values.displayName! }];
  });
  const workspace = objects.find(item => item.subject.kind === 'world')?.values.office ?? business.row.value.workspace as WorkspaceRef;
  return { world, version: organization.row.version, roles, workspace, structure: { objects } };
}

export async function readRoster(world: WorldAddress, runtime: Pick<ReadWorld, 'read'>) {
  const snapshot = await runtime.read({ domains: [
    'organization.world', 'organization.business', 'organization.role', 'organization.worker', 'organization.relation',
  ] });
  return roster(world, snapshot);
}

export function openWorlds(options: EngineStart, assembly: EngineAssembly, defaultWriter: URL, warmFirstPage: () => void) {
  const { endpoint, instance, launch, buildId } = options;
  const directory = join(endpoint.instanceRoot, 'worlds');
  const worlds = new Map<string, WorldRuntime>();
  function openWorld(id: string, create = false) {
    let runtime = worlds.get(id);
    if (!runtime) {
      const path = platformLayout().worldDatabase(endpoint.instanceRoot, id);
      const installed = existsSync(path) && !incompleteWorldInstall(path);
      if (create) mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      else if (!installed) return undefined;
      runtime = worldRuntime({ ...instance, worldId: id }, path, options.presets, assembly, defaultWriter, installed);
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
    for (const id of [...worlds.keys()].sort()) {
      const world = { ...instance, worldId: id };
      const runtime = worlds.get(id)!;
      if (status) {
        const snapshot = await runtime.read({ domains: ['organization.world'] });
        if (snapshot.rows.some(({ ref }) => ref.id === id)) watermarks.push({ world, commitSequence: snapshot.watermark });
      } else {
        const current = await readRoster(world, runtime);
        if (current) organizations.push(current);
      }
    }
    yield status ? { instance, engineLaunchId: launch, buildId, worlds: watermarks } : { worlds: organizations };
  }

  let coldWorldPage = worlds.size === 0;
  function requiredWorld(worldId: string, commandId: string) {
    const runtime = openWorld(worldId);
    if (!runtime) throw localFailure('INVALID_ARGUMENT', commandId);
    return runtime;
  }

  function write(request: WireCommandEnvelope, caller: AuthenticatedCaller, id: string) {
    let runtime;
    const create = request.method === 'organization.create' && request as CommandEnvelope<'organization.create'>;
    if (create && isCreateWorldRequest(create)) {
      if (create.params.workspace.ownerDeviceId !== caller.source.deviceId || create.params.presetId !== presetManifest(options.presets).id) {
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

  async function* read(request: WireCommandEnvelope, caller: AuthenticatedCaller, signal: AbortSignal, id: string,
    reader: NonNullable<EngineAssembly['readers']>[string]) {
    // Some projections use the shared reader directly. Wait here as well as in runtime.read for instance-wide queries.
    const installing = request.target.worldId && worlds.get(request.target.worldId)?.firstWrite;
    if (installing) await installing;
    yield* reader(request, { caller, signal, world: worldId => requiredWorld(worldId, id), worldIds: [...worlds.keys()] });
  }

  return {
    read, write, readers: { 'organization.read': readInstance, 'runtime.status': readInstance },
    prewarm() { if (coldWorldPage) assembly.firstWorld?.prewarm(); },
    async close() { await Promise.all([assembly.firstWorld?.close(), ...[...worlds.values()].map(world => world.close())]); },
  };
}

// Runs only on the world's writer thread. All consumers observe the sequence after its transaction commits.
export function startWorldCommits(options: Start, world: WorldAddress, binding: WorldDatabase & { initializeEmpty?: boolean },
  readers: FinalReaders) {
  const runtime = bindWorldWriter(options, world, binding);
  const { db, identity, previous, candidate, state, bound } = runtime;
  const collection = startCollection(readers, options, world, db, bound.transactions);
  if (state.active && !previous) collection.register(identity);
  if (state.active) collection.start();
  const committed = new BroadcastChannel(options.launch + '/' + world.worldId);
  const inboxRows = db.prepare("SELECT 1 FROM current_rows WHERE domain='owner-inbox.item' AND commit_sequence=? LIMIT 1");
  const publish = (sequence: number) => committed.postMessage(sequence);
  const writer = publishInboxChanges(collection.writer, sequence => !!inboxRows.get(sequence), publish);
  const recoverOnOpen = !previous && !candidate && !options.initial?.some(c => c.worldId === world.worldId);
  return { db, identity, state, bound, cut: runtime.cut, collection, committed, writer, publish, recoverOnOpen };
}
