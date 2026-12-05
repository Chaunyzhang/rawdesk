import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, copyFile, mkdir, open, realpath } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { syncDirectory } from '@rawdesk/process-platform/files';
import type { BaselineReference } from '@rawdesk/contracts/update';

type ManagedFile = BaselineReference & { file: string; bytes?: number };
type StoreRoots = Record<BaselineReference['kind'], string>;

export async function pinReferences(files: readonly ManagedFile[], directory: string, roots: StoreRoots): Promise<BaselineReference[]> {
  const pinned: BaselineReference[] = [];
  const directories = new Set<string>();
  directory = await realpath(directory);
  for (const source of files) {
    const root = await realpath(roots[source.kind]);
    const { file, digest } = source;
    const original = await realpath(join(root, file));
    const within = relative(root, original);
    if (!within || within === '..' || within.startsWith('..' + sep)) throw new Error('File outside managed store');
    const parts = source.ref.split('/');
    if (parts[0] !== 'files' || parts.length < 2 || source.ref.includes('\\') ||
        parts.some(part => !part || part === '.' || part === '..')) throw new Error('Invalid pin destination');
    const target = join(directory, source.ref);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    await copyFile(original, target, constants.COPYFILE_EXCL);
    if (process.platform === 'win32') await chmod(target, 0o600);
    const handle = await open(target, process.platform === 'win32' ? 'r+' : 'r');
    try {
      if (source.bytes !== undefined && (await handle.stat()).size !== source.bytes) {
        throw new Error('Wrong pinned file length: ' + source.ref);
      }
      const hash = createHash('sha256');
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      if (hash.digest('hex') !== digest) throw new Error('Wrong pinned file digest: ' + source.ref);
      await handle.sync();
    } finally { await handle.close(); }
    pinned.push({ kind: source.kind, ref: source.ref, digest });
    for (let dir = dirname(target); dir !== directory; dir = dirname(dir)) directories.add(dir);
  }
  for (const dir of [...directories].sort((a, b) => b.length - a.length)) await syncDirectory(dir);
  return pinned;
}
