import { randomUUID } from 'node:crypto';
import { constants, createReadStream, createWriteStream, existsSync, lstatSync, readdirSync } from 'node:fs';
import { mkdtemp, open, readFile, rm } from 'node:fs/promises';
import { devNull } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { canonicalJson, type InstanceAddress } from '@rawdesk/contracts/base';
import type { CommitComparison, FileComparison, ListWorkspaceParams, TransferWorkspaceParams,
  WorkspaceCommit, WorkspaceDiff, WorkspaceLocation, WorkspaceRevision } from '@rawdesk/contracts/work';
import { createWorkspaceFiles, type WorkspaceFilesOptions } from '../files/conditional.js';
import { directoryEntry } from '../files/directory-entry.js';
import { editPatch } from '../files/diff.js';
import { gitDirectories } from '../files/git-guard.js';
import { conflict, createPathGuard, denied, missing, within, type OpenObject } from '../files/guard.js';
import { resolveGit } from './resolve.js';
import { workspaceGit, type Repository } from './transfer-command.js';

const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
type Entry = { mode: string; oid: string; path: string };
export type WorkspacePart = { path: string; content: string };

function invalid(): never {
  throw Object.assign(new Error('Invalid workspace selection'), { code: 'INVALID_ARGUMENT', location: 'workspace', retry: 'correctInput' });
}

function selectedPath(root: WorkspaceLocation, location: WorkspaceLocation) {
  if (root.rootId !== location.rootId || canonicalJson(root.holder) !== canonicalJson(location.holder)) invalid();
  const path = posix.relative(root.relativePath, location.relativePath);
  checkPath(path);
  return path;
}

function checkPath(path: string) {
  if (!path || path.startsWith('/') || path.includes('\\') || path.includes('\0') ||
      path.split('/').some(name => !name || name === '.' || name === '..' || /^\.git[ .]*$/i.test(name))) invalid();
  return path;
}

function locationUnder(root: WorkspaceLocation, path: string): WorkspaceLocation {
  return { ...root, relativePath: posix.join(root.relativePath, checkPath(path)) };
}

function checkDistinctPaths(paths: string[]) {
  const names = process.platform === 'linux' ? paths : paths.map(path => path.normalize('NFC').toLowerCase());
  const unique = new Set(names);
  if (unique.size !== names.length || names.some(path => {
    for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
      if (unique.has(parent)) return true;
    }
    return false;
  })) invalid();
}

