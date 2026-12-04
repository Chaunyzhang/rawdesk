import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';

export const wrapperMarker = '.rawdesk-wrapper';
export type GitTools = Readonly<{ git: string; gh: string }>;

async function marked(directory: string) {
  try {
    await lstat(join(directory, wrapperMarker));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function executable(name: 'git' | 'gh', searchPath: string) {
  for (const directory of searchPath.split(delimiter)) {
    if (!isAbsolute(directory)) continue;
    try {
      if (await marked(directory)) continue;
      const entry = join(directory, name);
      const file = await realpath(entry);
      if (await marked(dirname(file)) || !(await stat(file)).isFile()) continue;
      await access(file, constants.X_OK);
      // A multicall shim selects its tool by the entry name it was invoked with.
      return basename(file) === name ? file : entry;
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  throw new Error('Cannot locate the real ' + name + ' executable');
}

// Resolve once during instance startup, before prepending this instance's wrapper directory.
export async function resolveGitTools(searchPath = process.env.PATH ?? ''): Promise<GitTools> {
  const [git, gh] = await Promise.all([executable('git', searchPath), executable('gh', searchPath)]);
  return Object.freeze({ git, gh });
}
