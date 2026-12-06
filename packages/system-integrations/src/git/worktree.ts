import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, isAbsolute, join, posix, resolve, win32 } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { InstanceAddress, RegisteredWorkspaceRoot, WorkspaceRef } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import type { ResolvedWorkspace, Worktree } from '@rawdesk/contracts/work';
import type { WorkRequest, WorktreeHolderPort } from '@rawdesk/command-runtime/work-ports';
import { createPathGuard, denied, sameFile, type OpenObject } from '../files/guard.js';
import { directoryEntry } from '../files/directory-entry.js';
import { gitDirectories } from '../files/git-guard.js';
import type { GitTools } from './resolve.js';

type ResolveWorkspace = (instanceRoot: string, local: InstanceAddress, ref: WorkspaceRef) =>
  Promise<{ cwd: string; workspaceIdentity: ResolvedWorkspace }>;
type LocalPath = Awaited<ReturnType<WorktreeHolderPort['resolve']>>;
const validRef = getValidator('#/definitions/WorkspaceRef');
const run = promisify(execFile);

function changed(location: string): never {
  throw Object.assign(new Error('Worktree conflict at ' + location), {
    code: 'WRITE_CONFLICT', location, retry: 'reconcileFirst',
  });
}

function invalid(location: string): never {
  throw Object.assign(new Error(location), { code: 'INVALID_ARGUMENT', location, retry: 'correctInput' });
}

function wrongHolder(location: string): never {
  throw Object.assign(new Error(location), { code: 'INSTANCE_MISMATCH', location, retry: 'none' });
}

export function worktreeListed(list: string, top: string, platform = process.platform) {
  return list.split('\0\0').some(record => {
    const field = record.split('\0', 1)[0]!;
    if (!field.startsWith('worktree ')) return false;
    const path = field.slice('worktree '.length);
    if (platform !== 'win32') return path === top;
    // Require a drive or UNC share so comparison never supplies the current drive.
    const qualified = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/i.test(path);
    return qualified && win32.relative(top, path) === '';
  });
}

export function worktreeEnvironment(environment: NodeJS.ProcessEnv) {
  return Object.fromEntries(Object.entries(environment).filter(([name]) => {
    const key = name.toUpperCase();
    return !key.startsWith('GIT_') || ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'].includes(key);
  }));
}

async function publishRegistration(directory: OpenObject, name: string, contents: string) {
  const temporary = randomUUID() + '.tmp';
  await directoryEntry(directory, 'stage', temporary, String(0o600), Buffer.from(contents));
  try { await directoryEntry(directory, 'create', name, temporary); }
  catch (error) {
    await directoryEntry(directory, 'unlink', temporary);
    throw error;
  }
}

