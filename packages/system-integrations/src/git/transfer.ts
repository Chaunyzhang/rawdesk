import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { canonicalJson, type InstanceAddress } from '@rawdesk/contracts/base';
import type { CommitComparison, FileComparison, ListWorkspaceParams, TransferWorkspaceParams,
  WorkspaceCommit, WorkspaceDiff, WorkspaceLocation, WorkspaceRevision } from '@rawdesk/contracts/work';
import { createWorkspaceFiles, type WorkspaceFilesOptions } from '../files/conditional.js';
import { directoryEntry } from '../files/directory-entry.js';
import { gitDirectories } from '../files/git-guard.js';
import { conflict, createPathGuard, denied, missing, within, type OpenObject } from '../files/guard.js';
import { resolveGit } from './resolve.js';

const exec = promisify(execFile);
const objectId = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
type Repository = { cwd: string; env: NodeJS.ProcessEnv; verify(): void };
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

function editPatch(before: Buffer, after: Buffer, comparison: FileComparison) {
  if (before.equals(after)) return '';
  const label = (side: string, path: string) => JSON.stringify(side + '/' + path);
  const names = '--- ' + label('a', comparison.before.location.relativePath) +
    '\n+++ ' + label('b', comparison.after.location.relativePath) + '\n';
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const decode = (bytes: Buffer) => {
    if (bytes.includes(0)) return;
    try { return text.decode(bytes); } catch { return undefined; }
  };
  const old = decode(before), next = decode(after);
  if (old === undefined || next === undefined) return names + 'Binary files differ\n';
  const lines = (value: string) => value.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(old), b = lines(next);
  let first = 0, tail = 0;
  while (first < Math.min(a.length, b.length) && a[first] === b[first]) first++;
  while (tail < Math.min(a.length, b.length) - first && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const emit = (side: string, row: string) => side + row + (row.endsWith('\n') ? '' : '\n\\ No newline at end of file\n');
  const removed = a.slice(first, a.length - tail), added = b.slice(first, b.length - tail);
  const range = (count: number) => count ? (first + 1) + ',' + count : first + ',0';
  return names + '@@ -' + range(removed.length) + ' +' + range(added.length) + ' @@\n' +
    removed.map(row => emit('-', row)).join('') + added.map(row => emit('+', row)).join('');
}

function gitExit(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve, reject) => {
    let failure: Error | undefined;
    child.once('error', error => { failure = error; });
    child.once('close', status => { if (failure) reject(failure); else resolve(status); });
  });
}

