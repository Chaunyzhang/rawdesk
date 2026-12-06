import { mkdtemp, mkdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { resolveWorkspace } from '../../../src/start-tree.js';

it('resolves the registered root on its holder and rejects a symlink leaving that root', async () => {
  const instance = await mkdtemp(join(tmpdir(), 's2-4-holder-'));
  const holder = { deviceId: 'mac', instanceId: 'holder' };
  const workspace = { ownerDeviceId: holder.deviceId, rootId: 'office', relativePath: '.' };
  try {
    const localPath = join(instance, 'office');
    await mkdir(localPath);
    await writeFile(join(instance, 'workspace-roots.json'), JSON.stringify([{ ...workspace, localPath }]));
    const entry = await stat(localPath, { bigint: true });
    const result = await resolveWorkspace(instance, holder, workspace);
    expect(result.workspaceIdentity).toEqual({ workspace, volumeId: String(entry.dev), fileId: String(entry.ino) });
    await symlink(instance, join(localPath, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(resolveWorkspace(instance, holder, { ...workspace, relativePath: 'link' })).rejects.toThrow('outside');
  } finally { await rm(instance, { recursive: true, force: true }); }
});