// Supply the supervisor's resolveWorkspace at assembly. Absolute paths and the two
// path snapshots belong only to this instance, including across a holder restart.
export function createWorktreeHolder(instanceRoot: string, local: InstanceAddress, tools: GitTools,
  resolveWorkspace: ResolveWorkspace, environment = process.env, protectedRoots: readonly string[] = []) {
  const guard = createPathGuard(instanceRoot, protectedRoots);
  // This private Git directory is unique to the linked checkout. Removing and
  // recreating the checkout at the same path cannot revive the old registration.
  const registration = 'rawdesk-worktree.json';
  const gitEnv = worktreeEnvironment(environment);
  async function git(cwd: string, ...args: string[]) {
    const { gitDir, commonDir, workTree } = gitDirectories(guard, cwd);
    const opened: OpenObject[] = [];
    try {
      for (const path of new Set([cwd, gitDir, commonDir])) opened.push(guard.open(path));
      const env = { ...gitEnv, GIT_DIR: gitDir, GIT_COMMON_DIR: commonDir, ...(workTree && { GIT_WORK_TREE: workTree }) };
      const { stdout } = await run(tools.git, args, { cwd, env, encoding: 'utf8' });
      for (const object of opened) object.verify();
      return stdout.replace(/\n$/, '');
    } finally { for (const object of opened) object.close(); }
  }

  async function resolveRef(ref: WorkspaceRef): Promise<LocalPath> {
    const roots: RegisteredWorkspaceRoot[] = JSON.parse(await readFile(join(instanceRoot, 'workspace-roots.json'), 'utf8'));
    const mapping = roots.find(root => root.rootId === ref.rootId && root.ownerDeviceId === local.deviceId);
    if (!mapping || !isAbsolute(mapping.localPath) || !validRef(ref)) changed('workspace');
    const selectedPath = resolve(mapping.localPath, ref.relativePath);
    const root = await realpath(mapping.localPath);
    guard.candidate(selectedPath, root);
    const { cwd, workspaceIdentity } = await resolveWorkspace(instanceRoot, local, ref);
    return guard.inspect(selectedPath, obj => {
      if (obj.path !== cwd || !sameFile(obj.id, workspaceIdentity) ||
          !isDeepStrictEqual(workspaceIdentity.workspace, ref)) changed('workspace');
      return { selectedPath, realPath: obj.path, identity: workspaceIdentity };
    }, root);
  }

  // Git accepts an empty destination. Resolve every existing ancestor through the
  // same holder mapping; bind newly created names to a verified, open parent.
  async function destination(ref: WorkspaceRef): Promise<LocalPath> {
    try { return await resolveRef(ref); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ref.relativePath === '.') throw error;
    }
    const parent = await destination({ ...ref, relativePath: posix.dirname(ref.relativePath) });
    const pinned = guard.open(parent.realPath);
    try {
      if (!sameFile(pinned.id, parent.identity)) changed('checkout.parent');
      const name = basename(ref.relativePath);
      const existing = guard.entry(pinned, name);
      if (existing) existing.close();
      else {
        try { await directoryEntry(pinned, 'mkdir', name); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'WRITE_CONFLICT') throw error; }
      }
      if (!isDeepStrictEqual(parent, await resolveRef(parent.identity.workspace))) changed('checkout.parent');
      return await resolveRef(ref);
    } finally { pinned.close(); }
  }

  async function inspectCheckout(repository: LocalPath, checkout: LocalPath) {
    const top = await realpath(await git(checkout.realPath, 'rev-parse', '--show-toplevel'));
    if (top !== checkout.realPath || top === await realpath(await git(repository.realPath, 'rev-parse', '--show-toplevel')))
      changed('checkout.top');
    const list = await git(repository.realPath, 'worktree', 'list', '--porcelain', '-z');
    if (!worktreeListed(list, top)) changed('repository.worktrees');
    const common = (cwd: string) => git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').then(p => realpath(p));
    if (await common(repository.realPath) !== await common(top)) changed('checkout.repository');
    const admin = await realpath(await git(top, 'rev-parse', '--absolute-git-dir'));
    const adminIdentity = guard.inspect(admin, obj => ({ realPath: obj.path, ...obj.id }));
    return { top, head: await git(top, 'rev-parse', '--verify', 'HEAD^{commit}'), admin: adminIdentity };
  }

  async function resolveRecorded(expected: ResolvedWorkspace) {
    let path: LocalPath;
    try { path = await resolveRef(expected.workspace); }
    catch (error) {
      const { code, message } = error as NodeJS.ErrnoException;
      if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(code ?? '') || message === 'Workspace is not a directory' ||
          message === 'Workspace resolves outside its root' || message === 'Unregistered workspace root') changed('workspace');
      throw error;
    }
    if (!isDeepStrictEqual(path.identity, expected)) changed('workspace');
    return path;
  }

  async function identify(tree: Worktree) {
    if (!isDeepStrictEqual(local, tree.holder)) wrongHolder('holder');
    if (tree.state !== 'active') changed('holder');
    const repository = await resolveRecorded(tree.repository);
    const checkout = await resolveRecorded(tree.checkout);
    const { top, head, admin } = await inspectCheckout(repository, checkout);
    let saved;
    try { saved = guard.inspect(join(admin.realPath, registration), obj => JSON.parse(guard.bytes(obj).toString('utf8'))); }
    catch (error) {
      if (error instanceof SyntaxError || ['ENOENT', 'ENOTDIR', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? ''))
        changed('checkout.gitDir');
      throw error;
    }
    if (!saved?.tree || !saved.admin || !saved.repository || !saved.checkout) changed('checkout.gitDir');
    if (!isDeepStrictEqual(saved.tree, tree) || !isDeepStrictEqual(repository, saved.repository) ||
        !isDeepStrictEqual(checkout, saved.checkout)) changed('workspace');
    if (!isDeepStrictEqual(admin, saved.admin)) changed('checkout.gitDir');
    return { repository, checkout, top, head, baseCommit: tree.baseCommit };
  }

  async function create(request: WorkRequest<'workspaces.createWorktree'>): Promise<Worktree> {
    const params = request.params;
    if (!validRef(params.checkout)) invalid('params.checkout');
    if (params.checkout.ownerDeviceId !== local.deviceId) wrongHolder('params.checkout.ownerDeviceId');
    if (!validRef(params.repository)) invalid('params.repository');
    if (params.repository.ownerDeviceId !== local.deviceId) wrongHolder('params.repository.ownerDeviceId');
    const repository = await resolveRef(params.repository);
    // resolveRef checks each existing ancestor even when the final name is absent.
    let existing: LocalPath | undefined;
    try { existing = await resolveRef(params.checkout); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (existing && lstatSync(join(existing.realPath, '.git'), { throwIfNoEntry: false })) gitDirectories(guard, existing.realPath);
    const baseCommit = await git(repository.realPath, 'rev-parse', '--verify', '--quiet', '--end-of-options',
      params.baseRevision + '^{commit}').catch(error => {
      if (error.code === 1) invalid('params.baseRevision');
      throw error;
    });
    if (params.branch !== undefined) {
      const branch = await git(repository.realPath, 'check-ref-format', '--branch', params.branch).catch(error => {
        if (typeof error.code === 'number') invalid('params.branch');
        throw error;
      });
      const exists = await git(repository.realPath, 'show-ref', '--verify', '--quiet', 'refs/heads/' + branch)
        .then(() => true, error => {
          if (error.code === 1) return false;
          throw error;
        });
      if (exists) changed('params.branch');
    }
    const ref = { ...params.checkout, relativePath: posix.normalize(params.checkout.relativePath).replace(/\/$/, '') };
    const target = await destination(ref);
    guard.inspect(target.realPath, obj => {
      if (!obj.info.isDirectory()) denied();
      if (readdirSync(obj.path).length) changed('params.checkout');
    });
    const branchArgs = params.branch === undefined ? ['--detach'] : ['-b', params.branch];
    if (!isDeepStrictEqual(target, await resolveRef(ref))) changed('checkout.parent');
    await git(repository.realPath, 'worktree', 'add', ...branchArgs, '--', target.realPath, baseCommit);
    const checkout = await resolveRef(params.checkout);
    if (target.realPath !== checkout.realPath || target.identity.fileId !== checkout.identity.fileId ||
        target.identity.volumeId !== checkout.identity.volumeId || !isDeepStrictEqual(repository, await resolveRef(params.repository))) changed('workspace');
    const { head, admin } = await inspectCheckout(repository, checkout);
    if (head !== baseCommit) changed('checkout.HEAD');
    const tree: Worktree = { worktreeId: randomUUID(), version: 1, holder: local, worker: request.target,
      repository: repository.identity, checkout: checkout.identity, baseCommit, state: 'active',
      ...(params.assignmentId !== undefined && { assignmentId: params.assignmentId }) };
    const directory = guard.open(admin.realPath);
    try {
      if (!sameFile(directory.id, admin)) changed('checkout.gitDir');
      await publishRegistration(directory, registration, JSON.stringify({ tree, repository, checkout, admin }));
      directory.verify();
    } finally { directory.close(); }
    return tree;
  }

  async function release(tree: Worktree): Promise<Worktree> {
    const { repository, top } = await identify(tree);
    gitDirectories(guard, top);
    guard.checkRemoval(top);
    try { await git(repository.realPath, 'worktree', 'remove', '--', top); }
    catch (failure) {
      if ((failure as NodeJS.ErrnoException).code === 'ACCESS_DENIED') throw failure;
      // Only report a refusal when the originally registered checkout is still there.
      try { await identify(tree); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ACCESS_DENIED') throw error;
        throw Object.assign(new Error('Cannot confirm worktree removal', { cause: failure }), {
          code: 'EFFECT_UNKNOWN', location: 'checkout', retry: 'reconcileFirst',
        });
      }
      changed('checkout');
    }
    return { ...tree, state: 'released', version: tree.version + 1 };
  }

  return { resolve: resolveRef, create, release, identify } satisfies WorktreeHolderPort & { identify: typeof identify };
}
