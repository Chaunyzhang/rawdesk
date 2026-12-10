import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { canonicalJson } from '@rawdesk/contracts/base';
import type { AuthenticatedMailLink } from '@rawdesk/contracts/devices';
import type { InstanceAddress, WorkspaceRef } from '@rawdesk/contracts/base';
import type { ChunkManifest, FileIdentity, FindWorkspaceParams, ListWorkspaceParams, ReadWorkspaceParams, ResolvedWorkspace,
  WorkspaceEntry, WorkspaceFileVersion, WorkspaceListing, WorkspaceLocation, WorkspaceWriteReceipt, WriteWorkspaceParams } from '@rawdesk/contracts/work';
import { getValidator } from '@rawdesk/contracts/work/validate';
import { conflict, createPathGuard, denied, identity, sameFile, within } from './guard.js';
import type { OpenObject } from './guard.js';
import { digest, FileJournal, type Intent } from './journal.js';
import { stageArea } from './staging.js';
import { nativePublish, type PlatformFiles, type Publish } from './publish.js';

export { createPathGuard, type OpenObject, type PathGuard } from './guard.js';
export { gitDirectories } from './git-guard.js';
export { nativePublish, type PlatformFiles, type Publish } from './publish.js';

export interface WorkspaceFilesOptions {
  instanceRoot: string;
  holder: InstanceAddress;
  // createWorktreeHolder.resolve binds this to the supervisor's registered root.
  resolve(ref: WorkspaceRef): Promise<{ realPath: string; selectedPath?: string; identity: ResolvedWorkspace }>;
  platform: PlatformFiles;
  versionRoot?: string;
  connectionGeneration?: number;
  protectedRoots?: readonly string[];
  publish?: Publish;
  // Bound to the authenticated, fully verified upload on this holder.
  readUpload?(manifest: ChunkManifest): Promise<Uint8Array>;
  /** Test-only flag to skip fsync and use NORMAL WAL sync on local workspace storage. */
  testSkipSync?: boolean;
}

// The transport supplies a stable source for remote requests. Reconnection
// changes its connection generation but does not create a new file action.
export type FileOrigin = InstanceAddress | Pick<AuthenticatedMailLink, 'source' | 'sourceGeneration'>;
const validLocation = getValidator('#/definitions/WorkspaceLocation');
const validWrite = getValidator('#/definitions/WriteWorkspaceParams');
const validRead = getValidator('#/definitions/ReadWorkspaceParams');
const validList = getValidator('#/definitions/ListWorkspaceParams');
const validFind = getValidator('#/definitions/FindWorkspaceParams');
function invalid(): never {
  throw Object.assign(new Error('Invalid workspace request'), { code: 'INVALID_ARGUMENT', location: 'params', retry: 'correctInput' });
}

// Separate holders never block one another. Adapters opened on the same
// local journal share serialization until the last adapter closes.
const holders = new Map<string, { pending: Map<string, Promise<void>>; users: number }>();
async function locked<T>(pending: Map<string, Promise<void>>, keys: string[], operation: () => Promise<T>): Promise<T> {
  const previous = keys.map(key => pending.get(key));
  const { promise, resolve: release } = Promise.withResolvers<void>();
  for (const key of keys) pending.set(key, promise);
  try { await Promise.all(previous); return await operation(); }
  finally {
    release();
    for (const key of keys) if (pending.get(key) === promise) pending.delete(key);
  }
}
const unknown = (commandId: string): WorkspaceWriteReceipt => ({ commandId, state: 'unknown', reason: 'PUBLICATION_UNCONFIRMED' });

interface Target {
  root: OpenObject;
  addressed: OpenObject;
  parent: OpenObject;
  file: OpenObject | undefined;
  name: string;
}

