import { expect, it } from 'vitest';
import { resolveGitTools, type ToolSearch } from '../../src/git/resolve.js';

const testFs: NonNullable<ToolSearch['testFs']> = (() => {
  const executables = new Map([
    ['C:\\tools\\git.com', 'C:\\tools\\git.com'],
    ['C:\\tools\\git.exe', 'C:\\tools\\Git.exe'],
    ['C:\\工具 程序\\gh.exe', 'C:\\工具 程序\\GH.exe'],
  ]);
  const missing = (path: string) => Object.assign(new Error(path), { code: 'ENOENT' });
  return {
    async lstat(path) { if (String(path) !== 'C:\\wrappers\\.rawdesk-wrapper') throw missing(String(path)); return {} as never; },
    async realpath(path) {
      const s = String(path);
      if (s.startsWith('C:\\wrappers\\')) throw new Error('Looked up an executable in a wrapper directory');
      const target = executables.get(s);
      if (!target) throw missing(s);
      return target;
    },
    async stat(path) { if (![...executables.values()].includes(String(path))) throw missing(String(path)); return { isFile: () => true } as never; },
    async access(path) { if (![...executables.values()].includes(String(path))) throw missing(String(path)); },
  };
})();

it('skips wrapper directories and resolves Windows native programs in PATHEXT order', async () => {
  const path = 'C:\\wrappers;C:\\tools;"C:\\工具 程序"';
  await expect(resolveGitTools(path, { platform: 'win32', pathExt: '.CMD;.EXE;.COM', testFs })).resolves.toEqual({
    git: 'C:\\tools\\Git.exe', gh: 'C:\\工具 程序\\GH.exe',
  });
  await expect(resolveGitTools(path, { platform: 'win32', pathExt: '.COM;.EXE', testFs })).resolves.toEqual({
    git: 'C:\\tools\\git.com', gh: 'C:\\工具 程序\\GH.exe',
  });
});
