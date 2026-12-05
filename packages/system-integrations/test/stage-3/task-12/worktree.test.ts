import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import type { WorkspaceRef } from '@rawdesk/contracts/base';
import { createWorktreeHolder } from '../../../src/git/worktree.js';

it('checks gitfile and common-dir before Git and preserves create/release for a registered checkout', async () => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rd-checked-git-')));
  const data = join(root, 'instance'), repo = join(root, 'repo'), vault = join(root, 'vault');
  const holder = { deviceId: 'test', instanceId: 'office' }, reference = { ownerDeviceId: 'test', rootId: 'root', relativePath: '.' };
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(root, 'empty-config'),
    GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const resolveWorkspace = async (_instance: string, _local: typeof holder, ref: WorkspaceRef) => {
    const cwd = realpathSync.native(resolve(root, ref.relativePath)), st = statSync(cwd, { bigint: true });
    if (!st.isDirectory()) throw Error('Workspace is not a directory');
    return { cwd, workspaceIdentity: { workspace: ref, volumeId: String(st.dev), fileId: String(st.ino) } };
  };
  try {
    for (const dir of [data, repo, vault]) mkdirSync(dir);
    writeFileSync(join(data, 'workspace-roots.json'), JSON.stringify([{ ...reference, localPath: root }]));
    const adapter = createWorktreeHolder(data, holder, { git: 'git', gh: 'gh' }, resolveWorkspace, env, [vault]);
    const request: Parameters<typeof adapter.create>[0] = { protocolMajor: 1, commandId: 'create', method: 'workspaces.createWorktree',
      target: { ...holder, companyId: 'co', roleId: 'worker' },
      params: { repository: { ...reference, relativePath: 'repo' }, checkout: { ...reference, relativePath: 'work' }, baseRevision: 'HEAD' } };
    writeFileSync(join(repo, '.git'), 'gitdir: ' + vault + '\n');
    await expect(adapter.create(request)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(existsSync(join(root, 'work'))).toBe(false);
    rmSync(join(repo, '.git'));
    git('init', '-q');
    const head = execFileSync('git', ['-c', 'commit.gpgSign=false', 'commit-tree', git('write-tree'), '-m', 'fixture'],
      { cwd: repo, env, encoding: 'utf8' }).trim();
    git('update-ref', 'HEAD', head);
    const tree = await adapter.create(request);
    expect(tree.baseCommit).toBe(head);
    const pointer = readFileSync(join(root, 'work', '.git'), 'utf8');
    const admin = resolve(join(root, 'work'), pointer.trim().slice('gitdir: '.length));
    const common = join(admin, 'commondir'), original = readFileSync(common);
    writeFileSync(common, vault + '\n');
    await expect(adapter.release(tree)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    expect(existsSync(join(root, 'work', '.git'))).toBe(true);
    writeFileSync(common, original);
    writeFileSync(join(root, 'work', '.git'), 'gitdir: ' + data + '\n');
    await expect(adapter.release(tree)).rejects.toMatchObject({ code: 'ACCESS_DENIED' });
    writeFileSync(join(root, 'work', '.git'), pointer);
    expect((await adapter.release(tree)).state).toBe('released');
    expect(existsSync(join(root, 'work'))).toBe(false);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
