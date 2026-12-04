import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import type { CreateCompanyRequest } from '@rawdesk/contracts/base';
import { companyAddressFor } from '@rawdesk/organization/preset';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { localSkillPackages } from '@rawdesk/system-integrations/skills/local-package';

const host = { deviceId: 'mac', instanceId: 'office' };
const workspace = { ownerDeviceId: host.deviceId, rootId: 'desk', relativePath: '.' };

it('describes the first empty relation set in the committed owner inbox item', () => {
  const owner = { source: host, subjectId: 'owner', principal: 'owner' as const, sourceGeneration: 1 };
  const preset = { id: 'flat', businessKey: 'desk', roles: ['ceo'], version: 1, relations: [] };
  const role = { key: 'ceo', displayName: '总办', scope: 'company', responsibility: '总办', contextHint: '',
    escalationHint: '', permissionTags: [], terminal: false };
  const create: CreateCompanyRequest = { method: 'organization.create', protocolMajor: 1, commandId: 'flat',
    target: host, params: { presetId: preset.id, workspace } };
  const company = companyAddressFor(create, owner);
  const db = openCompanyDatabase({ path: ':memory:', company });
  try {
    const receipt = execute(companyTransactions(db, company), create, owner, organizationHandlers(preset, [role])['organization.create']);
    expect(receipt.status).toBe('applied');
    const item = db.prepare("SELECT value_json ->> '$.body' AS body FROM current_rows WHERE domain='owner-inbox.item'").get();
    expect(item?.body).toContain('relations：未设置 → 无关系');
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