export function createWorkspaceTransfer(options: WorkspaceFilesOptions, gitPath = resolveGit) {
  const { instanceRoot, holder, platform } = options;
  const files = createWorkspaceFiles(options);
  const guard = createPathGuard(instanceRoot, options.protectedRoots);
  const journal = new DatabaseSync(join(instanceRoot, 'workspace-files', 'workspace-revisions.sqlite'));
  journal.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON;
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
  const env = { ...baseEnv, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
    GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' };
  let executable: string | undefined;

  async function git(repo: Repository, args: string[], signal?: AbortSignal, input?: Buffer | string) {
    repo.verify();
    executable ??= await gitPath();
    const next = exec(executable, ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=' + devNull, ...args], {
      env: repo.env, cwd: repo.cwd, signal, windowsHide: true, encoding: 'buffer',
    });
    if (input !== undefined) {
      const stdin = next.child.stdin!;
      stdin.on('error', () => {}); // Git's exit status reports a failed input stream.
      stdin.end(input);
    }
    const { stdout } = await next;
    repo.verify();
    return stdout;
  }

  async function gitStreams(repo: Repository, args: string[], stdio: SpawnOptions['stdio'], signal: AbortSignal, input?: string) {
    repo.verify();
    executable ??= await gitPath();
    const child = spawn(executable, args, { cwd: repo.cwd, env: repo.env, windowsHide: true, stdio, signal });
    const done = gitExit(child);
    if (input !== undefined) {
      child.stdin!.on('error', () => {});
      child.stdin!.end(input);
    }
    const status = await done;
    if (status !== 0) conflict();
    repo.verify();
  }

  const text = async (...args: Parameters<typeof git>) => (await git(...args)).toString('utf8').trimEnd();
  function hasGit(path: string) {
    return existsSync(join(path, '.git')) || (existsSync(join(path, 'HEAD')) && existsSync(join(path, 'objects')));
  }

  async function repository<T>(obj: OpenObject, run: (repo: Repository) => Promise<T>) {
    if (!obj.info.isDirectory() || !hasGit(obj.path)) invalid();
    const { gitDir, commonDir, workTree } = gitDirectories(guard, obj.path);
    const handles: OpenObject[] = [];
    try {
      for (const path of new Set([gitDir, commonDir])) handles.push(guard.open(path));
      // Git follows these paths internally. Validate the object and reference stores
      // before using native Git and refuse indirections to another object store.
      for (const path of [join(commonDir, 'objects'), join(commonDir, 'refs'), join(gitDir, 'refs'), join(commonDir, 'worktrees')]) {
        if (existsSync(path)) guard.checkRemoval(path);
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
        const keys = await git({ ...repo, env }, ['config', '--file', path, '--no-includes', '--name-only', '--null', '--list']);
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
    for (const entry of entries) {
      await authorize(locationUnder(root, entry.path));
      if (entry.mode === '120000') {
        const target = (await git(repo, ['cat-file', 'blob', entry.oid], signal)).toString('utf8');
        await files.withObject({ ...root, relativePath: '.' }, async registered => {
          guard.candidate(resolve(registered.path, root.relativePath, dirname(entry.path), target), registered.path);
        });
      }
    }
  }

  async function list(params: ListWorkspaceParams) {
    const { holder, rootId, relativePath } = params;
    const location = { holder, rootId, relativePath };
    return files.withObject(location, async obj => {
      const listing = await files.list(params);
      const oid = hasGit(obj.path) ? await repository(obj, async repo => {
        const head = await text(repo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(error => {
          if (error.code === 1) return '';
          throw error;
        });
        return head || undefined;
      }) : undefined;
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
    }));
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
    }));
  }

  function selection(params: TransferWorkspaceParams) {
    const paths = params.files.map(file => selectedPath(params.source.location, file.location));
    const removed = (params.removedPaths ?? []).map(checkPath);
    checkDistinctPaths([...paths, ...removed]);
    return { paths, removed };
  }

  async function prepare(params: TransferWorkspaceParams, pack: string | undefined, signal: AbortSignal) {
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
      });
      return Promise.all(versions.map(async version => Buffer.from((await files.read({ revision: version })).bytesBase64, 'base64')));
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

  async function updateRef(repo: Repository, ref: string, oid: string, expected: string, detach: boolean,
    apply: () => Promise<void>, signal: AbortSignal) {
    repo.verify();
    const child = spawn(executable!, ['-c', 'core.hooksPath=' + devNull, 'update-ref', '--stdin'], {
      cwd: repo.cwd, env: repo.env, signal, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    });
    const done = gitExit(child);
    void done.catch(() => {});
    child.stdin.on('error', () => {});
    const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    async function reply(line: string) {
      const next = await replies.next();
      if (next.done || next.value !== line + ': ok') conflict();
    }
    try {
      const update = (name: string) => 'option no-deref\nupdate ' + name + ' ' + oid + ' ' + expected + '\n';
      child.stdin.write('start\n' + update(ref) + (detach ? update('HEAD') : '') + 'prepare\n');
      await reply('start');
      await reply('prepare');
      await apply();
      repo.verify();
      signal.throwIfAborted();
      child.stdin.end('commit\n');
      await reply('commit');
      if (await done !== 0) conflict();
    } finally {
      child.stdin.destroy();
      await done;
    }
  }

  async function applyGit(params: TransferWorkspaceParams, parts: WorkspacePart[], pack: string, index: string,
    permit: () => void, signal: AbortSignal) {
    const { destination, targetRef: ref, expectedTargetCommit: expected } = params;
    const oid = params.source.commit!;
    if (!ref?.startsWith('refs/') || /[\r\n\0 ]/.test(ref)) invalid();
    const branchRef = ref.startsWith('refs/heads/');
    const { removed } = selection(params);
    await files.withObject({ ...destination, relativePath: '.' }, async root => {
      await git({ cwd: root.path, env, verify: root.verify }, ['check-ref-format', ref], signal).catch(error => {
        if (error.code === 1) invalid();
        throw error;
      });
    });
    await authorize(destination);
    for (const path of [...parts.map(part => part.path), ...removed]) await authorize(locationUnder(destination, path));
    if (!expected) await ensureDirectory(destination, permit);
    return files.withObject(destination, async obj => {
      if (!obj.info.isDirectory()) denied();
      const initializing = !hasGit(obj.path);
      if (initializing) {
        if (expected || readdirSync(obj.path).length) conflict();
        permit();
        await git({ cwd: obj.path, env, verify: obj.verify }, ['init', '--template=', '--initial-branch=' + (branchRef ? ref.slice(11) : 'rawdesk'),
          '--object-format=' + (oid.length === 64 ? 'sha256' : 'sha1')], signal);
      }
      return repository(obj, async repo => {
        const branch = await text(repo, ['symbolic-ref', '-q', '--no-recurse', 'HEAD'], signal).catch(() => '');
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
        const received = await open(pack, 'r');
        try { await gitStreams(repo, ['index-pack', '--stdin', '--strict'], [received.fd, 'ignore', 'ignore'], signal); }
        finally { await received.close(); }
        await commit(repo, oid, signal);
        const gitTree = await tree(repo, oid, signal);
        await verifyPaths(destination, gitTree, repo, signal);
        if (expected) await verifyPaths(destination, await tree(repo, expected, signal), repo, signal);
        const byPath = new Map(gitTree.map(entry => [entry.path, entry]));
        const overlay = { ...repo, env: { ...repo.env, GIT_INDEX_FILE: index } };
        await git(overlay, ['read-tree', oid], signal);
        const entries = [];
        for (const { path, content } of parts) {
          const blob = await text(repo, ['hash-object', '-w', '--stdin'], signal, await readFile(content));
          const mode = byPath.get(path)?.mode === '100755' ? '100755' : '100644';
          entries.push(mode + ' ' + blob + '\t' + path + '\0');
        }
        for (const path of removed) {
          if (!byPath.has(path)) conflict();
          entries.push('0 ' + zero(oid) + '\t' + path + '\0');
        }
        if (entries.length) await git(overlay, ['update-index', '-z', '--index-info'], signal, entries.join(''));
        const desired = await text(overlay, ['write-tree'], signal);
        checkDistinctPaths(await tree(repo, desired, signal).then(entries => entries.map(entry => entry.path)));
        await updateRef(repo, ref, oid, expected ?? zero(oid), !branchRef, async () => {
          await verifyPaths(destination, gitTree, repo, signal);
          for (const path of [...parts.map(part => part.path), ...removed]) await authorize(locationUnder(destination, path));
          permit();
          await git(repo, ['read-tree', '-m', '-u', '--no-recurse-submodules', ...(expected ? [expected] : []), desired], signal);
          await git(repo, ['read-tree', oid], signal);
        }, signal);
        return pin(destination, obj, oid);
      });
    });
  }

  return { files, list, graph, diff, selection, prepare, applyFiles, applyGit, authorize,
    close() { files.close(); if (journal.isOpen) journal.close(); } };
}

function zero(oid: string) { return '0'.repeat(oid.length); }
