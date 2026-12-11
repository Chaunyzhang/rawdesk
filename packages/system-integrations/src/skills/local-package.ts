import { syncDirectory } from '@rawdesk/process-platform/files';
import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { chmod, copyFile, lstat, mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, posix } from 'node:path';
import { canonicalJson, type WorkspaceRef } from '@rawdesk/contracts/base';
import type { SkillPackagePort } from '@rawdesk/command-runtime/skill-commands';

type FileEntry = { path: string; digest: string; executable: boolean };
type Manifest = {
  format: 1;
  packageId: string;
  version: string;
  name: string;
  purpose: string;
  files: FileEntry[];
  digest: string;
};
type SourceFile = Pick<FileEntry, 'path'> & Partial<Omit<FileEntry, 'path'>>;
type SourceManifest = Omit<Manifest, 'files' | 'digest'> & { files?: SourceFile[]; digest?: string };

const manifestName = 'manifest.json';
const validDigest = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const errno = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code;
const byPath = (a: SourceFile, b: SourceFile) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0;

function problem(code: 'INVALID_ARGUMENT' | 'WRITE_CONFLICT' | 'NOT_FOUND' | 'EXTERNAL_UNAVAILABLE', location: string) {
  return Object.assign(new Error(location), { code, location });
}

function validPath(path: unknown): path is string {
  return typeof path === 'string' && path !== manifestName && !/[\\\0]/.test(path) &&
    path.split('/').every(part => part && part !== '.' && part !== '..');
}

async function regularFile(root: string, path: string, location: string) {
  const file = join(root, path);
  const info = await lstat(file).catch(error => {
    if (errno(error) === 'ENOENT') throw problem('NOT_FOUND', location);
    throw error;
  });
  if (!info.isFile() || await realpath(file) !== file) throw problem('INVALID_ARGUMENT', location);
  return { file, executable: Boolean(info.mode & 0o100) };
}

async function readManifest(root: string, location: string): Promise<SourceManifest> {
  const prefix = location + '/' + manifestName;
  const { file } = await regularFile(root, manifestName, prefix);
  const json = await readFile(file, 'utf8');
  let value: Record<string, unknown> | null;
  try { value = JSON.parse(json); } catch { throw problem('INVALID_ARGUMENT', prefix); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw problem('INVALID_ARGUMENT', prefix);
  const { format = 1, packageId, version, name = packageId, purpose = '', files, digest } = value;
  if (format !== 1) throw problem('INVALID_ARGUMENT', prefix + '#format');
  if (typeof packageId !== 'string' || !packageId) throw problem('INVALID_ARGUMENT', prefix + '#packageId');
  if (typeof version !== 'string' || !version) throw problem('INVALID_ARGUMENT', prefix + '#version');
  if (typeof name !== 'string' || !name) throw problem('INVALID_ARGUMENT', prefix + '#name');
  if (typeof purpose !== 'string') throw problem('INVALID_ARGUMENT', prefix + '#purpose');
  if (digest !== undefined && !validDigest(digest)) throw problem('INVALID_ARGUMENT', prefix + '#digest');

  let entries: SourceFile[] | undefined;
  if (files !== undefined) {
    if (!Array.isArray(files)) throw problem('INVALID_ARGUMENT', prefix + '#files');
    const paths = new Set<string>();
    entries = files.map((entry: Partial<SourceFile> | null, index) => {
      const field = prefix + '#files/' + index;
      if (!entry || !validPath(entry.path) || paths.has(entry.path)) throw problem('INVALID_ARGUMENT', field + '/path');
      if (entry.digest !== undefined && !validDigest(entry.digest)) throw problem('INVALID_ARGUMENT', field + '/digest');
      if (entry.executable !== undefined && typeof entry.executable !== 'boolean') {
        throw problem('INVALID_ARGUMENT', field + '/executable');
      }
      paths.add(entry.path);
      return { path: entry.path, ...(entry.digest !== undefined && { digest: entry.digest }),
        ...(entry.executable !== undefined && { executable: entry.executable }) };
    }).sort(byPath);
  }
  return { format, packageId, version, name, purpose, ...(entries && { files: entries }),
    ...(digest !== undefined && { digest }) };
}

async function listFiles(root: string, directory = ''): Promise<SourceFile[]> {
  const files: SourceFile[] = [];
  for (const entry of await readdir(join(root, directory), { withFileTypes: true })) {
    const path = posix.join(directory, entry.name);
    if (path === manifestName) continue;
    if (entry.isDirectory()) files.push(...await listFiles(root, path));
    else files.push({ path });
  }
  return files;
}

async function syncFile(path: string) {
  const handle = await open(path, process.platform === 'win32' ? 'r+' : 'r');
  try { await handle.sync(); } finally { await handle.close(); }
}

async function fileDigest(file: string) {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest('hex');
}

async function verifyPublished(target: string, manifest: Manifest, location: string) {
  try {
    if (!(await lstat(target)).isDirectory() ||
        canonicalJson(await readManifest(target, location)) !== canonicalJson(manifest)) {
      throw problem('WRITE_CONFLICT', location + '/' + manifestName);
    }
    for (const entry of manifest.files) {
      const member = location + '/' + entry.path;
      const { file, executable } = await regularFile(target, entry.path, member);
      if (executable !== entry.executable) throw problem('WRITE_CONFLICT', member + '#executable');
      if (await fileDigest(file) !== entry.digest) throw problem('WRITE_CONFLICT', member + '#digest');
    }
  } catch (error) {
    if (errno(error) === 'INVALID_ARGUMENT' || errno(error) === 'NOT_FOUND') {
      throw problem('WRITE_CONFLICT', (error as { location: string }).location);
    }
    if (errno(error) === 'ENOENT') throw problem('WRITE_CONFLICT', location);
    throw error;
  }
}

async function publish(temporary: string, target: string, manifest: Manifest, location: string, skipSync = false) {
  const exists = await lstat(target).catch(error => {
    if (errno(error) !== 'ENOENT') throw error;
  });
  if (exists) {
    await verifyPublished(target, manifest, location);
  } else {
    try {
      await rename(temporary, target);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'ENOTDIR', 'EISDIR'].includes(errno(error) ?? '')) throw error;
      await verifyPublished(target, manifest, location);
    }
  }
  if (!skipSync) await syncDirectory(dirname(target));
}

