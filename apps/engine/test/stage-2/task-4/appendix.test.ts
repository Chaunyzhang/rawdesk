import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { localSkillPackages } from '@rawdesk/system-integrations/skills/local-package';

const host = { deviceId: 'mac', instanceId: 'office' };
const workspace = { ownerDeviceId: host.deviceId, rootId: 'desk', relativePath: '.' };

it('reports the exact missing installed file when sharing a prepared Skill', async () => {
  const instance = await mkdtemp(join(tmpdir(), 's2-4-share-'));
  try {
    const source = join(instance, 'source');
    await mkdir(source);
    await writeFile(join(source, 'manifest.json'), JSON.stringify({ packageId: 'notes', version: '1' }));
    await writeFile(join(source, 'SKILL.md'), 'Notes');
    const destination = { ...workspace, rootId: 'exports', relativePath: 'copy' };
    const packages = localSkillPackages(instance, async ref => ref.rootId === workspace.rootId ? source : instance);
    const installed = { ...await packages.prepare(workspace), source: workspace, roleIds: [] };
    for (const file of ['SKILL.md', 'manifest.json']) {
      await unlink(join(installed.installedPath, file));
      await expect(packages.share(installed, destination)).rejects.toMatchObject({
        code: 'EXTERNAL_UNAVAILABLE', location: 'skill.installedPath/' + file,
      });
    }
  } finally { await rm(instance, { recursive: true, force: true }); }
});
