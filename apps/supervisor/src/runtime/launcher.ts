import { replaceFile, syncDirectory } from '@rawdesk/process-platform/files';
export { syncDirectory };
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, readFile, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { platformLayout } from '@rawdesk/contracts/base';
import type { BuildRef, NativeInstallPort, SignedBuild, VersionSelection } from '@rawdesk/contracts/update';
import { getValidator } from '@rawdesk/contracts/update/validate';

const validBuild = getValidator('#/definitions/BuildRef');
const validManifest = getValidator('#/definitions/SignedBuild');

export function versionDirectory(build: BuildRef) {
  if (!validBuild(build)) throw new Error('Invalid installed build reference');
  return platformLayout().versionDirectory(build.buildId, build.artifactDigest);
}

const graphemes = new Intl.Segmenter();

function manifestEntryPath(path: string) {
  // Foundation URL.path uses macOS filesystem decomposition (NFD with
  // Apple's three excluded Unicode ranges). Link contents use their original bytes.
  const decomposed = path.replace(/(?:[^\u2000-\u2fff\uf900-\ufaff\u{2f800}-\u{2faff}]|\p{M})+/gu,
    run => run.normalize('NFD'));
  // Swift drops the root plus one Character. A leading combining mark may
  // belong to the same grapheme as that separator.
  const suffix = '/' + decomposed;
  return suffix.slice(graphemes.segment(suffix).containing(0)!.segment.length);
}

// Match RawDeskUpdater's artifactDigest byte stream, excluding only the root envelope.
async function payloadDigest(directory: string) {
  const hash = createHash('sha256');
  async function walk(parent: string) {
    const names = await readdir(join(directory, parent), { encoding: 'buffer' });
    for (const bytes of names.sort(Buffer.compare)) {
      const name = bytes.toString('utf8');
      if (!parent && name === 'build-manifest.json') continue;
      const path = join(parent, name);
      const file = join(directory, path);
      const stat = await lstat(file);
      let kind: 'directory' | 'file' | 'link';
      let length = 0;
      let link: Buffer | undefined;
      if (stat.isDirectory()) {
        kind = 'directory';
      } else if (stat.isFile()) {
        kind = 'file';
        length = stat.size;
      } else if (stat.isSymbolicLink()) {
        kind = 'link';
        link = await readlink(file, { encoding: 'buffer' });
        if (isAbsolute(link.toString('utf8')) || !(await realpath(file)).startsWith(directory + sep)) {
          throw new Error('Invalid version payload link: ' + path);
        }
        length = link.length;
      } else {
        throw new Error('Unsupported version payload entry: ' + path);
      }
      const header = Buffer.from(JSON.stringify([manifestEntryPath(path), kind, stat.mode & 0o111, length]));
      const size = Buffer.alloc(8);
      size.writeBigUInt64BE(BigInt(header.length));
      hash.update(size).update(header);
      if (kind === 'directory') {
        await walk(path);
      } else if (link) {
        hash.update(link);
      } else {
        for await (const chunk of createReadStream(file)) hash.update(chunk);
      }
    }
  }
  await walk('');
  return hash.digest('hex');
}

// The caller supplies the retained, updater-verified result for the requested
// candidate or previous healthy build. The installed directory supplies only payload bytes.
export function installedBuildVerifier(instanceRoot: string, verifiedBuildFor: (build: BuildRef) => Promise<SignedBuild>) {
  return async (build: BuildRef): Promise<SignedBuild> => {
    const expected = versionDirectory(build);
    const signed = await verifiedBuildFor(build);
    if (!validManifest(signed) || versionDirectory(signed.manifest.build) !== expected) {
      throw new Error('Verified manifest does not identify the requested version');
    }
    const installed = join(await realpath(instanceRoot), expected);
    const directory = await realpath(installed);
    if (directory !== installed) throw new Error('Installed version directory differs from the verified build');
    if (await payloadDigest(directory) !== signed.manifest.build.artifactDigest) throw new Error('Version payload digest mismatch');
    return signed;
  };
}

function checkedTarget(target: string) {
  const name = basename(target);
  const match = /^([\s\S]+)-([0-9a-f]{64})$/u.exec(name);
  if (dirname(target) !== 'versions' || !match || versionDirectory({ buildId: match[1]!, artifactDigest: match[2]! }) !== target) {
    throw new Error('Invalid instance version pointer');
  }
  return target;
}

export async function selectedDirectory(root: string) {
  const directory = await realpath(root);
  const current = join(directory, platformLayout().instanceFiles.current);
  if (process.platform === 'win32') return checkedTarget(await readFile(current, 'utf8'));
  try { return relative(directory, await realpath(current)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // The fixed launcher can start the healthy guardian after a candidate disappears.
    // Retain only the exact version pointer, so recovery can compare it to the journal.
    const target = await readlink(current);
    const match = /^versions\/([^/]+)-([0-9a-f]{64})$/.exec(target);
    if (!match || versionDirectory({ buildId: match[1]!, artifactDigest: match[2]! }) !== target) throw error;
    return target;
  }
}

export async function selectDirectory(root: string, build: BuildRef) {
  return publishPointer(root, checkedTarget(versionDirectory(build)));
}

async function publishPointer(root: string, target: string) {
  const current = join(root, platformLayout().instanceFiles.current);
  const temp = current + '.' + randomUUID();
  try {
    if (process.platform === 'win32') {
      const file = await open(temp, 'wx');
      try { await file.writeFile(target); await file.sync(); } finally { await file.close(); }
    } else await symlink(target, temp);
    await replaceFile(temp, current, join(root, target));
  } finally { await rm(temp, { force: true }); }
}

export const selectVersion: NativeInstallPort['selectVersion'] = async input => {
  if (input.target.platform !== process.platform || input.target.arch !== process.arch) throw new Error('Wrong native install target');
  const root = await realpath(input.instanceRoot);
  let candidate = input.versionDirectory;
  if (isAbsolute(candidate)) {
    // Resolve parent aliases while inspecting the final directory entry itself,
    // including when the installer supplied a trailing separator.
    const leaf = join(await realpath(dirname(candidate)), basename(candidate));
    if (!(await lstat(leaf)).isDirectory()) throw new Error('Expected an installed version directory');
    candidate = relative(root, await realpath(leaf));
  }
  const target = checkedTarget(candidate);
  const installed = join(root, target);
  if (await realpath(installed) !== installed || !(await lstat(installed)).isDirectory()) throw new Error('Version is outside instance');
  await publishPointer(root, target);
};

// Desktop switch notification is only emitted for a reconciled selection. After
// the old desktop exits, recheck it under the supervisor's mutation queue.
export async function launchActivatedDesktop(root: string, selection: VersionSelection) {
  if (await selectedDirectory(root) !== versionDirectory(selection.writer.build)) {
    throw new Error('Desktop version selection changed');
  }
  const instanceId = selection.writer.company.instanceId;
  if (basename(root) !== instanceId) throw new Error('Desktop instance differs from selection');
  const launcher = join(root, platformLayout().instanceFiles.launcher);
  const child = spawn(launcher, ['--instance=' + instanceId, 'desktop'], { detached: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}
