import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';
import { installManagedTools, managedToolShellEnvironment } from '../../../src/git/managed-tools.js';

it('installs the Windows shell entry and forwards the shim argv to the bridge without another shell', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rd4b-git-'));
  try {
    const bridge = [process.execPath, 'C:\\张 Ye\\cli.js', '--managed-tool', '\\\\.\\pipe\\rawdesk-test'] as const;
    expect(await installManagedTools(directory, bridge, 'C:\\Git\\cmd', 'win32')).toBe(directory + ';C:\\Git\\cmd');
    expect(await readFile(join(directory, 'git.cmd'), 'ascii')).toContain('"%RAWDESK_MANAGED_NODE%" "%~dp0git.cjs" %*\r\n');
    expect(await readFile(join(directory, 'gh'), 'utf8')).toContain('MSYS2_ARG_CONV_EXCL="*"');
    expect(managedToolShellEnvironment('win32', '.EXE')).toEqual({ RAWDESK_MANAGED_NODE: process.execPath, PATHEXT: '.EXE;.CMD' });

    const child = { argv: ['node.exe', 'git.cjs', '-C', 'C:\\项目 A', 'status', '--porcelain'], exitCode: 0 };
    const calls: unknown[] = [];
    runInNewContext(await readFile(join(directory, 'git.cjs'), 'utf8'), {
      require: (module: string) => {
        expect(module).toBe('node:child_process');
        return { spawnSync: (...args: unknown[]) => { calls.push(args); return { status: 7 }; } };
      },
      process: child,
    });
    expect(calls).toEqual([[process.execPath,
      ['C:\\张 Ye\\cli.js', '--managed-tool', '\\\\.\\pipe\\rawdesk-test', 'git', '-C', 'C:\\项目 A', 'status', '--porcelain'],
      { stdio: 'inherit', windowsHide: true }]]);
    expect(child.exitCode).toBe(7);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
