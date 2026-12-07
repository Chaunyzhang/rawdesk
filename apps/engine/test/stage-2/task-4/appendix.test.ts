import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { revisionRef } from '@rawdesk/command-runtime/organization-ports';
import type { CreateWorldRequest } from '@rawdesk/contracts/base';
import { worldAddressFor, type WorldPreset } from '@rawdesk/organization/preset';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { localSkillPackages } from '@rawdesk/system-integrations/skills/local-package';

const host = { deviceId: 'mac', instanceId: 'office' };
const workspace = { ownerDeviceId: host.deviceId, rootId: 'desk', relativePath: '.' };

it('summarizes a flat world in the owner inbox and retains its first empty relation set in the revision', () => {
  const owner = { source: host, subjectId: 'owner', principal: 'owner' as const, sourceGeneration: 1 };
  const preset: WorldPreset = {
    id: 'flat', version: 1, nodeKinds: ['business'], budgetNodeKinds: ['business'], credentialNodeKinds: ['business'],
    nodes: [{ key: 'desk', nodeKind: 'business', displayName: '默认业务', executionScope: { kind: 'node', nodeKey: 'desk' } }],
    roles: [], relations: [],
  };
  const create: CreateWorldRequest = { method: 'organization.create', protocolMajor: 1, commandId: 'flat',
    target: host, params: { presetId: preset.id, workspace } };
  const world = worldAddressFor(create, owner);
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const receipt = execute(worldTransactions(db, world), create, owner, organizationHandlers(preset)['organization.create']);
    expect(receipt.status).toBe('applied');
    const item = db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item'").get();
    const notice = JSON.parse(String(item?.value_json));
    expect(notice).toMatchObject({
      body: '老板创建了世界，包含 1 个业务和 1 个岗位（RAW）。',
      kind: 'organization.changed', status: 'resolved',
    });
    const event = db.prepare('SELECT event_json FROM events WHERE event_id=?').get(String(notice.sourceId));
    const { data } = JSON.parse(String(event?.event_json));
    const subject = { kind: 'world' as const, id: world.worldId };
    const ref = revisionRef(subject, 1);
    const revision = db.prepare('SELECT value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id);
    const { state, summary } = JSON.parse(String(revision?.value_json));
    expect(data.revisions).toContainEqual(summary);
    expect(summary).toMatchObject({ subject, version: 1, itemId: notice.itemId });
    expect(summary.changedFields).toContain('relations');
    expect(summary).not.toHaveProperty('previousVersion');
    expect(state.values.relations).toEqual([]);
  } finally { db.close(); }
});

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