async function withPreparedPackage<Result>(
  source: string, directory: string, manifest: SourceManifest, location: string,
  use: (temporary: string, manifest: Manifest) => Promise<Result>,
  skipSync = false,
): Promise<Result> {
  const temporary = await mkdtemp(join(directory, '.rawdesk-skill-'));
  try {
    const entries = manifest.files ?? (await listFiles(source)).sort(byPath);
    const files: FileEntry[] = [];
    const directories = new Set([temporary]);
    for (const entry of entries) {
      const member = location + '/' + entry.path;
      if (!validPath(entry.path)) throw problem('INVALID_ARGUMENT', member);
      const { file, executable } = await regularFile(source, entry.path, member);
      if (entry.executable !== undefined && executable !== entry.executable) {
        throw problem('INVALID_ARGUMENT', member + '#executable');
      }
      const output = join(temporary, entry.path);
      await mkdir(dirname(output), { recursive: true });
      for (let dir = dirname(output); dir !== temporary; dir = dirname(dir)) directories.add(dir);
      await copyFile(file, output, constants.COPYFILE_EXCL);
      await chmod(output, executable ? 0o755 : 0o644);
      const digest = await fileDigest(output);
      if (entry.digest !== undefined && digest !== entry.digest) throw problem('INVALID_ARGUMENT', member + '#digest');
      files.push({ path: entry.path, digest, executable });
      if (!skipSync) await syncFile(output);
    }
    const { format, packageId, version, name, purpose, digest: expected } = manifest;
    const body = { format, packageId, version, name, purpose, files };
    const digest = sha256(canonicalJson(body));
    if (expected !== undefined && expected !== digest) throw problem('INVALID_ARGUMENT', location + '/' + manifestName + '#digest');
    const verified: Manifest = { ...body, digest };
    const manifestPath = join(temporary, manifestName);
    await writeFile(manifestPath, canonicalJson(verified) + '\n', { flag: 'wx' });
    if (!skipSync) {
      await syncFile(manifestPath);
      for (const dir of [...directories].sort((a, b) => b.length - a.length)) await syncDirectory(dir);
    }
    return await use(temporary, verified);
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

// The holder supplies its WorkspaceRef resolver for registered existing directories.
// Sharing uses the validated ref as the exact package directory, with an existing parent.
export function localSkillPackages(
  instanceRoot: string,
  resolveDirectory: (ref: WorkspaceRef) => Promise<string>,
  options?: { testSkipSync?: boolean },
): SkillPackagePort {
  const skipSync = Boolean(options?.testSkipSync);
  async function resolveWorkspace(ref: WorkspaceRef, location: string) {
    try {
      return await realpath(await resolveDirectory(ref));
    } catch (error) {
      if (errno(error) === 'ENOENT') throw problem('NOT_FOUND', location);
      throw error;
    }
  }

  return {
    async prepare(source, packageId) {
      const location = 'params.source';
      const root = await resolveWorkspace(source, location);
      const manifest = await readManifest(root, location);
      if (packageId !== undefined && packageId !== manifest.packageId) {
        throw problem('INVALID_ARGUMENT', location + '/' + manifestName + '#packageId');
      }
      const instance = await realpath(instanceRoot);
      const directory = join(instance, 'skills');
      await mkdir(directory, { recursive: true });
      if (await realpath(directory) !== directory) throw problem('EXTERNAL_UNAVAILABLE', 'skill.installedPath');
      if (!skipSync) await syncDirectory(instance);
      return withPreparedPackage(root, directory, manifest, location, async (temporary, verified) => {
        const { packageId, version, digest, name, purpose } = verified;
        const installedPath = join(directory, sha256(canonicalJson([packageId, version, digest])));
        await publish(temporary, installedPath, verified, 'skill.installedPath', skipSync);
        return { packageId, version, digest, name, purpose, installedPath };
      }, skipSync);
    },
    async share(installed, destination) {
      const location = 'params.destination';
      const path = posix.normalize(destination.relativePath).replace(/\/$/, '');
      if (path === '.') throw problem('INVALID_ARGUMENT', location + '/relativePath');
      const parent = await resolveWorkspace({ ...destination, relativePath: posix.dirname(path) }, location);
      const source = await realpath(installed.installedPath).catch(error => {
        if (errno(error) === 'ENOENT') throw problem('EXTERNAL_UNAVAILABLE', 'skill.installedPath');
        throw error;
      });
      try {
        const manifest = await readManifest(source, 'skill.installedPath');
        if (manifest.digest !== installed.digest) throw problem('WRITE_CONFLICT', 'skill.installedPath/' + manifestName + '#digest');
        await withPreparedPackage(source, parent, manifest, 'skill.installedPath', (temporary, verified) =>
          publish(temporary, join(parent, posix.basename(path)), verified, location, skipSync), skipSync);
      } catch (error) {
        if (errno(error) === 'NOT_FOUND') throw problem('EXTERNAL_UNAVAILABLE', (error as { location: string }).location);
        throw error;
      }
    },
  };
}