export function createWorkspaceFiles(options: WorkspaceFilesOptions) {
  const { holder, instanceRoot, platform } = options;
  const store = join(instanceRoot, 'workspace-files');
  mkdirSync(store, { recursive: true, mode: 0o700 });
  if (realpathSync.native(store) !== join(realpathSync.native(instanceRoot), 'workspace-files')) denied();
  const storeVolume = String(statSync(store, { bigint: true }).dev);
  const skipSync = Boolean(options.testSkipSync);
  const journal = new FileJournal(store, skipSync);
  const guard = createPathGuard(instanceRoot, options.protectedRoots, (parent, name) => journal.hidesStage(parent, name), skipSync);
  const native = nativePublish(platform, options.versionRoot);
  const publish = options.publish ?? native;
  const storeKey = realpathSync.native(store);
  const locks = holders.get(storeKey) ?? { pending: new Map<string, Promise<void>>(), users: 0 };
  holders.set(storeKey, locks);
  locks.users++;
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    journal.close();
    if (--locks.users === 0) holders.delete(storeKey);
  }
  function checkHolder(address: InstanceAddress) {
    if (!isDeepStrictEqual(address, holder)) throw Object.assign(new Error('Workspace holder mismatch'),
      { code: 'PEER_IDENTITY_MISMATCH', location: 'holder', retry: 'none' });
  }

  async function rootFor(location: WorkspaceLocation) {
    if (!validLocation(location)) invalid();
    checkHolder(location.holder);
    if (process.platform === 'win32' && location.relativePath.split('/').some(name =>
      name !== '.' && (/[:*?"<>|]|[ .]$/.test(name) || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(name)))) denied();
    const ref = { ownerDeviceId: holder.deviceId, rootId: location.rootId, relativePath: '.' };
    const registered = await options.resolve(ref);
    const root = guard.open(registered.selectedPath ?? registered.realPath);
    if (root.path !== registered.realPath || !root.info.isDirectory() || !sameFile(root.id, registered.identity) || !isDeepStrictEqual(registered.identity.workspace, ref)) {
      root.close(); conflict();
    }
    return root;
  }

  async function withTarget<T>(location: WorkspaceLocation, action: (target: Target) => T | Promise<T>): Promise<T> {
    const root = await rootFor(location), opened = [root];
    try {
      const selected = resolve(root.path, location.relativePath);
      if (selected === root.path || !within(root.path, selected)) denied();
      const addressed = guard.open(dirname(selected), root.path);
      opened.push(addressed);
      const file = guard.entry(addressed, basename(selected), root.path);
      if (file) opened.push(file);
      const actual = file?.path ?? join(addressed.path, basename(selected));
      const parent = guard.open(dirname(actual), root.path);
      opened.push(parent);
      return await action({ root, addressed, file, parent, name: basename(actual) });
    } finally { for (const obj of opened.reverse()) obj.close(); }
  }

  async function authorizeStored(location: WorkspaceLocation, ...ids: FileIdentity[]) {
    const root = await rootFor(location);
    try { guard.checkStored(resolve(root.path, location.relativePath), ...ids); }
    finally { root.close(); }
  }
  async function read(params: ReadWorkspaceParams) {
    if (!validRead(params)) invalid();
    if (params.revision) {
      const revision = params.revision, root = await rootFor(revision.location);
      try {
        const path = resolve(root.path, revision.location.relativePath);
        guard.checkStored(path, revision.identity);
        const contents = journal.read(revision);
        guard.checkStored(path, contents.parent);
        return contents;
      } finally { root.close(); }
    }
    const location = params.location!;
    return withTarget(location, ({ file, addressed }) => {
      if (!file) conflict();
      const bytes = guard.bytes(file);
      const revision = journal.snapshot(location, file.id, addressed.id, bytes, file.info.ctimeNs);
      return { revision, parent: addressed.id, bytesBase64: bytes.toString('base64') };
    });
  }

  async function listing(location: WorkspaceLocation, search?: FindWorkspaceParams): Promise<WorkspaceListing> {
    const root = await rootFor(location);
    try {
      const entries: WorkspaceEntry[] = [];
      const pending = [location], visited = new Set<string>();
      let directory: FileIdentity | undefined;
      const links = new Map();
      const skippable = (error: unknown) => ['ACCESS_DENIED', 'ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR',
        ...(search ? ['WRITE_CONFLICT'] : [])].includes((error as NodeJS.ErrnoException).code ?? '');
      while (pending.length) {
        const current = pending.pop()!;
        const children: WorkspaceLocation[] = [];
        const foundEntries: WorkspaceEntry[] = [];
        try {
          guard.inspect(resolve(root.path, current.relativePath), dir => {
            if (!dir.info.isDirectory()) denied();
            directory ??= dir.id;
            const key = canonicalJson(dir.id);
            if (visited.has(key)) return;
            visited.add(key);
            for (const name of readdirSync(dir.path).sort()) {
              const child = { ...location, relativePath: posix.join(current.relativePath, name) };
              let obj: OpenObject | undefined;
              try {
                obj = guard.entry(dir, name, root.path, links);
                if (!obj) continue;
                const entryKind = obj.info.isDirectory() ? 'directory' : 'file';
                if (search && entryKind === 'directory') children.push(child);
                const found = !search || (search.match === 'name' ? name.includes(search.query)
                  : entryKind === 'file' && guard.bytes(obj).includes(Buffer.from(search.query)));
                if (found) foundEntries.push({ entryKind, identity: obj.id, location: child,
                  ...(search?.match === 'content' && { matchedText: search.query }) });
              } catch (error) {
                if (!skippable(error)) throw error;
              } finally { obj?.close(); }
            }
          }, root.path, links);
        } catch (error) {
          if (current === location || !skippable(error)) throw error;
          continue;
        }
        for (const entry of foundEntries) entries.push(entry);
        for (const child of children.reverse()) pending.push(child);
      }
      root.verify();
      return { directory: directory!, entries, position: { target: holder, complete: true, filter: search ? { ...search } : { ...location },
        snapshotId: randomUUID(), watermark: journal.watermark(), connectionGeneration: options.connectionGeneration ?? 0 } };
    } finally { root.close(); }
  }

  function actionKey(commandId: string, origin: FileOrigin) {
    return 'source' in origin ? canonicalJson([origin.source, origin.sourceGeneration, commandId])
      : canonicalJson([origin.deviceId, origin.instanceId, commandId]);
  }
  function stagePath(t: Target, intent: Intent) { return join(intent.stageOnTarget ? t.parent.path : store, intent.stage); }
  function checkParent(t: Target, parent: FileIdentity) {
    t.root.verify(); t.addressed.verify(); t.parent.verify();
    if (!sameFile(t.addressed.id, parent)) conflict();
  }
  function observe(t: Target, location: WorkspaceLocation) {
    const obj = guard.entry(t.parent, t.name, t.root.path);
    if (!obj) return;
    try {
      return { version: journal.snapshot(location, obj.id, t.addressed.id, guard.bytes(obj), obj.info.ctimeNs),
        links: obj.info.nlink };
    } finally { obj.close(); }
  }
  function sameContents(version: WorkspaceFileVersion | undefined, expected: WorkspaceFileVersion) {
    return !!version && sameFile(version.identity, expected.identity) && version.digest === expected.digest;
  }
  function stagedVersion(t: Target, intent: Intent) {
    let fd: number;
    try { fd = openSync(stagePath(t, intent), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
    catch { return; }
    try {
      const info = fstatSync(fd, { bigint: true });
      if (!info.isFile() || info.nlink !== 1n) return;
      guard.checkIdentity(info);
      const bytes = readFileSync(fd);
      if (info.ctimeNs !== fstatSync(fd, { bigint: true }).ctimeNs) return;
      return journal.snapshot(intent.location, identity(info), intent.parent, bytes, info.ctimeNs);
    } finally { closeSync(fd); }
  }

  async function reconcile(key: string, id: string, intent: Intent, t: Target): Promise<WorkspaceWriteReceipt> {
    const saved = journal.get(key)?.receipt;
    if (saved) return saved;
    checkParent(t, intent.parent);
    if (!sameFile(t.parent.id, intent.targetParent) || t.name !== intent.name) return unknown(id);
    let current = observe(t, intent.location)?.version;
    if (!current) return unknown(id);
    let receipt: WorkspaceWriteReceipt;
    if (intent.current) {
      if (!intent.displaced && !sameContents(current, intent.proposed)) return unknown(id);
      const stage = stagedVersion(t, intent);
      if (!stage) return unknown(id);
      if (!intent.displaced && !sameContents(stage, intent.current)) {
        // Persist both immutable sides before attempting the compensating
        // exchange. Restart can then recognize either orientation of the pair.
        intent.displaced = stage;
        journal.updateIntent(key, intent);
      }
      if (intent.displaced) {
        if (sameContents(current, intent.proposed) && sameContents(stage, intent.displaced)) {
          const area = stageArea(store, t.parent, intent.stageOnTarget, skipSync);
          try {
            await native({ parent: t.parent, name: t.name, stage: area.path(intent.stage), stagedDirectory: area.fd,
              base: current.identity, proposed: stage.identity });
          } finally { await area.close(); }
        }
        current = observe(t, intent.location)?.version;
        if (!current) return unknown(id);
        const other = stagedVersion(t, intent);
        if (!other) return unknown(id);
        // The saved displaced version also identifies the first exchange when
        // another writer wins the race to the live name before restoration.
        if (!sameFile(other.identity, intent.proposed.identity) && !sameFile(other.identity, intent.displaced.identity)) return unknown(id);
        if (!sameContents(other, intent.proposed) && !sameContents(other, intent.displaced)) {
          // A third edit landed on the exchanged inode during restoration.
          // Keep its immutable reference with the action before releasing the stage.
          intent.displacedDuringRestore = other;
          journal.updateIntent(key, intent);
        }
        // If restoration was unsupported, the live name still contains our
        // proposal. In that orientation the displaced edit is the other side.
        const alternate = sameContents(current, intent.proposed) ? intent.displaced : intent.proposed;
        receipt = { state: 'conflict', commandId: id, current, proposed: alternate };
      } else {
        receipt = { state: 'written', commandId: id, current };
      }
    } else {
      if (!intent.publishedCreate || !sameContents(current, intent.proposed)) return unknown(id);
      receipt = { state: 'written', commandId: id, current };
    }
    try { await platform.syncDirectory(t.parent.path); } catch { return unknown(id); }
    return journal.finish(key, receipt);
  }

  function targetLocks(t: Target) {
    const keys = ['entry:' + canonicalJson([t.parent.id, t.name.normalize('NFC').toLowerCase()])];
    if (t.file) keys.push('inode:' + canonicalJson(t.file.id));
    return keys;
  }
  async function reconcileRecord(key: string, id: string, record: NonNullable<ReturnType<FileJournal['get']>>) {
    const { intent } = record;
    await authorizeStored(intent.location, intent.parent, intent.targetParent);
    if (record.receipt) return record.receipt;
    try {
      return await withTarget(intent.location, t => locked(locks.pending, targetLocks(t), async () => {
        const receipt = await reconcile(key, id, intent, t);
        if (receipt.state !== 'unknown') {
          const area = stageArea(store, t.parent, intent.stageOnTarget, skipSync);
          try {
            const owned = [intent.proposed.identity, ...(intent.current ? [intent.current.identity] : []),
              ...(intent.displaced ? [intent.displaced.identity] : [])];
            if (await area.remove(intent.stage, owned) && intent.stageOnTarget) journal.freeStage(t.parent.id, intent.stage);
          } finally { await area.close(); }
        }
        return receipt;
      }));
    } catch (error) {
      if (['WRITE_CONFLICT', 'ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return unknown(id);
      throw error;
    }
  }
  function query(commandId: string, source: FileOrigin = holder) {
    const key = actionKey(commandId, source);
    return locked(locks.pending, ['cmd:' + key], async () => {
      const record = journal.get(key);
      if (record) return reconcileRecord(key, commandId, record);
    });
  }

  async function publishIntent(key: string, commandId: string, t: Target, intent: Intent, area: ReturnType<typeof stageArea>) {
    let result: Awaited<ReturnType<Publish>>;
    try {
      result = await publish({ parent: t.parent, name: t.name, stagedDirectory: area.fd, stage: area.path(intent.stage),
        proposed: intent.proposed.identity, ...(intent.current && { base: intent.current.identity }) });
    } catch (error) {
      if ((error as { unpublished?: boolean }).unpublished) {
        journal.discardUnpublished(key);
        throw error;
      }
      return unknown(commandId);
    }
    if (result !== 'published') {
      try {
        checkParent(t, intent.parent);
        const actual = observe(t, intent.location)?.version;
        if (!actual) {
          if (result === 'separate') throw Object.assign(new Error('Exclusive publication unavailable'), { code: 'EXTERNAL_UNAVAILABLE' });
          conflict();
        }
        return journal.finish(key, { state: 'conflict', commandId, current: actual, proposed: intent.proposed });
      } catch (error) { journal.discardUnpublished(key); throw error; }
    }
    try {
      if (!intent.current) {
        intent.publishedCreate = true;
        journal.updateIntent(key, intent);
      }
      return await reconcile(key, commandId, intent, t);
    } catch { return unknown(commandId); }
  }

  async function inputBytes(params: WriteWorkspaceParams) {
    if (params.upload) {
      if (!options.readUpload) invalid();
      const bytes = Buffer.from(await options.readUpload(params.upload));
      if (bytes.length !== params.upload.byteLength || digest(bytes) !== params.upload.asset.version.digest) invalid();
      return bytes;
    }
    const bytes = Buffer.from(params.bytesBase64!, 'base64');
    if (bytes.toString('base64') !== params.bytesBase64) invalid();
    return bytes;
  }

  async function write(commandId: string, params: WriteWorkspaceParams, source: FileOrigin = holder): Promise<WorkspaceWriteReceipt> {
    if (!commandId || !validWrite(params)) invalid();
    const { location, parent, base } = params;
    checkHolder(location.holder);
    if (params.upload) checkHolder(params.upload.asset.version.holder);
    const key = actionKey(commandId, source), parameterDigest = digest(canonicalJson(params));
    function replay(record: NonNullable<ReturnType<FileJournal['get']>>) {
      if (record.intent.parameterDigest !== parameterDigest) conflict();
      return reconcileRecord(key, commandId, record);
    }

    async function stageWrite(t: Target, bytes: Buffer) {
      const stageOnTarget = storeVolume !== t.parent.id.volumeId || (process.platform === 'linux' && !!base);
      const stage = '.rawdesk-' + randomUUID(), area = stageArea(store, t.parent, stageOnTarget, skipSync);
      const owned: FileIdentity[] = [];
      try {
        if (stageOnTarget) journal.reserveStage(t.parent.id, stage);
        const staged = await area.write(stage, bytes, t.file ? Number(t.file.info.mode & 0o777n) : 0o600);
        owned.push(staged.id);
        const proposed = journal.snapshot(location, staged.id, parent, bytes, staged.stamp);
        await platform.syncDirectory(area.directory);
        // The final binding, baseline and link count all come from this open
        // after staging. A known conflict is inserted with its receipt.
        return await withTarget(location, async final => {
          checkParent(final, parent);
          if (!sameFile(final.root.id, t.root.id) || !sameFile(final.parent.id, t.parent.id) || final.name !== t.name) conflict();
          const latest = observe(final, location);
          if (base && !latest) conflict();
          const current = latest?.version;
          const intent: Intent = { parameterDigest, location, parent, targetParent: final.parent.id, name: final.name,
            ...(current && { current }), proposed, stage, stageOnTarget };
          const preConflict: WorkspaceWriteReceipt | undefined = latest && (!base || latest.links > 1n || !journal.sameObservation(base, latest.version))
            ? { commandId, state: 'conflict', current: latest.version, proposed } : undefined;
          final.file?.verify();
          if (!journal.claim(key, intent, preConflict)) return;
          return preConflict ?? publishIntent(key, commandId, final, intent, area);
        });
      } finally {
        try {
          const record = journal.get(key);
          const mine = record?.intent.stage === stage ? record : undefined;
          if (!mine || mine.receipt) {
            if (mine?.intent.current) owned.push(mine.intent.current.identity);
            if (mine?.intent.displaced) owned.push(mine.intent.displaced.identity);
            if (await area.remove(stage, owned) && stageOnTarget) journal.freeStage(t.parent.id, stage);
          }
        } finally { await area.close(); }
      }
    }

    return locked(locks.pending, ['cmd:' + key], async () => {
      const prior = journal.get(key);
      if (prior) return replay(prior);
      if (base) await read({ revision: base });
      const receipt = await withTarget(location, initial => {
        checkParent(initial, parent);
        return locked(locks.pending, targetLocks(initial), async () => {
          const bytes = await inputBytes(params);
          return withTarget(location, t => {
            checkParent(t, parent);
            if (!sameFile(t.parent.id, initial.parent.id) || t.name !== initial.name) conflict();
            return stageWrite(t, bytes);
          });
        });
      });
      return receipt ?? replay(journal.get(key)!);
    });
  }
  return {
    read, write, query, close,
    async list(params: ListWorkspaceParams) {
      if (!validList(params) || params.cursor !== undefined) invalid();
      const { holder, rootId, relativePath } = params;
      return listing({ holder, rootId, relativePath });
    },
    async find(params: FindWorkspaceParams) {
      if (!validFind(params) || params.cursor !== undefined) invalid();
      return listing(params.under, params);
    },
    // Consumers (including Git/transfer) must use the verified handle during
    // the callback, never cache a path as authorization for a later operation.
    async withObject<T>(location: WorkspaceLocation, run: (object: OpenObject) => Promise<T>) {
      const root = await rootFor(location);
      try {
        const obj = guard.open(resolve(root.path, location.relativePath), root.path);
        try { const value = await run(obj); obj.verify(); root.verify(); return value; } finally { obj.close(); }
      } finally { root.close(); }
    },
    nativeEditing: { preWriteBaseline: false, protection: 'workspace-api-only' } as const,
  };
}

export type WorkspaceFiles = ReturnType<typeof createWorkspaceFiles>;
