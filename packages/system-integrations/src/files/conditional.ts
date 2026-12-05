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
import { conflict, createPathGuard, denied, identity, missing, sameFile, within } from './guard.js';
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

const pending = new Map<string, Promise<void>>();
async function locked<T>(keys: string[], operation: () => Promise<T>): Promise<T> {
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
  const journal = new FileJournal(store);
  const guard = createPathGuard(instanceRoot, options.protectedRoots, (parent, name) => journal.hidesStage(parent, name));
  const publish = options.publish ?? nativePublish(platform, options.versionRoot);

  async function rootFor(location: WorkspaceLocation) {
    if (!validLocation(location)) invalid();
    if (!isDeepStrictEqual(location.holder, holder)) denied();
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

  async function read(params: ReadWorkspaceParams) {
    if (!validRead(params)) invalid();
    const location = params.location ?? params.revision!.location;
    return withTarget(location, ({ file, addressed }) => {
      if (params.revision) {
        const contents = journal.read(params.revision);
        if (!sameFile(contents.parent, addressed.id)) conflict();
        return contents;
      }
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
      while (pending.length) {
        const current = pending.pop()!;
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
              obj = guard.entry(dir, name, root.path);
              if (!obj) continue;
              const entryKind = obj.info.isDirectory() ? 'directory' : 'file';
              if (search && entryKind === 'directory') pending.push(child);
              const found = !search || (search.match === 'name' ? name.includes(search.query)
                : entryKind === 'file' && guard.bytes(obj).includes(Buffer.from(search.query)));
              if (found) entries.push({ entryKind, identity: obj.id, location: child,
                ...(search?.match === 'content' && { matchedText: search.query }) });
            } catch (error) {
              if (!['ACCESS_DENIED', 'ENOENT', 'EACCES', 'EPERM', 'ELOOP', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
            } finally { obj?.close(); }
          }
        }, root.path);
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
  function currentVersion(t: Target, location: WorkspaceLocation) {
    const obj = guard.entry(t.parent, t.name, t.root.path);
    if (!obj) return;
    try { return journal.snapshot(location, obj.id, t.addressed.id, guard.bytes(obj), obj.info.ctimeNs); } finally { obj.close(); }
  }
  // Acknowledgement needs the intent's exact staged inode and, for exchange,
  // the displaced object at its nonce name. Matching target bytes alone prove nothing.
  async function reconcile(key: string, id: string, intent: Intent, t: Target, executed = false): Promise<WorkspaceWriteReceipt> {
    if (!sameFile(t.addressed.id, intent.parent) || !sameFile(t.parent.id, intent.targetParent) || t.name !== intent.name) return unknown(id);
    const current = currentVersion(t, intent.location);
    if (!current || !sameFile(current.identity, intent.proposed.identity) || current.digest !== intent.proposed.digest) return unknown(id);
    const stage = stagePath(t, intent);
    let receipt: WorkspaceWriteReceipt = { state: 'written', commandId: id, current };
    if (intent.current) {
      // This is an internal staging object inside the holder's private store.
      // On mismatch, release bytes only if the old object can be authorized.
      let fd: number;
      try { fd = openSync(stage, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
      catch { return unknown(id); }
      try {
        const info = fstatSync(fd, { bigint: true });
        if (!info.isFile()) return unknown(id);
        guard.checkIdentity(info);
        const oldId = identity(info);
        if (info.nlink !== 1n) return unknown(id);
        const bytes = readFileSync(fd);
        if (info.ctimeNs !== fstatSync(fd, { bigint: true }).ctimeNs) return unknown(id);
        if (!sameFile(oldId, intent.current.identity) || digest(bytes) !== intent.current.digest) {
          if (!executed) return unknown(id);
          const displaced = journal.snapshot(intent.location, oldId, t.addressed.id, bytes, info.ctimeNs);
          receipt = { state: 'conflict', commandId: id, current: displaced, proposed: current };
        }
      } finally { closeSync(fd); }
    } else if (!intent.publishedCreate) {
      // For exclusive creates the persisted stage identity binds the new
      // entry. Requiring the native operation's completion marker on recovery
      // also handles filesystems with unstable inode numbers.
      return unknown(id);
    }
    await platform.syncDirectory(t.parent.path);
    return journal.finish(key, receipt);
  }

  async function query(commandId: string, source: FileOrigin = holder) {
    const key = actionKey(commandId, source), record = journal.get(key);
    if (!record) return;
    try {
      return await withTarget(record.intent.location, async t => {
        if (record.receipt) return record.receipt;
        const receipt = await reconcile(key, commandId, record.intent, t);
        if (receipt.state !== 'unknown') {
          const { stageOnTarget, stage, proposed, current } = record.intent;
          const area = stageArea(store, t.parent, stageOnTarget);
          try {
            const ids = [proposed.identity, ...(current ? [current.identity] : [])];
            if (area.remove(stage, ids) && stageOnTarget) journal.freeStage(t.parent.id, stage);
          } finally { area.close(); }
        }
        return receipt;
      });
    } catch (error) {
      if (!record.receipt && ['WRITE_CONFLICT', 'ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return unknown(commandId);
      throw error;
    }
  }

  async function write(commandId: string, params: WriteWorkspaceParams, source: FileOrigin = holder): Promise<WorkspaceWriteReceipt> {
    if (!commandId || !validWrite(params)) invalid();
    const { location, parent, base } = params;
    const key = actionKey(commandId, source), parameterDigest = digest(canonicalJson(params));
    if (base) await read({ revision: base });
    return withTarget(location, async initial => {
      checkParent(initial, parent);
      const locks = ['cmd:' + key, 'entry:' + canonicalJson([initial.parent.id, initial.name.normalize('NFC').toLowerCase()])];
      if (initial.file) locks.push('inode:' + canonicalJson(initial.file.id));
      return locked(locks, async () => {
        const prior = journal.get(key);
        if (prior) {
          if (prior.intent.parameterDigest !== parameterDigest) conflict();
          return (await query(commandId, source))!;
        }
        let bytes: Buffer;
        if (params.upload) {
          if (!options.readUpload) invalid();
          bytes = Buffer.from(await options.readUpload(params.upload));
          if (bytes.length !== params.upload.byteLength || digest(bytes) !== params.upload.asset.version.digest) invalid();
        } else {
          bytes = Buffer.from(params.bytesBase64!, 'base64');
          if (bytes.toString('base64') !== params.bytesBase64) invalid();
        }
        return withTarget(location, async t => {
          checkParent(t, parent);
          if (!sameFile(t.parent.id, initial.parent.id) || t.name !== initial.name) conflict();
          const current = currentVersion(t, location);
          if (base && !current) conflict();
          const stageOnTarget = storeVolume !== t.parent.id.volumeId || (process.platform === 'linux' && !!base);
          const stage = '.rawdesk-' + randomUUID();
          const area = stageArea(store, t.parent, stageOnTarget);
          const owned: FileIdentity[] = [];
          let claimed = false, finished = false;
          try {
            if (stageOnTarget) journal.reserveStage(t.parent.id, stage);
            const staged = area.write(stage, bytes, t.file ? Number(t.file.info.mode & 0o777n) : 0o600);
            owned.push(staged.id);
            const proposed = journal.snapshot(location, staged.id, parent, bytes, staged.stamp);
            await platform.syncDirectory(area.directory);
            const intent: Intent = { parameterDigest, location, parent, targetParent: t.parent.id, name: t.name,
              ...(current && { current }), proposed, stage, stageOnTarget };
            if (!journal.claim(key, intent)) {
              if (journal.get(key)!.intent.parameterDigest !== parameterDigest) conflict();
              return (await query(commandId, source))!;
            }
            claimed = true;
            const saveConflict = (actual: WorkspaceFileVersion) => {
              const receipt = journal.finish(key, { state: 'conflict', commandId, current: actual, proposed });
              finished = true;
              return receipt;
            };
            const registered = await rootFor(location);
            try { if (!sameFile(registered.id, t.root.id)) conflict(); } finally { registered.close(); }
            checkParent(t, parent);
            const latest = currentVersion(t, location);
            if (latest && (!base || !journal.sameObservation(base, latest) ||
                t.file!.info.nlink > 1n)) return saveConflict(latest);
            if (base && !latest) return unknown(commandId);
            t.file?.verify();
            let result: Awaited<ReturnType<Publish>>;
            try {
              result = await publish({ parent: t.parent, name: t.name, stagedDirectory: area.fd, stage: area.path(stage), proposed: staged.id,
                ...(base && { base: base.identity }) });
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ACCESS_DENIED') throw error;
              return unknown(commandId);
            }
            checkParent(t, parent);
            if (result !== 'published') {
              const actual = currentVersion(t, location);
              if (actual) return saveConflict(actual);
              return unknown(commandId);
            }
            if (current) owned.push(current.identity);
            if (!base) journal.markCreate(key, intent);
            const receipt = await reconcile(key, commandId, intent, t, true);
            finished = receipt.state !== 'unknown';
            if (receipt.current) owned.push(receipt.current.identity);
            return receipt;
          } finally {
            try {
              if ((!claimed || finished) && area.remove(stage, owned) && stageOnTarget) journal.freeStage(t.parent.id, stage);
            } finally { area.close(); }
          }
        });
      });
    });
  }
  return {
    read, write, query, close: () => journal.close(),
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
