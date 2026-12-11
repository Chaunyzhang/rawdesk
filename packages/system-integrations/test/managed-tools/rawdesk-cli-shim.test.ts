import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { runInNewContext } from 'node:vm';
import { afterEach, expect, it } from 'vitest';
import {
  installManagedTools,
  managedCliPath,
  managedCliPathFromSearchPath,
} from '../../src/git/managed-tools.js';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

it('installs executable POSIX rawdesk shim at front of PATH and resolves RAWDESK_CLI', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-rawdesk-shim-'));
  tempDirs.push(dir);
  const binDir = join(dir, 'bin');
  const cliScript = join(dir, 'cli.mjs');
  await writeFile(cliScript, 'console.log(JSON.stringify(process.argv.slice(2)));\n');
  await chmod(cliScript, 0o644);

  const searchPath = await installManagedTools(
    binDir,
    [process.execPath, cliScript, '--managed-tool', join(dir, 'git.sock')],
    '/usr/bin:/bin',
    'darwin',
    [process.execPath, cliScript],
  );
  expect(searchPath).toBe([binDir, '/usr/bin:/bin'].join(delimiter));
  expect(managedCliPath(binDir, 'darwin')).toBe(join(binDir, 'rawdesk'));
  expect(managedCliPathFromSearchPath(searchPath, 'darwin')).toBe(join(binDir, 'rawdesk'));

  const { stdout } = await execFileAsync('rawdesk', ['conversation', 'read', '--params', '{}'], {
    env: { ...process.env, PATH: searchPath },
  });
  expect(JSON.parse(stdout)).toEqual(['conversation', 'read', '--params', '{}']);

  const cliViaEnv = managedCliPathFromSearchPath(searchPath, 'darwin')!;
  const viaEnv = await execFileAsync(cliViaEnv, ['skills', 'get', '批量操作']);
  expect(JSON.parse(viaEnv.stdout)).toEqual(['skills', 'get', '批量操作']);
});

it('installs Windows .cmd and .cjs rawdesk shims forwarding directly to cli without --managed-tool', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rd-rawdesk-win-'));
  tempDirs.push(dir);
  await mkdir(dir, { recursive: true });
  const cliPath = 'C:\\Program Files\\RawDesk\\bin\\cli.js';
  const bridge = [process.execPath, cliPath, '--managed-tool', '\\\\.\\pipe\\rawdesk-test'] as const;

  const searchPath = await installManagedTools(dir, bridge, 'C:\\Windows\\System32', 'win32', [process.execPath, cliPath]);
  expect(searchPath).toBe(dir + ';C:\\Windows\\System32');
  expect(managedCliPath(dir, 'win32')).toBe(win32.join(dir, 'rawdesk.cmd'));
  expect(managedCliPathFromSearchPath(searchPath, 'win32')).toBe(win32.join(dir, 'rawdesk.cmd'));
  expect(await readFile(join(dir, 'rawdesk.cmd'), 'ascii')).toContain('"%RAWDESK_MANAGED_NODE%" "%~dp0rawdesk.cjs" %*\r\n');

  const child = { argv: ['node.exe', 'rawdesk.cjs', 'conversation', 'read'], exitCode: 0 };
  const calls: unknown[] = [];
  runInNewContext(await readFile(join(dir, 'rawdesk.cjs'), 'utf8'), {
    require: (module: string) => {
      expect(module).toBe('node:child_process');
      return { spawnSync: (...args: unknown[]) => { calls.push(args); return { status: 0 }; } };
    },
    process: child,
  });
  expect(calls).toEqual([[
    process.execPath,
    [cliPath, 'conversation', 'read'],
    { stdio: 'inherit', windowsHide: true },
  ]]);
  expect(child.exitCode).toBe(0);
});
