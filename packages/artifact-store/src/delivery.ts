import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { link, mkdir, open, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, sep } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { readExecutionScope, type WorldAddress, type InstanceAddress } from '@rawdesk/contracts/base';
import { getValidator } from '@rawdesk/contracts/base/validate';
import type { ArtifactVersion, ArtifactVersionRef, Assignment, Worktree } from '@rawdesk/contracts/work';
import type { AuthenticatedCaller, TransactionReader } from '@rawdesk/command-runtime/ports';
import type { ArtifactPort, WorktreeHolderPort } from '@rawdesk/command-runtime/work-ports';

const validRef = getValidator('#/definitions/WorkspaceRef');
type RowReader = Pick<TransactionReader, 'readRow'>;
type WorldReader = Pick<TransactionReader, 'world' | 'readRow'>;

function conflict(location: string): never {
  throw Object.assign(new Error(location), { code: 'WRITE_CONFLICT', location, retry: 'reconcileFirst' });
}

function invalid(location: string): never {
  throw Object.assign(new Error(location), { code: 'INVALID_ARGUMENT', location, retry: 'correctInput' });
}

function sourceError(error: NodeJS.ErrnoException): never {
  if (['ENOENT', 'ENOTDIR', 'EISDIR', 'ENXIO', 'ENODEV', 'EOPNOTSUPP'].includes(error.code ?? '') ||
      error.message === 'Workspace is not a directory') invalid('params.file');
  if (error.message === 'Workspace resolves outside its root') conflict('params.file');
  throw error;
}

function artifactRow(holder: InstanceAddress, artifactId: string, version: number) {
  return { domain: 'artifacts.version', id: JSON.stringify([holder.deviceId, holder.instanceId, artifactId, version]) };
}

function readVersion(tx: RowReader, ref: ArtifactVersionRef) {
  return tx.readRow(artifactRow(ref.holder, ref.artifactId, ref.version))?.value as ArtifactVersion | undefined;
}

export function registered(tx: RowReader, ref: ArtifactVersionRef) {
  const value = readVersion(tx, ref);
  return value && isDeepStrictEqual(value.ref, ref) ? value : undefined;
}

function assignmentFor(tx: RowReader, id: string): Assignment {
  const row = tx.readRow({ domain: 'assignments.assignment', id });
  if (!row) throw Object.assign(new Error('Unknown assignment'), {
    code: 'INVALID_ARGUMENT', location: 'params.assignmentId', retry: 'correctInput',
  });
  return row.value as Assignment;
}

function treeFor(tx: RowReader, worktreeId: string, assignmentId: string, holder: InstanceAddress) {
  const tree = tx.readRow({ domain: 'workspaces.worktree', id: worktreeId })?.value as Worktree | undefined;
  if (!tree || tree.state !== 'active' || !isDeepStrictEqual(tree.holder, holder) ||
      (tree.assignmentId !== undefined && tree.assignmentId !== assignmentId)) conflict('workspaces.worktree');
  return tree;
}

function assignmentDirectory(worldId: string, assignment: Assignment) {
  const owner = readExecutionScope(worldId, assignment);
  const hash = createHash('sha256');
  if (owner.scope === 'node') return hash.update(owner.scopeId).digest('hex');
  return 'world-' + hash.update('world\0').update(owner.worldId).digest('hex');
}

export const register: ArtifactPort['register'] = (tx, verified) => {
  const { holder, artifactId, version, digest } = verified.ref;
  const assignment = assignmentFor(tx, verified.assignmentId);
  treeFor(tx, verified.worktreeId, verified.assignmentId, holder);
  if (verified.contentRef !== posix.join(assignmentDirectory(tx.world.worldId, assignment), digest)) conflict('artifact.contentRef');
  const ref = artifactRow(holder, artifactId, version);
  if (version > 1 && !tx.readRow(artifactRow(holder, artifactId, version - 1))) conflict('artifact.version');
  return { rows: [{ ref, expectedVersion: 0, next: { version: 1, value: verified } }] };
};

