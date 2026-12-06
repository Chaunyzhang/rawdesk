import { expect, it } from 'vitest';
import { worktreeEnvironment, worktreeListed } from '../../../src/git/worktree.js';

it('matches the whole Git porcelain path using the native checkout spelling', () => {
  const list = 'worktree C:/Projects/main\0HEAD aaa\0branch refs/heads/main\0\0worktree D:/Team/两 人\0HEAD bbb\0detached\0\0';
  expect(worktreeListed(list, 'd:\\Team\\两 人', 'win32')).toBe(true);
  expect(worktreeListed(list, 'D:\\Team\\两', 'win32')).toBe(false);
  expect(worktreeListed('worktree //server/share/Team\0\0', '\\\\SERVER\\share\\team', 'win32')).toBe(true);
  expect(worktreeListed('worktree /Team\0\0', '\\Team', 'win32')).toBe(false);
  expect(worktreeListed('worktree \\Team\0\0', '\\Team', 'win32')).toBe(false);
  expect(worktreeListed('worktree /team/ABC\0\0', '/team/abc', 'linux')).toBe(false);
});

it('removes mixed-case Git overrides while retaining the configured global and system files', () => {
  expect(worktreeEnvironment({ Path: 'tools', Git_Dir: 'other', giT_INDEX_FILE: 'index', gIt_Config_Global: 'global',
    GIT_CONFIG_SYSTEM: 'system', GIT_CONFIG_NOSYSTEM: '1' })).toEqual({
    Path: 'tools', gIt_Config_Global: 'global', GIT_CONFIG_SYSTEM: 'system', GIT_CONFIG_NOSYSTEM: '1',
  });
});
