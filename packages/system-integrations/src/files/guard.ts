import { constants, closeSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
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
  fd: number;
  path: string;
  info: BigIntStats;
  id: FileIdentity;
  verify(): void;
  close(): void;
}

export function createPathGuard(instanceRoot: string, extra: readonly string[] = [],
  hidesStage?: (parent: FileIdentity, name: string) => boolean) {
  function isStage(path: string) {
    const name = process.platform === 'linux' ? basename(path) : basename(path).toLowerCase();
    if (!name.startsWith('.rawdesk-')) return false;
    const parent = identity(statSync(dirname(path), { bigint: true }));
    if (hidesStage) return hidesStage(parent, name);
    // A Git-only holder also observes private pending entries after restart.
    const log = join(instanceRoot, 'workspace-files', 'actions.sqlite');
    try { statSync(log); } catch (error) { if (missing(error)) return false; denied(); }
    const db = new DatabaseSync(log, { readOnly: true });
    try { return !!db.prepare('SELECT 1 FROM staging WHERE volume=? AND directory=? AND name=?').get(parent.volumeId, parent.fileId, name); }
    finally { db.close(); }
  }
  const home = userInfo().homedir;
  const dataHome = process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME;
  const standard = dirname(dirname(platformLayout().instanceRoot(home, 'prod', dataHome)));
  const keys = process.platform === 'darwin' ? [join(home, 'Library', 'Keychains')] :
    process.platform === 'win32' ? [join(home, 'AppData', 'Roaming', 'Microsoft', 'Protect'),
      join(home, 'AppData', 'Local', 'Microsoft', 'Credentials'), join(home, 'AppData', 'Roaming', 'Microsoft', 'Credentials')] :
    [join(dataHome || join(home, '.local', 'share'), 'keyrings')];
  const instances = dirname(resolve(instanceRoot));
  const installation = basename(instances) === 'instances' ? dirname(instances) : instanceRoot;
  const zones = [instanceRoot, installation, standard, join(home, '.ssh'), join(home, '.gnupg'), ...keys, ...extra].map(p => resolve(p));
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
      db.exec('CREATE TABLE IF NOT EXISTS zones(id TEXT PRIMARY KEY)');
      const insert = db.prepare('INSERT OR IGNORE INTO zones VALUES (?)');
      for (const id of protectedIds) if (!recorded.has(id)) insert.run(id);
      recorded = new Set(db.prepare('SELECT id FROM zones').all().map(row => String(row.id)));
      for (const id of recorded) protectedIds.add(id);
      loaded = true;
    } finally { db.close(); }
  }
  function refresh(atStartup = false) {
    for (const zone of zones) {
      try { protectedIds.add(zoneId(statSync(zone, { bigint: true }))); }
      catch (error) {
        if (!missing(error) && !atStartup) denied();
      }
    }
    if (!atStartup) rememberZones();
  }
  function permitted(path: string) {
    if (zones.some(zone => within(zone, path))) denied();
    for (let at = path;; at = dirname(at)) {
      if (isStage(at) || protectedIds.has(zoneId(statSync(at, { bigint: true })))) denied();
      if (at === dirname(at)) break;
    }
  }

  // Prove every directory entry for a multiply-linked inode is public.
  // Count physical entries once, never follow a symbolic alias during the count.
  function publicLinks(root: string, file: BigIntStats) {
    const pending = [root], seen = new Set<string>();
    let count = 0n;
    while (pending.length && count < file.nlink) {
      const dir = pending.pop()!;
      try {
        permitted(dir);
        const resolved = realpathSync.native(dir);
        if (!within(root, resolved)) continue;
        permitted(resolved);
        const info = lstatSync(dir, { bigint: true });
        if (!info.isDirectory() || info.dev !== file.dev || seen.has(key(info))) continue;
        seen.add(key(info));
        const names = readdirSync(dir);
        let matches = 0n;
        for (const name of names) {
          const child = join(dir, name);
          const current = lstatSync(child, { bigint: true });
          if (current.isDirectory()) pending.push(child);
          else if (current.dev === file.dev && current.ino === file.ino) { permitted(child); matches++; }
        }
        const after = lstatSync(dir, { bigint: true });
        if (key(after) !== key(info) || after.ctimeNs !== info.ctimeNs) conflict();
        count += matches;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ACCESS_DENIED' || missing(error) ||
            (error as NodeJS.ErrnoException).code === 'EACCES') continue;
        throw error;
      }
    }
    if (count !== file.nlink) denied();
  }

  function open(path: string, root?: string): OpenObject {
    refresh();
    const selected = resolve(path);
    if (zones.some(zone => within(zone, selected))) denied();
    const actual = realpathSync.native(selected);
    if (root && !within(root, actual)) denied();
    permitted(selected);
    permitted(actual);
    const before = statSync(actual, { bigint: true });
    if (!before.isDirectory() && !before.isFile()) denied();
    const fd = openSync(actual, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const info = fstatSync(fd, { bigint: true });
      const id = identity(info);
      function verify() {
        const now = realpathSync.native(selected);
        permitted(now);
        if (now !== actual) conflict();
        const current = fstatSync(fd, { bigint: true });
        if (!sameFile(id, identity(statSync(actual, { bigint: true }))) || key(before) !== key(current)) conflict();
        if (current.isFile() && current.nlink !== 1n) {
          publicLinks(root ?? dirname(actual), current);
          const again = fstatSync(fd, { bigint: true });
          if (again.nlink !== current.nlink || again.ctimeNs !== current.ctimeNs) conflict();
        }
      }
      verify();
      return { fd, path: actual, info, id, verify, close: () => closeSync(fd) };
    } catch (error) { closeSync(fd); throw error; }
  }
  function inspect<T>(path: string, fn: (obj: OpenObject) => T, root?: string): T {
    const obj = open(path, root);
    try { const result = fn(obj); obj.verify(); return result; } finally { obj.close(); }
  }
  function bytes(obj: OpenObject) {
    if (!obj.info.isFile()) denied();
    const data = readFileSync(obj.fd);
    obj.verify();
    const after = fstatSync(obj.fd, { bigint: true });
    if (obj.info.mtimeNs !== after.mtimeNs || obj.info.ctimeNs !== after.ctimeNs || BigInt(data.length) !== after.size) conflict();
    return data;
  }
  // lstat distinguishes a missing name from a dangling link. Creation may
  // only bind the former to the already-open parent.
  function entry(parent: OpenObject, name: string, root?: string) {
    if (!name || name === '.' || name === '..' || basename(name) !== name || !parent.info.isDirectory()) denied();
    parent.verify();
    const path = join(parent.path, name);
    if (zones.some(zone => within(zone, path)) || isStage(path)) denied();
    try { lstatSync(path); } catch (error) { if (missing(error)) return; throw error; }
    try { return open(path, root); } catch (error) { if (missing(error)) denied(); throw error; }
  }
  function candidate(path: string, root?: string): void {
    const selected = resolve(path);
    if (zones.some(zone => within(zone, selected))) denied();
    try { lstatSync(selected); }
    catch (error) {
      if (!missing(error) || selected === dirname(selected)) throw error;
      candidate(dirname(selected), root);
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
    while (dirs.length) {
      inspect(dirs.pop()!, obj => {
        for (const name of readdirSync(obj.path)) {
          const child = join(obj.path, name);
          const item = lstatSync(child, { bigint: true });
          permitted(child);
          if (item.isDirectory()) dirs.push(child);
          else if (item.isSymbolicLink() || item.nlink !== 1n) inspect(child, () => {}, item.isSymbolicLink() ? undefined : root);
        }
      }, root);
    }
  }
  function checkIdentity(info: BigIntStats) {
    refresh();
    if (protectedIds.has(zoneId(info))) denied();
  }
  // Remember registered root objects even when the first request follows a rename.
  refresh(true);
  return { open, inspect, bytes, entry, candidate, checkRemoval, checkIdentity };
}

export type PathGuard = ReturnType<typeof createPathGuard>;
