import { expect, it, vi } from 'vitest';
import { resolveGitTools } from '../../../src/git/resolve.js';

vi.mock('node:fs/promises', () => {
  const executables = new Map([
    ['C:\\tools\\git.com', 'C:\\tools\\git.com'],
    ['C:\\tools\\git.exe', 'C:\\tools\\Git.exe'],
    ['C:\\工具 程序\\gh.exe', 'C:\\工具 程序\\GH.exe'],
  ]);
  const missing = (path: string) => Object.assign(new Error(path), { code: 'ENOENT' });
  return {
    async lstat(path: string) { if (path !== 'C:\\wrappers\\.rawdesk-wrapper') throw missing(path); },
    async realpath(path: string) {
      if (path.startsWith('C:\\wrappers\\')) throw new Error('Looked up an executable in a wrapper directory');
      const target = executables.get(path);
      if (!target) throw missing(path);
      return target;
    },
    async stat(path: string) { if (![...executables.values()].includes(path)) throw missing(path); return { isFile: () => true }; },
    async access(path: string) { if (![...executables.values()].includes(path)) throw missing(path); },
  };
});

it('skips wrapper directories and resolves Windows native programs in PATHEXT order', async () => {
  const path = 'C:\\wrappers;C:\\tools;"C:\\工具 程序"';
  await expect(resolveGitTools(path, { platform: 'win32', pathExt: '.CMD;.EXE;.COM' })).resolves.toEqual({
    git: 'C:\\tools\\Git.exe', gh: 'C:\\工具 程序\\GH.exe',
  });
  await expect(resolveGitTools(path, { platform: 'win32', pathExt: '.COM;.EXE' })).resolves.toEqual({
    git: 'C:\\tools\\git.com', gh: 'C:\\工具 程序\\GH.exe',
  });
});
