import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { link, mkdir, open, readdir, readFile, realpath, stat, unlink } from 'node:fs/promises';
import { basename, isAbsolute, join, posix, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import type { InstanceAddress, RegisteredWorkspaceRoot, WorkspaceRef } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import type { ResolvedWorkspace, Worktree } from '@rawdesk/contracts/work';
import type { WorkRequest, WorktreeHolderPort } from '@rawdesk/command-runtime/work-ports';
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

async function publishRegistration(directory: string, name: string, contents: string) {
  const temporary = join(directory, randomUUID() + '.tmp');
  const file = await open(temporary, 'wx', 0o600);
  try {
    try {
      await file.writeFile(contents);
      await file.sync();
    } finally { await file.close(); }
    await link(temporary, join(directory, name));
    const parent = await open(directory, 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { await unlink(temporary); }
}

// Supply the supervisor's resolveWorkspace at assembly. Absolute paths and the two
// path snapshots belong only to this instance, including across a holder restart.
export function createWorktreeHolder(instanceRoot: string, local: InstanceAddress, tools: GitTools,
  resolveWorkspace: ResolveWorkspace, environment = process.env) {
  // This private Git directory is unique to the linked checkout. Removing and
  // recreating the checkout at the same path cannot revive the old registration.
  const registration = 'rawdesk-worktree.json';
  const gitEnv = Object.fromEntries(Object.entries(environment).filter(([key]) =>
    !key.startsWith('GIT_') || ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM', 'GIT_CONFIG_NOSYSTEM'].includes(key)));
  async function git(cwd: string, ...args: string[]) {
    const { stdout } = await run(tools.git, args, { cwd, env: gitEnv, encoding: 'utf8' });
    return stdout.replace(/\n$/, '');
  }

  async function resolveRef(ref: WorkspaceRef): Promise<LocalPath> {
    const { cwd, workspaceIdentity } = await resolveWorkspace(instanceRoot, local, ref);
    const roots: RegisteredWorkspaceRoot[] = JSON.parse(await readFile(join(instanceRoot, 'workspace-roots.json'), 'utf8'));
    const mapping = roots.find(root => root.rootId === ref.rootId && root.ownerDeviceId === local.deviceId);
    if (!mapping || !isAbsolute(mapping.localPath) || !isDeepStrictEqual(workspaceIdentity.workspace, ref)) changed('workspace');
    const selectedPath = resolve(mapping.localPath, ref.relativePath);
    const realPath = await realpath(selectedPath);
    const info = await stat(realPath, { bigint: true });
    if (realPath !== cwd || String(info.dev) !== workspaceIdentity.volumeId || String(info.ino) !== workspaceIdentity.fileId)
      changed('workspace');
    return { selectedPath, realPath, identity: workspaceIdentity };
  }

  // Git accepts an empty destination. Resolve every existing ancestor through the
  // same holder mapping; bind newly created names to a verified, open parent.
  async function destination(ref: WorkspaceRef): Promise<LocalPath> {
    try { return await resolveRef(ref); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ref.relativePath === '.') throw error;
    }
    const parent = await destination({ ...ref, relativePath: posix.dirname(ref.relativePath) });
    const fd = await open(parent.realPath, 'r');
    try {
      const info = await fd.stat({ bigint: true });
      if (String(info.dev) !== parent.identity.volumeId || String(info.ino) !== parent.identity.fileId) changed('checkout.parent');
      try { await mkdir(join(parent.realPath, basename(ref.relativePath))); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      if (!isDeepStrictEqual(parent, await resolveRef(parent.identity.workspace))) changed('checkout.parent');
      return await resolveRef(ref);
    } finally { await fd.close(); }
  }

  async function inspectCheckout(repository: LocalPath, checkout: LocalPath) {
    const top = await realpath(await git(checkout.realPath, 'rev-parse', '--show-toplevel'));
    if (top !== checkout.realPath || top === await realpath(await git(repository.realPath, 'rev-parse', '--show-toplevel')))
      changed('checkout.top');
    const list = await git(repository.realPath, 'worktree', 'list', '--porcelain', '-z');
    if (!list.split('\0\0').some(entry => entry.split('\0', 1)[0] === 'worktree ' + top)) changed('repository.worktrees');
    const common = (cwd: string) => git(cwd, 'rev-parse', '--path-format=absolute', '--git-common-dir').then(p => realpath(p));
    if (await common(repository.realPath) !== await common(top)) changed('checkout.repository');
    const admin = await realpath(await git(top, 'rev-parse', '--absolute-git-dir'));
    const info = await stat(admin, { bigint: true });
    return { top, head: await git(top, 'rev-parse', '--verify', 'HEAD^{commit}'),
      admin: { realPath: admin, volumeId: String(info.dev), fileId: String(info.ino) } };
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
    try { saved = JSON.parse(await readFile(join(admin.realPath, registration), 'utf8')); }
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
    if ((await readdir(target.realPath)).length !== 0) changed('params.checkout');
    const branchArgs = params.branch === undefined ? ['--detach'] : ['-b', params.branch];
    await git(repository.realPath, 'worktree', 'add', ...branchArgs, '--', target.realPath, baseCommit);
    const checkout = await resolveRef(params.checkout);
    if (target.realPath !== checkout.realPath || target.identity.fileId !== checkout.identity.fileId ||
        target.identity.volumeId !== checkout.identity.volumeId || !isDeepStrictEqual(repository, await resolveRef(params.repository))) changed('workspace');
    const { head, admin } = await inspectCheckout(repository, checkout);
    if (head !== baseCommit) changed('checkout.HEAD');
    const tree: Worktree = { worktreeId: randomUUID(), version: 1, holder: local, worker: request.target,
      repository: repository.identity, checkout: checkout.identity, baseCommit, state: 'active',
      ...(params.assignmentId !== undefined && { assignmentId: params.assignmentId }) };
    await publishRegistration(admin.realPath, registration, JSON.stringify({ tree, repository, checkout, admin }));
    return tree;
  }

  async function release(tree: Worktree): Promise<Worktree> {
    const { repository, top } = await identify(tree);
    try { await git(repository.realPath, 'worktree', 'remove', '--', top); }
    catch (failure) {
      // Only report a refusal when the originally registered checkout is still there.
      try { await identify(tree); }
      catch {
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