function inside(directory: string, path: string) {
  const part = relative(directory, path);
  return part !== '' && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

async function syncPublishedDirectories(...paths: string[]) {
  for (const path of paths) {
    const handle = await open(path, 'r');
    try { await handle.sync(); } finally { await handle.close(); }
  }
}

export function windowsStoreProgram(nodePath: string, moduleUrl: string) {
  const name = 'rawdesk-tree-proxy.exe';
  const runtime = dirname(nodePath);
  if (basename(runtime).toLowerCase() === 'runtime') {
    const bundled = join(dirname(runtime), 'bin', name);
    if (existsSync(bundled)) return bundled;
  }
  // Source and compiled workspace modules sit at different depths.
  const packageDir = dirname(dirname(fileURLToPath(moduleUrl)));
  const root = join(basename(packageDir) === 'target' ? dirname(packageDir) : packageDir, '../..');
  const installed = join(root, 'bin', name);
  return existsSync(installed) ? installed : join(root, 'apps/tree-proxy/target/release', name);
}

export function nativeStoreError(error: Error & { code?: number | string }): never {
  if (error.code === 2) invalid('params.file');
  if (error.code === 3) conflict('params.file');
  if (error.code === 'ENOENT' || error.code === 'EACCES') {
    throw Object.assign(new Error('Artifact helper unavailable', { cause: error }),
      { code: 'EXTERNAL_UNAVAILABLE', location: 'artifact.store', retry: 'none' });
  }
  throw Object.assign(new Error('Artifact helper failed', { cause: error }),
    { code: 'EFFECT_UNKNOWN', location: 'artifact.store', retry: 'reconcileFirst' });
}

// Hash exactly the bytes being published. Only complete, synced files become visible by digest.
async function storeFile(root: string, ownerDirectory: string, source: string, checkout: string, skipSync = false) {
  const directory = join(root, ownerDirectory);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const temporary = join(directory, randomUUID() + '.tmp');
  if (process.platform === 'win32') {
    const helper = windowsStoreProgram(process.execPath, import.meta.url);
    const { stdout } = await promisify(execFile)(helper, ['--store', source, checkout, temporary, directory], { windowsHide: true })
      .catch(nativeStoreError);
    const { digest, byteLength } = JSON.parse(stdout) as { digest: string; byteLength: number };
    return { digest, byteLength, contentRef: posix.join(ownerDirectory, digest) };
  }
  const input = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(sourceError);
  try {
    const before = await input.stat({ bigint: true });
    if (!before.isFile()) invalid('params.file');
    const output = await open(temporary, 'wx', 0o600);
    try {
      const hash = createHash('sha256');
      let byteLength = 0;
      try {
        for await (const chunk of input.createReadStream({ autoClose: false })) {
          await output.writeFile(chunk);
          hash.update(chunk);
          byteLength += chunk.length;
        }
        const after = await input.stat({ bigint: true });
        if (BigInt(byteLength) !== before.size || after.ctimeNs !== before.ctimeNs) conflict('params.file');
        if (!skipSync) await output.sync();
      } finally { await output.close(); }
      const digest = hash.digest('hex');
      const contentRef = posix.join(ownerDirectory, digest);
      try { await link(temporary, join(root, contentRef)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      if (!skipSync) await syncPublishedDirectories(directory, root);
      return { digest, contentRef, byteLength };
    } finally { await unlink(temporary); }
  } finally { await input.close(); }
}

export interface DeliveryServices {
  root: string;
  holder: InstanceAddress;
  worktrees: Pick<WorktreeHolderPort, 'resolve'> & {
    identify(tree: Worktree): Promise<{ top: string; head: string }>;
  };
  // Receiver supplies the addressed world's committed snapshot and current read authority.
  readWorld<T>(world: WorldAddress, read: (tx: WorldReader) => T): Promise<T>;
  canRead(tx: WorldReader, caller: AuthenticatedCaller, assignment: Assignment): boolean;
  /** Test-only flag to bypass fsync during disposable tmpdir runs. Production callers leave this unset. */
  testSkipSync?: boolean;
}

export function createDeliveryStore(services: DeliveryServices): ArtifactPort {
  const { root, holder, worktrees } = services;
  return {
    register, registered,
    async prepare(request, tree) {
      const { file, assignmentId, worktreeId, commit, tests, pullRequest } = request.params;
      const artifactId = request.params.artifactId ?? randomUUID();
      const checkout = tree.checkout.workspace;
      if (!isDeepStrictEqual(request.target, tree.worker) || !validRef(file) || file.ownerDeviceId !== holder.deviceId ||
          file.rootId !== checkout.rootId || !inside(posix.join('/', checkout.relativePath), posix.join('/', file.relativePath)))
        conflict('params.file');
      const { roleId, ...world } = request.target;
      const { ownerDirectory, version } = await services.readWorld(world, tx => {
        if (!isDeepStrictEqual(treeFor(tx, worktreeId, assignmentId, holder), tree)) conflict('workspaces.worktree');
        const assignment = assignmentFor(tx, assignmentId);
        let version = 1;
        while (tx.readRow(artifactRow(holder, artifactId, version))) version++;
        return { ownerDirectory: assignmentDirectory(tx.world.worldId, assignment), version };
      });
      const { top, head } = await worktrees.identify(tree);
      if (commit !== head) conflict('params.commit');
      const parent = await worktrees.resolve({ ...file, relativePath: posix.dirname(file.relativePath) }).catch(sourceError);
      let source = join(parent.realPath, basename(file.relativePath));
      // On Windows the helper checks the opened reparse point and its final path.
      if (process.platform !== 'win32') {
        source = await realpath(source).catch(sourceError);
        if (!inside(top, source)) conflict('params.file');
      }
      const { digest, contentRef, byteLength } = await storeFile(root, ownerDirectory, source, top, Boolean(services.testSkipSync));
      if ((await worktrees.identify(tree)).head !== commit) conflict('params.commit');
      return { ref: { holder, artifactId, version, digest }, assignmentId, worktreeId, commit, tests,
        ...(pullRequest && { pullRequest }), contentRef, byteLength };
    },
    async read(request, caller) {
      const { ref, offset = 0, length } = request.params;
      if (!isDeepStrictEqual(ref.holder, holder)) throw Object.assign(new Error('Wrong artifact holder'), {
        code: 'INSTANCE_MISMATCH', location: 'params.ref.holder', retry: 'none',
      });
      const artifact = await services.readWorld(request.target, tx => {
        const version = readVersion(tx, ref);
        if (!version) conflict('params.ref');
        if (services.canRead(tx, caller, assignmentFor(tx, version.assignmentId)) !== true) {
          throw Object.assign(new Error('Artifact read denied'), {
            code: 'ACCESS_DENIED', location: 'params.ref', retry: 'none',
          });
        }
        if (!isDeepStrictEqual(version.ref, ref)) conflict('params.ref');
        return version;
      });
      if (!Number.isSafeInteger(offset) || offset < 0 || offset > artifact.byteLength) invalid('params.offset');
      if (length !== undefined && (!Number.isSafeInteger(length) || length < 1)) invalid('params.length');
      const size = Math.min(length ?? Infinity, artifact.byteLength - offset, 64 * 1024);
      const fd = await open(join(root, artifact.contentRef), 'r');
      try {
        const bytes = Buffer.alloc(size);
        let count = 0;
        while (count < size) {
          const { bytesRead } = await fd.read(bytes, count, size - count, offset + count);
          if (bytesRead === 0) throw new Error('Incomplete stored artifact');
          count += bytesRead;
        }
        const nextOffset = offset + count;
        const complete = nextOffset === artifact.byteLength;
        return { artifact, offset, bytesBase64: bytes.toString('base64'), complete, ...(!complete && { nextOffset }) };
      } finally { await fd.close(); }
    },
  };
}
