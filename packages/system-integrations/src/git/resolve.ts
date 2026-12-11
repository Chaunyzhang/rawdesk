import { constants } from 'node:fs';
import { access, lstat, realpath, stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';

export const wrapperMarker = '.rawdesk-wrapper';
export type GitTools = Readonly<{ git: string; gh: string }>;
export type ToolSearch = {
  platform?: NodeJS.Platform;
  pathExt?: string;
  testFs?: {
    access(path: string, mode?: number): Promise<void>;
    lstat(path: string): Promise<unknown>;
    realpath(path: string): Promise<string>;
    stat(path: string): Promise<{ isFile(): boolean }>;
  };
};

async function marked(marker: string, lstatFn: (path: string) => Promise<unknown>) {
  try {
    await lstatFn(marker);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function executable(name: 'git' | 'gh', searchPath: string,
  { platform = process.platform, pathExt = process.env.PATHEXT, testFs }: ToolSearch) {
  const fs = testFs ?? { access, lstat, realpath, stat };
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const extensions = windows ? (pathExt || '.COM;.EXE').toLowerCase().split(';').filter(ext => ext === '.exe' || ext === '.com') : [''];
  for (const element of searchPath.split(path.delimiter)) {
    const directory = windows ? element.replace(/^"(.*)"$/, '$1') : element;
    if (!path.isAbsolute(directory)) continue;
    try {
      if (await marked(path.join(directory, wrapperMarker), fs.lstat)) continue;
    } catch (error) {
      if (unusable(error)) continue;
      throw error;
    }
    for (const extension of extensions) {
      const candidate = name + extension;
      const entry = path.join(directory, candidate);
      try {
        const file = await fs.realpath(entry);
        if (await marked(path.join(path.dirname(file), wrapperMarker), fs.lstat) || !(await fs.stat(file)).isFile()) continue;
        await fs.access(file, constants.X_OK);
        // A multicall shim selects its tool by the entry name it was invoked with.
        const basename = path.basename(file);
        return (windows ? basename.toLowerCase() : basename) === candidate ? file : entry;
      } catch (error) {
        if (!unusable(error)) throw error;
      }
    }
  }
  throw new Error('Cannot locate the real ' + name + ' executable');
}

function unusable(error: unknown) {
  return ['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP', 'EPERM', 'ENAMETOOLONG'].includes((error as NodeJS.ErrnoException).code ?? '');
}

// Resolve once during instance startup, before prepending this instance's wrapper directory.
export function resolveGit(searchPath = process.env.PATH ?? '', search: ToolSearch = {}) {
  return executable('git', searchPath, search);
}

export async function resolveGitTools(searchPath = process.env.PATH ?? '', search: ToolSearch = {}): Promise<GitTools> {
  const [git, gh] = await Promise.all([resolveGit(searchPath, search), executable('gh', searchPath, search)]);
  return Object.freeze({ git, gh });
}
