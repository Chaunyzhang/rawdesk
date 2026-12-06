import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { installManagedTools, observeManagedTool, runManagedTool } from '../../../src/git/managed-tools.js';

const { execute, marker, resolve } = vi.hoisted(() => ({ execute: vi.fn(), marker: vi.fn(), resolve: vi.fn() }));
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal<typeof import('node:child_process')>(),
  execFile: Object.assign(() => {}, { [Symbol.for('nodejs.util.promisify.custom')]: execute }),
}));
vi.mock('node:fs/promises', async importOriginal => ({ ...await importOriginal<typeof import('node:fs/promises')>(),
  lstat: marker, realpath: resolve,
}));

it('accepts an absolute Windows bridge when generating Windows wrappers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'rd-2t-git-'));
  try {
    const bridge = ['C:\\RawDesk 工具\\node.exe', 'C:\\RawDesk 工具\\cli.js'] as const;
    expect(await installManagedTools(directory, bridge, 'C:\\Git\\cmd', 'win32')).toBe(directory + ';C:\\Git\\cmd');
    expect(await readFile(join(directory, 'git.cjs'), 'utf8')).toContain(JSON.stringify([...bridge, 'git']));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

it('removes quoted Windows wrapper locations from Path for Git and gh observations', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const cwd = 'C:\\工作区', wrapper = 'C:\\RawDesk 工具', gitDirectory = 'C:\\Git\\cmd';
  const tools = { git: gitDirectory + '\\git.exe', gh: 'C:\\GitHub CLI\\gh.exe' };
  marker.mockImplementation(async path => {
    if (path !== wrapper + '\\.rawdesk-wrapper') throw Object.assign(new Error('No wrapper marker'), { code: 'ENOENT' });
  });
  resolve.mockResolvedValue(cwd);
  execute.mockImplementation(async (program, argv) => {
    if (program === tools.git) return { stdout: '' };
    if (argv[0] === 'pr') return { stdout: JSON.stringify({ url: 'https://github.com/org/project/pull/42', number: 42,
      state: 'OPEN', headRefOid: 'a'.repeat(40), baseRefName: 'main' }) };
    return { stdout: JSON.stringify({ url: 'https://github.com/org/project', defaultBranchRef: { name: 'main' } }) };
  });
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    const env = { Path: `"${wrapper}";${gitDirectory}` };
    await observeManagedTool(tools, { cwd, tool: 'gh', args: ['issue', 'list'] }, env);
    const observed = await observeManagedTool(tools, { cwd, tool: 'gh', args: ['pr', 'merge', '42', '--repo', 'org/project', '--squash'] }, env);
    expect(observed.target).toMatchObject({ kind: 'pullRequestMerge', pullRequest: { repository: 'org/project', number: 42 } });
    expect(execute.mock.calls.map(([program, args]) => [program, args[0]])).toEqual([
      [tools.git, 'rev-parse'], [tools.git, 'symbolic-ref'], [tools.git, 'rev-parse'],
      [tools.gh, 'repo'], [tools.gh, 'pr'], [tools.gh, 'repo'],
    ]);
    for (const [, , options] of execute.mock.calls) expect(options).toEqual({ cwd, env: { Path: gitDirectory }, windowsHide: true });
  } finally { Object.defineProperty(process, 'platform', platform); }
});

it('returns the cleaned Windows Path to the unlisted wrapper', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const cwd = 'C:\\工作区', wrapper = 'C:\\RawDesk 工具', gitDirectory = 'C:\\Git\\cmd';
  const tools = { git: gitDirectory + '\\git.exe', gh: 'C:\\GitHub CLI\\gh.exe' };
  marker.mockImplementation(async path => {
    if (path !== wrapper + '\\.rawdesk-wrapper') throw Object.assign(new Error('No wrapper marker'), { code: 'ENOENT' });
  });
  resolve.mockResolvedValue(cwd);
  execute.mockResolvedValue({ stdout: '' });
  const unexpected = () => { throw new Error('Unexpected wrapper call'); };
  const admit = vi.fn(() => ({ kind: 'unlisted' as const }));
  Object.defineProperty(process, 'platform', { value: 'win32' });
  try {
    await expect(runManagedTool({ tools, environment: { Path: `"${wrapper}";${gitDirectory}` },
      ledger: { admit, prior: unexpected, record: unexpected }, waitForDecision: unexpected,
      wrapper: { closed: new AbortController().signal, stdio: unexpected },
    }, 'status-action', { tool: 'git', cwd, args: ['status'] })).resolves.toEqual({
      kind: 'unlisted', executable: tools.git, path: gitDirectory,
    });
    expect(admit).toHaveBeenCalledWith('status-action', expect.objectContaining({ operation: 'git.status' }));
  } finally { Object.defineProperty(process, 'platform', platform); }
});
