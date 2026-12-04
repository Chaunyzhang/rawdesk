import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, open, readdir, readlink, realpath, rename, rm, symlink } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { macOSLayout } from '@rawdesk/contracts/base';
import type { BuildRef, SignedBuild, VersionSelection } from '@rawdesk/contracts/update';
import { getValidator } from '@rawdesk/contracts/update/validate';

const validBuild = getValidator('#/definitions/BuildRef');
const validManifest = getValidator('#/definitions/SignedBuild');

export function versionDirectory(build: BuildRef) {
  if (!validBuild(build)) throw new Error('Invalid installed build reference');
  return macOSLayout.versionDirectory(build.buildId, build.artifactDigest);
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

export async function syncDirectory(path: string) {
  const fd = await open(path, 'r');
  try { await fd.sync(); } finally { await fd.close(); }
}

export async function selectedDirectory(root: string) {
  const directory = await realpath(root);
  const current = join(directory, macOSLayout.instanceFiles.current);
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
  const target = versionDirectory(build);
  const current = join(root, macOSLayout.instanceFiles.current);
  const temp = current + '.' + randomUUID();
  await symlink(target, temp);
  try {
    await rename(temp, current);
    await syncDirectory(root);
  } finally { await rm(temp, { force: true }); }
}

// Desktop switch notification is only emitted for a reconciled selection. After
// the old desktop exits, recheck it under the supervisor's mutation queue.
export async function launchActivatedDesktop(root: string, selection: VersionSelection) {
  if (await selectedDirectory(root) !== versionDirectory(selection.writer.build)) {
    throw new Error('Desktop version selection changed');
  }
  const instanceId = selection.writer.company.instanceId;
  if (basename(root) !== instanceId) throw new Error('Desktop instance differs from selection');
  const launcher = join(root, macOSLayout.instanceFiles.launcher);
  const child = spawn(launcher, ['--instance=' + instanceId, 'desktop'], { detached: true, stdio: 'ignore' });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', resolve);
  });
  child.unref();
}