export function createWorkspaceTransfer(options: WorkspaceFilesOptions, gitPath = resolveGit) {
  const { instanceRoot, holder, platform } = options;
  const skipSync = Boolean(options.testSkipSync);
  const files = createWorkspaceFiles(options);
  const guard = createPathGuard(instanceRoot, options.protectedRoots, undefined, skipSync);
  const journal = new DatabaseSync(join(instanceRoot, 'workspace-files', 'workspace-revisions.sqlite'));
  journal.exec(`PRAGMA busy_timeout=5000; ${skipSync ? 'PRAGMA synchronous=OFF; PRAGMA journal_mode=MEMORY;' : 'PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;'}
    CREATE TABLE IF NOT EXISTS revisions (version INTEGER PRIMARY KEY, location TEXT NOT NULL, object TEXT NOT NULL, oid TEXT);`);
  const token = (obj: OpenObject) => canonicalJson([obj.id, String(obj.info.birthtimeNs)]);
  const pin = (location: WorkspaceLocation, obj: OpenObject, commit?: string): WorkspaceRevision => {
    obj.verify();
    if (!obj.info.isDirectory()) denied();
    const row = journal.prepare('INSERT INTO revisions(location,object,oid) VALUES (?,?,?)')
      .run(canonicalJson(location), token(obj), commit ?? null);
    return { location, version: Number(row.lastInsertRowid), ...(commit && { commit }) };
  };
  const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')));
  const env = { ...baseEnv, LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  const { run: git, streams: gitStreams, text, refreshIndex, updateRef } = workspaceGit(gitPath);
  function hasGit(path: string) {
    return existsSync(join(path, '.git')) || (existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects')));
  }

  async function repository<T>(obj: OpenObject, run: (repo: Repository) => Promise<T>, signal?: AbortSignal) {
    if (!obj.info.isDirectory() || !hasGit(obj.path)) invalid();
    const { gitDir, commonDir, workTree } = gitDirectories(guard, obj.path);
    const handles: OpenObject[] = [];
    try {
      for (const path of new Set([gitDir, commonDir])) handles.push(guard.open(path));
      // Git follows these paths internally. Validate the object and reference stores
      // before using native Git and refuse indirections to another object store.
      const objects = join(commonDir, 'objects');
      for (const path of new Set([objects, join(commonDir, 'refs'), join(gitDir, 'refs'), join(commonDir, 'worktrees')])) {
        if (lstatSync(path, { throwIfNoEntry: false })) await guard.checkGitStorage(path, path === objects, signal);
      }
      for (const path of [join(commonDir, 'objects', 'info', 'alternates'), join(commonDir, 'objects', 'info', 'http-alternates')]) {
        if (lstatSync(path, { throwIfNoEntry: false })) denied();
      }
      const repo = { cwd: obj.path, env: { ...env, GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, ...(workTree && { GIT_WORK_TREE: workTree }) },
        verify() { obj.verify(); for (const handle of handles) handle.verify(); } };
      // Read configuration without following includes. Otherwise even a Git
      // read could open an arbitrary path on the holder.
      for (const path of [join(commonDir, 'config'), join(gitDir, 'config.worktree')]) {
        if (!lstatSync(path, { throwIfNoEntry: false })) continue;
        const keys = await git({ ...repo, env }, ['config', '--file', path, '--no-includes', '--name-only', '--null', '--list'], signal);
        if (keys.toString().split('\0').some(key =>
            /^(include(?:if)?\.|extensions\.partialclone$|core\.attributesfile$|filter\.)/i.test(key))) denied();
      }
      const value = await run(repo);
      repo.verify();
      return value;
    } finally { for (const handle of handles) handle.close(); }
  }

  async function commit(repo: Repository, rev: string, signal?: AbortSignal) {
    const actual = await text(repo, ['rev-parse', '--verify', '--end-of-options', rev + '^{commit}'], signal)
      .catch(error => { if (signal?.aborted) throw error; conflict(); });
    if (!objectId.test(actual) || (objectId.test(rev) && actual !== rev)) conflict();
    return actual;
  }

  async function authorize(location: WorkspaceLocation, action: (path: string, root: OpenObject) => void = () => {}) {
    await files.withObject(location, async () => {}).catch(error => { if (!missing(error)) throw error; });
    return files.withObject({ ...location, relativePath: '.' }, async root => {
      const path = resolve(root.path, location.relativePath);
      if (!within(root.path, path)) denied();
      guard.candidate(path, root.path);
      action(path, root);
    });
  }

  async function ensureDirectory(location: WorkspaceLocation, permit: () => void) {
    const relativePath = posix.normalize(location.relativePath);
    if (relativePath === '.') return;
    checkPath(relativePath);
    await ensureDirectory({ ...location, relativePath: posix.dirname(relativePath) }, permit);
    await authorize(location, () => {});
    await files.withObject({ ...location, relativePath: posix.dirname(relativePath) }, async parent => {
      const name = basename(relativePath);
      const entry = guard.entry(parent, name);
      if (entry) {
        try { if (!entry.info.isDirectory()) denied(); }
        finally { entry.close(); }
        return;
      }
      permit();
      await directoryEntry(parent, 'mkdir', name);
      await platform.syncDirectory(parent.path);
    });
  }

  async function tree(repo: Repository, oid: string, signal?: AbortSignal): Promise<Entry[]> {
    const output = new TextDecoder('utf-8', { fatal: true }).decode(await git(repo, ['ls-tree', '-rz', oid], signal));
    return output.split('\0').filter(Boolean).map(row => {
      const match = /^(\d+) (?:blob|commit) ([0-9a-f]+)\t([^]*)$/.exec(row);
      if (!match || !objectId.test(match[2]!)) invalid();
      return { mode: match[1]!, oid: match[2]!, path: checkPath(match[3]!) };
    });
  }

  async function verifyPaths(root: WorkspaceLocation, entries: Entry[], repo: Repository, signal?: AbortSignal) {
    const paths = new Set<string>(), links = new Set<string>();
    for (const entry of entries) {
      if (!paths.has(entry.path)) {
        await authorize(locationUnder(root, entry.path));
        paths.add(entry.path);
      }
      const link = entry.path + '\0' + entry.oid;
      if (entry.mode === '120000' && !links.has(link)) {
        const target = (await git(repo, ['cat-file', 'blob', entry.oid], signal)).toString('utf8');
        await files.withObject({ ...root, relativePath: '.' }, async registered => {
          guard.candidate(resolve(registered.path, root.relativePath, dirname(entry.path), target), registered.path);
        });
        links.add(link);
      }
    }
  }

  async function list(params: ListWorkspaceParams, signal?: AbortSignal) {
    const { holder, rootId, relativePath } = params;
    const location = { holder, rootId, relativePath };
    return files.withObject(location, async obj => {
      const listing = await files.list(params);
      const oid = hasGit(obj.path) ? await repository(obj, async repo => {
        const head = await text(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal).catch(error => {
          if (error.code === 1) return '';
          throw error;
        });
        return head || undefined;
      }, signal) : undefined;
      return { ...listing, revision: pin(location, obj, oid) };
    });
  }

  async function graph(params: ListWorkspaceParams, signal?: AbortSignal) {
    const { holder, rootId, relativePath, cursor } = params;
    if (cursor !== undefined) invalid();
    const location = { holder, rootId, relativePath };
    return files.withObject(location, obj => repository(obj, async repo => {
      const head = await text(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], signal).catch(error => {
        if (error.code === 1) return '';
        throw error;
      });
      const refs = new Map<string, string[]>();
      for (const row of (await text(repo, ['for-each-ref', '--format=%(objectname) %(*objectname) %(refname)'], signal)).split('\n').filter(Boolean)) {
        const [raw, peeled, ref] = row.split(' ') as [string, string, string];
        const oid = peeled || raw;
        refs.set(oid, [...(refs.get(oid) ?? []), ref]);
      }
      const commits: WorkspaceCommit[] = (await text(repo, ['rev-list', '--parents', '--all', ...(head ? [head] : [])], signal))
        .split('\n').filter(Boolean).map(row => {
        const [oid, ...parents] = row.split(' ') as [string, ...string[]];
        return { commit: oid, parents, refs: refs.get(oid) ?? [] };
      });
      const revision = head ? pin(location, obj, head) : undefined;
      return { repository: location, commits, ...(revision && { revision }), position: { target: holder, complete: true, filter: params,
        snapshotId: randomUUID(), watermark: revision?.version ?? 0, connectionGeneration: options.connectionGeneration ?? 0 } };
    }, signal));
  }

  async function diff(params: FileComparison | CommitComparison, signal?: AbortSignal): Promise<WorkspaceDiff> {
    if ('before' in params) {
      await authorize(params.before.location);
      await authorize(params.after.location);
      const [before, after] = await Promise.all([files.read({ revision: params.before }), files.read({ revision: params.after })]);
      return { files: params, patch: editPatch(Buffer.from(before.bytesBase64, 'base64'), Buffer.from(after.bytesBase64, 'base64'), params) };
    }
    return files.withObject(params.repository, obj => repository(obj, async repo => {
      const { baseCommit, headCommit } = params;
      await commit(repo, baseCommit, signal);
      await commit(repo, headCommit, signal);
      const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--no-relative', '--submodule=short'];
      const changed = new Set((await git(repo, [...args, '--name-only', '-z', baseCommit, headCommit, '--'], signal))
        .toString('utf8').split('\0').filter(Boolean));
      for (const oid of [baseCommit, headCommit])
        await verifyPaths(params.repository, (await tree(repo, oid, signal)).filter(entry => changed.has(entry.path)), repo, signal);
      return { commits: params, patch: (await git(repo, [...args, baseCommit, headCommit, '--'], signal)).toString('utf8') };
    }, signal));
  }

  function selection(params: TransferWorkspaceParams) {
    const paths = params.files.map(file => selectedPath(params.source.location, file.location));
    const removed = (params.removedPaths ?? []).map(checkPath);
    checkDistinctPaths([...paths, ...removed]);
    return { paths, removed };
  }

  async function prepare(params: TransferWorkspaceParams, pack: string | undefined, signal: AbortSignal,
    saveFile?: (index: number, bytes: Buffer) => Promise<void> | void) {
    const { source, files: versions } = params;
    const { paths, removed } = selection(params);
    return files.withObject(source.location, async obj => {
      const record = journal.prepare('SELECT location,object,oid FROM revisions WHERE version=?').get(source.version);
      if (record?.location !== canonicalJson(source.location) || record.object !== token(obj) || record.oid !== (source.commit ?? null))
        conflict();
      for (const path of [...paths, ...removed]) await authorize(locationUnder(source.location, path));
      if (source.commit) await repository(obj, async repo => {
        const oid = await commit(repo, source.commit!, signal);
        const entries = await tree(repo, oid, signal), tracked = new Set(entries.map(entry => entry.path));
        if (removed.some(path => !tracked.has(path))) invalid();
        await verifyPaths(source.location, entries, repo, signal);
        if (pack) {
          const fd = await open(pack, 'wx');
          try {
            await gitStreams(repo, ['pack-objects', '--stdout', '--revs'], ['pipe', fd.fd, 'ignore'], signal, oid + '\n');
            await fd.sync();
          } finally { await fd.close(); }
        }
      }, signal);
      if (saveFile) for (const [i, revision] of versions.entries()) {
        signal.throwIfAborted();
        const { bytesBase64 } = await files.read({ revision });
        await saveFile(i, Buffer.from(bytesBase64, 'base64'));
      }
    });
  }

  async function applyFiles(destination: WorkspaceLocation, parts: WorkspacePart[], action: string, permit: () => void) {
    for (const { path } of parts) {
      await authorize(locationUnder(destination, path), exact => { if (lstatSync(exact, { throwIfNoEntry: false })) conflict(); });
    }
    await ensureDirectory(destination, permit);
    for (const { path, content } of parts) {
      const location = locationUnder(destination, path);
      const parent = { ...location, relativePath: posix.dirname(location.relativePath) };
      await ensureDirectory(parent, permit);
      const parentId = await files.withObject(parent, async obj => obj.id);
      permit();
      const receipt = await files.write(action + ':' + path, { location, parent: parentId, writeMode: 'create',
        bytesBase64: (await readFile(content)).toString('base64') });
      if (receipt.state !== 'written') conflict();
    }
    return files.withObject(destination, async obj => pin(destination, obj));
  }

  async function importPack(repo: Repository, path: string, signal: AbortSignal) {
    const fd = await open(path, 'r');
    try { await gitStreams(repo, ['index-pack', '--stdin', '--strict'], [fd.fd, 'ignore', 'ignore'], signal); }
    finally { await fd.close(); }
  }

  async function prepareCheckout(repo: Repository, oid: string, destination: WorkspaceLocation, parts: WorkspacePart[],
    removed: string[], signal: AbortSignal) {
    await commit(repo, oid, signal);
    const entries = await tree(repo, oid, signal);
    const tracked = new Map(entries.map(entry => [entry.path, entry]));
    await git(repo, ['read-tree', oid], signal);
    const changes = [];
    for (const { path, content } of parts) {
      const blob = await text(repo, ['hash-object', '-w', '--stdin'], signal, await readFile(content));
      const mode = tracked.get(path)?.mode === '100755' ? '100755' : '100644';
      changes.push(mode + ' ' + blob + '\t' + path + '\0');
    }
    for (const path of removed) {
      if (!tracked.has(path)) invalid();
      changes.push('0 ' + zero(oid) + '\t' + path + '\0');
    }
    if (changes.length) await git(repo, ['update-index', '-z', '--index-info'], signal, changes.join(''));
    const desired = await text(repo, ['write-tree'], signal);
    const desiredEntries = await tree(repo, desired, signal);
    checkDistinctPaths(desiredEntries.map(entry => entry.path));
    await verifyPaths(destination, [...entries, ...desiredEntries], repo, signal);
    return { entries, desired, desiredEntries };
  }

  function refusedCheckout(error: unknown) {
    const { code, stderr } = (error ?? {}) as { code?: number; stderr?: string };
    if (typeof code !== 'number') return false;
    // These errors occur while Git checks the index and worktree, before it
    // starts updating files. I/O failures during checkout remain indeterminate.
    return /not uptodate\. Cannot merge|would be overwritten by merge|Unable to create .*index\.lock.*File exists/.test(stderr ?? '');
  }

  async function preflightIndex(repo: Repository, scratch: string, signal: AbortSignal) {
    const shadowPath = join(scratch, 'preview-index');
    const current = guard.open(join(repo.env.GIT_DIR!, 'index'));
    try {
      if (!current.info.isFile()) conflict();
      const input = await open(current.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const info = await input.stat({ bigint: true });
        if (info.dev !== current.info.dev || info.ino !== current.info.ino || info.ctimeNs !== current.info.ctimeNs)
          conflict();
        await pipeline(input.createReadStream({ autoClose: false }), createWriteStream(shadowPath, { flags: 'wx', mode: 0o600 }), { signal });
        const after = await input.stat({ bigint: true });
        if (after.ctimeNs !== info.ctimeNs) conflict();
        current.verify();
      } finally { await input.close(); }
    } finally { current.close(); }
    const shadow = { ...repo, env: { ...repo.env, GIT_INDEX_FILE: shadowPath,
      GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.splitIndex', GIT_CONFIG_VALUE_0: 'false' } };
    await refreshIndex(shadow, signal);
    return shadow;
  }

  async function applyGit(params: TransferWorkspaceParams, parts: WorkspacePart[], pack: string, index: string,
    permit: () => void, signal: AbortSignal) {
    const { destination, targetRef: ref, expectedTargetCommit: expected } = params;
    const oid = params.source.commit!;
    if (!ref?.startsWith('refs/') || /[\r\n\0 ]/.test(ref)) invalid();
    const branchRef = ref.startsWith('refs/heads/');
    const { removed } = selection(params);
    await authorize(destination);
    for (const path of [...parts.map(part => part.path), ...removed]) await authorize(locationUnder(destination, path));

    const scratch = await mkdtemp(join(dirname(index), 'git-'));
    try {
      const base = { cwd: scratch, env, verify: () => signal.throwIfAborted() };
      await git(base, ['check-ref-format', ref], signal).catch(error => {
        if (error.code === 1) invalid();
        throw error;
      });
      const init = ['init', '--template=', '--initial-branch=' + (branchRef ? ref.slice(11) : 'rawdesk'),
        '--object-format=' + (oid.length === 64 ? 'sha256' : 'sha1')];
      await git(base, init, signal);
      const stage = { ...base, env: { ...env, GIT_DIR: join(scratch, '.git'), GIT_WORK_TREE: scratch } };
      await importPack(stage, pack, signal);
      const { entries, desired, desiredEntries } = await prepareCheckout(stage, oid, destination, parts, removed, signal);
      const update = ['read-tree', '-m', '-u', '--no-recurse-submodules', ...(expected ? [expected] : []), desired];
      // Verify the object set and the checkout shape before claiming an effect.
      const prepared = join(scratch, 'verified.pack');
      const output = await open(prepared, 'wx');
      try { await gitStreams(stage, ['pack-objects', '--stdout', '--revs'], ['pipe', output.fd, 'ignore'], signal, oid + '\n' + desired + '\n'); }
      finally { await output.close(); }

      if (!expected) await ensureDirectory(destination, permit);
      return await files.withObject(destination, async obj => {
        if (!obj.info.isDirectory()) denied();
        const initializing = !hasGit(obj.path);
        if (initializing) {
          if (expected || readdirSync(obj.path).length) conflict();
          // All input-only validation finished in the private Git repository.
          permit();
          await git({ cwd: obj.path, env, verify: obj.verify }, init, signal);
        }
        return repository(obj, async repo => {
          const branch = await text(repo, ['symbolic-ref', '-q', '--no-recurse', 'HEAD'], signal).catch(error => {
            if (error.code === 1) return '';
            throw error;
          });
          if (!repo.env.GIT_WORK_TREE || (branchRef ? branch !== ref : branch !== '' && !initializing)) conflict();
          const pointsTo = await text(repo, ['symbolic-ref', '-q', ref], signal).catch(error => {
            if (error.code === 1 || error.code === 128) return '';
            throw error;
          });
          if (pointsTo) conflict();
          if (branchRef) {
            const worktrees = await text(repo, ['worktree', 'list', '--porcelain', '-z'], signal);
            if (worktrees.split('\0\0').filter(entry => entry.split('\0').includes('branch ' + ref)).length !== 1) conflict();
          } else if (!initializing && (!expected || await commit(repo, 'HEAD', signal) !== expected)) conflict();
          const prior = await text(repo, ['rev-parse', '--verify', '--quiet', ref], signal).catch(error => {
            if (error.code === 1) return '';
            throw error;
          });
          if (prior !== (expected ?? '')) conflict();
          if (expected) await verifyPaths(destination, await tree(repo, expected, signal), repo, signal);
          const preview = { ...repo, env: { ...repo.env, GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(join(scratch, '.git', 'objects')) } };
          await updateRef(preview, ref, oid, expected ?? zero(oid), !branchRef, async () => {
            await verifyPaths(destination, [...entries, ...desiredEntries], stage, signal);
            for (const path of removed) await authorize(locationUnder(destination, path));
            const checked = expected ? await preflightIndex(preview, scratch, signal) : preview;
            await git(checked, [update[0]!, '-n', ...update.slice(1)], signal).catch(error => {
              if (typeof error.code === 'number') conflict();
              throw error;
            });
            await importPack(repo, prepared, signal);
            permit();
            try {
              if (expected) await refreshIndex(repo, signal);
              await git(repo, update, signal);
            } catch (error) {
              if (!initializing && refusedCheckout(error)) {
                throw Object.assign(new Error('Git checkout changed before writing'), {
                  code: 'WRITE_CONFLICT', location: 'workspace', retry: 'reconcileFirst', unpublished: true,
                });
              }
              throw error;
            }
            if (parts.length || removed.length) {
              await git(repo, ['read-tree', oid], signal);
              await refreshIndex(repo, signal);
            }
          }, signal);
          return pin(destination, obj, oid);
        }, signal);
      });
    } finally { await rm(scratch, { recursive: true, force: true }); }
  }

  // Stage only the objects reachable from the requested commit. No source refs or checkout are changed.
  async function deliveryStage<T>(oid: string | undefined, signal: AbortSignal, run: (repo: Repository) => Promise<T>) {
    if (oid !== undefined && !objectId.test(oid)) invalid();
    const cwd = await mkdtemp(join(instanceRoot, 'workspace-files', 'delivery-'));
    const isolated = { cwd, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LC_ALL: 'C',
      HOME: cwd, USERPROFILE: cwd, XDG_CONFIG_HOME: cwd, TMPDIR: cwd, TEMP: cwd, TMP: cwd,
      WINDIR: process.env.WINDIR, ComSpec: process.env.ComSpec,
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'https' },
      verify: () => signal.throwIfAborted() };
    try {
      await git(isolated, ['init', '--bare', '--template=', '--object-format=' + (oid?.length === 64 ? 'sha256' : 'sha1')], signal);
      return await run(isolated);
    } finally { await rm(cwd, { recursive: true, force: true }); }
  }

  async function packDelivery(repo: Repository, oid: string, path: string, signal: AbortSignal) {
    const fd = await open(path, 'wx', 0o600);
    try { await gitStreams(repo, ['pack-objects', '--stdout', '--revs'], ['pipe', fd.fd, 'ignore'], signal, oid + '\n'); }
    finally { await fd.close(); }
  }

  async function exportDelivery(location: WorkspaceLocation, oid: string, output: string, signal: AbortSignal) {
    return files.withObject(location, obj => repository(obj, async source => {
      if (!objectId.test(oid)) invalid();
      await commit(source, oid, signal);
      await verifyPaths(location, await tree(source, oid, signal), source, signal);
      await deliveryStage(oid, signal, async stage => {
        const pack = join(stage.cwd, 'source.pack');
        await packDelivery(source, oid, pack, signal);
        await importPack(stage, pack, signal);
        await git(stage, ['update-ref', 'refs/heads/delivery', oid], signal);
        await git(stage, ['bundle', 'create', output, 'refs/heads/delivery'], signal);
      });
    }, signal));
  }

  async function installDelivery(destination: WorkspaceLocation, host: Repository, stage: Repository, oid: string, ref: string,
    signal: AbortSignal) {
    if (!ref.startsWith('refs/heads/') || !objectId.test(oid)) invalid();
    await git(host, ['check-ref-format', ref], signal);
    await commit(stage, oid, signal);
    await git(stage, ['fsck', '--strict', '--no-reflogs', oid], signal);
    await verifyPaths(destination, await tree(stage, oid, signal), stage, signal);
    const checkFree = async () => {
      const list = await git(host, ['worktree', 'list', '--porcelain', '-z'], signal);
      if (list.toString().split('\0').includes('branch ' + ref)) conflict();
      const symbolic = await text(host, ['symbolic-ref', '-q', '--no-recurse', ref], signal).catch(error => {
        if (error.code === 1 || error.code === 128) return ''; throw error;
      });
      if (symbolic) conflict();
    };
    await checkFree();
    const current = () => text(host, ['rev-parse', '--verify', '--quiet', ref], signal).catch(error => {
      if (error.code === 1) return ''; throw error;
    });
    const prior = await current();
    if (prior && prior !== oid) conflict();
    const pack = join(stage.cwd, 'delivery.pack');
    await packDelivery(stage, oid, pack, signal);
    await importPack(host, pack, signal);
    await checkFree();
    if (!prior) {
      try { await git(host, ['update-ref', '--no-deref', ref, oid, zero(oid)], signal); }
      catch { signal.throwIfAborted(); if (await current() !== oid) conflict(); }
    }
    if (await current() !== oid) conflict();
    return { commit: oid, ref };
  }

  async function verifyDelivery(destination: WorkspaceLocation, oid: string, ref: string, signal: AbortSignal) {
    return files.withObject(destination, obj => repository(obj, async host => {
      if (!ref.startsWith('refs/heads/') || !objectId.test(oid) || await commit(host, ref, signal) !== oid) conflict();
      await git(host, ['rev-list', '--objects', '--missing=error', oid], signal);
      await verifyPaths(destination, await tree(host, oid, signal), host, signal);
      return { commit: oid, ref };
    }, signal));
  }

  // The verified v2/v3 header ends in a blank line. Pass the original pack bytes,
  // including its trailer, to strict index-pack in the empty object database.
  async function unpackBundle(stage: Repository, bundle: string, signal: AbortSignal) {
    const fd = await open(bundle, 'r');
    const buffer = Buffer.alloc(8192);
    let offset = 0, previous = 0;
    try {
      for (;;) {
        const { bytesRead } = await fd.read(buffer, 0, buffer.length, offset);
        if (!bytesRead) conflict();
        for (let i = 0; i < bytesRead; i++) {
          if (previous === 10 && buffer[i] === 10) {
            const pack = join(stage.cwd, 'incoming.pack');
            await pipeline(createReadStream(bundle, { start: offset + i + 1 }), createWriteStream(pack, { flags: 'wx', mode: 0o600 }), { signal });
            await importPack(stage, pack, signal);
            return;
          }
          previous = buffer[i]!;
        }
        offset += bytesRead;
      }
    } finally { await fd.close(); }
  }

  async function importDelivery(destination: WorkspaceLocation, oid: string, ref: string, bundle: string, signal: AbortSignal) {
    return files.withObject(destination, obj => repository(obj, host => deliveryStage(oid, signal, async stage => {
      await git(stage, ['bundle', 'verify', bundle], signal);
      const heads = await text(stage, ['bundle', 'list-heads', bundle], signal);
      if (heads !== oid + ' refs/heads/delivery') conflict();
      await unpackBundle(stage, bundle, signal);
      return installDelivery(destination, host, stage, oid, ref, signal);
    }), signal));
  }

  async function fetchDelivery(destination: WorkspaceLocation, expected: string | undefined, ref: string,
    pr: { repository: string; number: number } | undefined, signal: AbortSignal) {
    return files.withObject(destination, obj => repository(obj, async host => {
      const origin = await text(host, ['config', '--local', '--no-includes', '--get', 'remote.origin.url'], signal)
        .catch(error => { if (error.code === 1) return ''; throw error; });
      if (!origin) return;
      if (!expected && !pr || expected && !objectId.test(expected) || pr && (!Number.isSafeInteger(pr.number) || pr.number < 1)) invalid();
      const remoteRef = pr ? 'refs/pull/' + pr.number + '/head' : expected!;
      const local = isAbsolute(origin) || origin.startsWith('file:');
      const canBundle = !pr && !!expected;
      if (!local && /^[\w.-]+@[\w.-]+:[^:\s]+$/.test(origin)) {
        if (canBundle) return;
        denied();
      }
      const url = local ? undefined : (() => { try { return new URL(origin); } catch { return denied(); } })();
      if (url?.protocol === 'ssh:' && url.hostname && !url.password && !url.search && !url.hash && canBundle) return;
      if (url && (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash)) denied();
      if (pr && pr.repository !== origin && (!url || !matchesDeliveryRepository(pr.repository, url))) denied();
      return deliveryStage(expected, signal, async stage => {
        let actual: string | undefined;
        if (local) {
          // A local remote must itself be in this registered root and pass the same repository guard.
          const location = await files.withObject({ ...destination, relativePath: '.' }, async root => {
            let path = origin;
            if (origin.startsWith('file:')) {
              try {
                const file = new URL(origin);
                if (file.hostname || file.search || file.hash) denied();
                path = fileURLToPath(file);
              } catch { return denied(); }
            }
            if (!within(root.path, path)) denied();
            return { ...destination, relativePath: relative(root.path, path).split('\\').join('/') || '.' };
          });
          let opened = false;
          actual = await files.withObject(location, source => {
            opened = true;
            return repository(source, async remote => {
              const id = await text(remote, ['rev-parse', '--verify', '--quiet', '--end-of-options', remoteRef + '^{commit}'], signal)
                .catch(error => { if (error.code === 1 && !signal.aborted) return undefined; throw error; });
              if (!id) {
                if (canBundle) return undefined;
                conflict();
              }
              if (!objectId.test(id) || (expected && expected !== id)) conflict();
              await verifyPaths(location, await tree(remote, id, signal), remote, signal);
              const pack = join(stage.cwd, 'remote.pack');
              await packDelivery(remote, id, pack, signal);
              await importPack(stage, pack, signal);
              return id;
            }, signal);
          }).catch(error => { if (!opened && canBundle && missing(error) && !signal.aborted) return undefined; throw error; });
          if (!actual) return;
        } else {
          const fetched = await git(stage, ['-c', 'credential.helper=', '-c', 'http.followRedirects=false', '-c', 'fetch.fsckObjects=true',
            'fetch', '--no-tags', '--no-recurse-submodules', '--', origin, remoteRef], signal).then(() => true, error => {
            if (canBundle && typeof error.code === 'number' && !signal.aborted) return false;
            throw error;
          });
          if (!fetched) return;
          actual = await commit(stage, 'FETCH_HEAD', signal);
        }
        if (expected && expected !== actual) conflict();
        return installDelivery(destination, host, stage, actual, ref, signal);
      });
    }, signal));
  }

  return { verifyDelivery, exportDelivery, importDelivery, fetchDelivery, files, list, graph, diff, selection, prepare, applyFiles, applyGit, authorize,
    close() { files.close(); if (journal.isOpen) journal.close(); } };
}

function matchesDeliveryRepository(repository: string, origin: URL) {
  const name = origin.pathname.slice(1).replace(/\/+$/, '').replace(/\.git$/i, '');
  return repository.toLowerCase() === name.toLowerCase();
}

function zero(oid: string) { return '0'.repeat(oid.length); }
