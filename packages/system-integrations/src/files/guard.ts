import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { userInfo } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { platformLayout } from '@rawdesk/contracts/base';
import type { FileIdentity } from '@rawdesk/contracts/work';

export function denied(): never {
  throw Object.assign(new Error('Workspace object is not accessible'), { code: 'ACCESS_DENIED', location: 'workspace', retry: 'none' });
}
export function conflict(): never {
  throw Object.assign(new Error('Workspace binding changed'), { code: 'WRITE_CONFLICT', location: 'workspace', retry: 'reconcileFirst' });
}
export function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
export function identity(info: BigIntStats): FileIdentity {
  if (info.ino === 0n) denied();
  return { volumeId: String(info.dev), fileId: String(info.ino) };
}
export function sameFile(a: FileIdentity, b: FileIdentity) {
  return a.volumeId === b.volumeId && a.fileId === b.fileId;
}
function key(info: BigIntStats) { return info.dev + '/' + info.ino; }
export function within(root: string, path: string) {
  const rel = relative(root, path);
  return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}

export interface OpenObject {
  fd: number | undefined;
  path: string;
  info: BigIntStats;
  id: FileIdentity;
  verify(): void;
  close(): void;
}

export function createPathGuard(instanceRoot: string, extra: readonly string[] = [],
  hidesStage?: (parent: FileIdentity, name: string) => boolean, skipSync = false) {
  function isStage(path: string) {
    const name = process.platform === 'linux' ? basename(path) : basename(path).toLowerCase();
    if (!name.startsWith('.rawdesk-')) return false;
    const parent = identity(statSync(dirname(path), { bigint: true }));
    if (hidesStage) return hidesStage(parent, name);
    // A Git-only holder also observes private pending entries after restart.
    const log = join(instanceRoot, 'workspace-files', 'actions.sqlite');
    try { statSync(log); } catch (error) { if (missing(error)) return false; denied(); }
    const db = new DatabaseSync(log, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout=5000');
      return !!db.prepare('SELECT 1 FROM staging WHERE volume=? AND directory=? AND name=?').get(parent.volumeId, parent.fileId, name);
    } finally { db.close(); }
  }
  const home = userInfo().homedir;
  const dataHome = process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME;
  const layoutRoot = (override?: string) => dirname(dirname(platformLayout().instanceRoot(home, 'prod', override)));
  const roaming = join(home, 'AppData', 'Roaming'), local = join(home, 'AppData', 'Local');
  const keys = process.platform === 'darwin' ? [join(home, 'Library', 'Keychains')] :
    process.platform === 'win32' ? [
      ...[local, process.env.LOCALAPPDATA || local, roaming, process.env.APPDATA || roaming].map(p => join(p, 'Microsoft', 'Credentials')),
      ...[roaming, process.env.APPDATA || roaming].map(p => join(p, 'Microsoft', 'Protect')),
    ] : [join(home, '.local', 'share', 'keyrings'), join(dataHome || join(home, '.local', 'share'), 'keyrings')];
  const instances = dirname(resolve(instanceRoot));
  const installation = basename(instances) === 'instances'
    ? (basename(dirname(instances)).toLowerCase() === 'rawdesk' ? dirname(instances) : instances) : instanceRoot;
  function canonicalPrefix(path: string): string {
    try { return realpathSync.native(path); }
    catch (error) {
      if (!missing(error) || path === dirname(path)) throw error;
      return join(canonicalPrefix(dirname(path)), basename(path));
    }
  }
  const zones = [...new Set([instanceRoot, installation, layoutRoot(), layoutRoot(dataHome),
    ...(process.platform === 'win32' && process.env.APPDATA ? [layoutRoot(process.env.APPDATA)] : []), join(home, '.ssh'),
    join(home, '.gnupg'), ...keys, ...extra].map(p => resolve(p)))];
  const fold = (p: string) => process.platform === 'linux' ? p : p.normalize('NFC').toLowerCase();
  const protectedNames = new Set(zones.map(fold));
  function checkName(path: string) {
    const name = fold(path);
    for (const zone of protectedNames) if (within(zone, name)) denied();
  }
  const protectedIds = new Set<string>();
  const zoneId = (info: BigIntStats) => key(info) + '/' + info.birthtimeNs;
  let recorded = new Set<string>();
  let loaded = false;
  function rememberZones() {
    if (loaded && [...protectedIds].every(id => recorded.has(id))) return;
    const directory = join(instanceRoot, 'workspace-files');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (realpathSync.native(directory) !== join(realpathSync.native(instanceRoot), 'workspace-files')) denied();
    // A protected directory may have a different name when the holder
    // restarts. Keep object identities only, including birth time for reuse.
    const db = new DatabaseSync(join(directory, 'protected-identities.sqlite'));
    try {
      db.exec(skipSync ? 'PRAGMA busy_timeout=5000; PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY; CREATE TABLE IF NOT EXISTS zones(id TEXT PRIMARY KEY)'
        : 'PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; CREATE TABLE IF NOT EXISTS zones(id TEXT PRIMARY KEY)');
      const insert = db.prepare('INSERT OR IGNORE INTO zones VALUES (?)');
      for (const id of protectedIds) if (!recorded.has(id)) insert.run(id);
      recorded = new Set(db.prepare('SELECT id FROM zones').all().map(row => String(row.id)));
      for (const id of recorded) protectedIds.add(id);
      loaded = true;
    } finally { db.close(); }
  }
  function refresh(atStartup = false) {
    for (const zone of zones) {
      try {
        if (atStartup) protectedNames.add(fold(canonicalPrefix(zone)));
        protectedIds.add(zoneId(statSync(zone, { bigint: true })));
      }
      catch (error) {
        if (!missing(error) && !atStartup) denied();
      }
    }
    rememberZones();
  }
  function permitted(path: string) {
    checkName(path);
    for (let at = path;; at = dirname(at)) {
      if (isStage(at) || protectedIds.has(zoneId(statSync(at, { bigint: true })))) denied();
      if (at === dirname(at)) break;
    }
  }

  // Prove every directory entry for a multiply-linked inode is public.
  // Count physical entries once, never follow a symbolic alias during the count.
  type Links = Map<string, Map<string, string[]>>;
  function publicLinks(root: string, file: BigIntStats, cache?: Links) {
    let index = cache?.get(root);
    if (!index) {
      index = new Map();
      const pending = [root], seen = new Set<string>();
      while (pending.length) {
        const dir = pending.pop()!;
        try {
          permitted(dir);
          if (realpathSync.native(dir) !== dir) continue;
          const info = lstatSync(dir, { bigint: true });
          if (!info.isDirectory() || info.dev !== file.dev || seen.has(key(info))) continue;
          seen.add(key(info));
          for (const name of readdirSync(dir)) {
            const child = join(dir, name);
            const item = lstatSync(child, { bigint: true, throwIfNoEntry: false });
            if (item?.isDirectory()) pending.push(child);
            else if (item?.isFile() && item.nlink > 1n) {
              const id = key(item);
              if (!index.has(id)) index.set(id, []);
              index.get(id)!.push(child);
            }
          }
          const after = lstatSync(dir, { bigint: true });
          if (key(after) !== key(info) || after.ctimeNs !== info.ctimeNs) conflict();
        } catch (error) {
          if (!['ACCESS_DENIED', 'ENOENT', 'EACCES', 'EPERM', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
      cache?.set(root, index);
    }
    const entries = index.get(key(file)) ?? [];
    if (BigInt(entries.length) !== file.nlink) denied();
    // Reuse the index only for discovery. Reauthorize every physical name.
    for (const path of entries) {
      permitted(path);
      if (realpathSync.native(path) !== path || key(lstatSync(path, { bigint: true })) !== key(file)) denied();
    }
  }

  function open(path: string, root?: string, links?: Links): OpenObject {
    refresh();
    const selected = resolve(path);
    checkName(selected);
    let actual: string;
    try { actual = realpathSync.native(selected); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') && selected !== dirname(selected)) {
        candidate(dirname(selected), root);
        if (missing(error) && lstatSync(selected, { throwIfNoEntry: false })?.isSymbolicLink()) denied();
      }
      throw error;
    }
    if (root && !within(root, actual)) denied();
    permitted(selected);
    permitted(actual);
    const before = statSync(actual, { bigint: true });
    if (!before.isDirectory() && !before.isFile()) denied();
    const fd = before.isDirectory() && process.platform === 'win32' ? undefined : openSync(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const observe = () => fd === undefined ? lstatSync(actual, { bigint: true }) : fstatSync(fd, { bigint: true });
      const info = observe();
      const id = identity(info);
      function verify() {
        const now = realpathSync.native(selected);
        permitted(now);
        if (now !== actual) conflict();
        const current = observe();
        if (!sameFile(id, identity(statSync(actual, { bigint: true }))) || key(before) !== key(current)) conflict();
        if (current.isFile() && current.nlink !== 1n) {
          publicLinks(root ?? dirname(actual), current, links);
          const again = observe();
          if (again.nlink !== current.nlink || again.ctimeNs !== current.ctimeNs) conflict();
        }
      }
      verify();
      return { fd, path: actual, info, id, verify, close: () => { if (fd !== undefined) closeSync(fd); } };
    } catch (error) { if (fd !== undefined) closeSync(fd); throw error; }
  }
  function inspect<T>(path: string, fn: (obj: OpenObject) => T, root?: string, links?: Links): T {
    const obj = open(path, root, links);
    try { const result = fn(obj); obj.verify(); return result; } finally { obj.close(); }
  }
  function bytes(obj: OpenObject) {
    if (!obj.info.isFile() || obj.fd === undefined) denied();
    const data = readFileSync(obj.fd);
    obj.verify();
    const after = fstatSync(obj.fd, { bigint: true });
    if (obj.info.mtimeNs !== after.mtimeNs || obj.info.ctimeNs !== after.ctimeNs || BigInt(data.length) !== after.size) conflict();
    return data;
  }
  // lstat distinguishes a missing name from a dangling link. Creation may
  // only bind the former to the already-open parent.
  function entry(parent: OpenObject, name: string, root?: string, links?: Links) {
    if (!name || name === '.' || name === '..' || basename(name) !== name || !parent.info.isDirectory()) denied();
    parent.verify();
    const path = join(parent.path, name);
    checkName(path);
    if (isStage(path)) denied();
    try { lstatSync(path); } catch (error) { if (missing(error)) return; throw error; }
    try { return open(path, root, links); } catch (error) { if (missing(error)) denied(); throw error; }
  }
  function candidate(path: string, root?: string): void {
    const selected = resolve(path);
    checkName(selected);
    try { lstatSync(selected); }
    catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '') || selected === dirname(selected)) throw error;
      candidate(dirname(selected), root);
      checkName(canonicalPrefix(selected));
      return;
    }
    try { inspect(selected, () => {}, root); }
    catch (error) { if (missing(error)) denied(); throw error; }
  }
  // A worktree removal includes the directory's descendants. Verify names and
  // aliases before handing that recursive operation to native Git.
  function checkRemoval(path: string) {
    const root = realpathSync.native(path);
    const dirs = [root];
    const links: Links = new Map();
    while (dirs.length) {
      inspect(dirs.pop()!, obj => {
        for (const name of readdirSync(obj.path)) {
          const child = join(obj.path, name);
          const item = lstatSync(child, { bigint: true });
          permitted(child);
          if (item.isDirectory()) dirs.push(child);
          else if (item.isSymbolicLink() || item.nlink !== 1n) inspect(child, () => {}, item.isSymbolicLink() ? undefined : root, links);
        }
      }, root);
    }
  }
  // Only walk the repository's Git metadata. Standard local clones share
  // object inodes. Refs and worktree records still require all links here.
  async function checkGitStorage(path: string, sharedObjects = false, signal?: AbortSignal) {
    let root: OpenObject | undefined;
    const aliases = new Map<string, { path: string; info: BigIntStats }[]>();
    try {
      signal?.throwIfAborted();
      root = open(path);
      if (!root.info.isDirectory() || root.path !== path) denied();
      const pending = [path];
      while (pending.length) {
        signal?.throwIfAborted();
        const dir = pending.pop()!;
        const before = await lstat(dir, { bigint: true });
        if (!before.isDirectory() || await realpath(dir) !== dir || protectedIds.has(zoneId(before))) denied();
        for (const name of await readdir(dir)) {
          signal?.throwIfAborted();
          const child = join(dir, name), info = await lstat(child, { bigint: true });
          checkName(child);
          if (protectedIds.has(zoneId(info)) || (!info.isFile() && !info.isDirectory())) denied();
          if (info.isDirectory()) pending.push(child);
          else if (!sharedObjects && info.nlink > 1n) {
            const id = key(info), group = aliases.get(id);
            if (group) group.push({ path: child, info });
            else aliases.set(id, [{ path: child, info }]);
          }
        }
        const after = await lstat(dir, { bigint: true });
        if (key(before) !== key(after) || before.ctimeNs !== after.ctimeNs) conflict();
      }
      for (const [id, group] of aliases) for (const { path, info } of group) {
        signal?.throwIfAborted();
        permitted(path);
        if (await realpath(path) !== path) denied();
        const current = await lstat(path, { bigint: true });
        if (key(current) !== id || current.nlink !== info.nlink || current.ctimeNs !== info.ctimeNs) conflict();
        if (current.nlink !== BigInt(group.length)) denied();
      }
      root.verify();
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ESTALE') conflict();
      if (code === 'EACCES' || code === 'EPERM' || code === 'ELOOP') denied();
      throw error;
    } finally { root?.close(); }
  }
  function checkIdentity(info: BigIntStats) {
    refresh();
    if (protectedIds.has(zoneId(info))) denied();
  }
  // Remember registered root objects even when the first request follows a rename.
  refresh(true);
  function checkStored(path: string, ...ids: FileIdentity[]) {
    refresh();
    checkName(path);
    for (const id of ids) {
      const prefix = id.volumeId + '/' + id.fileId + '/';
      for (const known of protectedIds) if (known.startsWith(prefix)) denied();
    }
  }
  return { open, inspect, bytes, entry, candidate, checkRemoval, checkGitStorage, checkIdentity, checkStored };
}

export type PathGuard = ReturnType<typeof createPathGuard>;
