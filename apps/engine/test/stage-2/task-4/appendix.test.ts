import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { execute } from '@rawdesk/command-runtime/execute';
import { organizationHandlers } from '@rawdesk/command-runtime/organization-commands';
import { revisionRef } from '@rawdesk/command-runtime/organization-ports';
import type { CreateCompanyRequest } from '@rawdesk/contracts/base';
import { companyAddressFor } from '@rawdesk/organization/preset';
import { openCompanyDatabase } from '@rawdesk/sqlite-store/company-db';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { localSkillPackages } from '@rawdesk/system-integrations/skills/local-package';

const host = { deviceId: 'mac', instanceId: 'office' };
const workspace = { ownerDeviceId: host.deviceId, rootId: 'desk', relativePath: '.' };

it('summarizes a flat company in the owner inbox and retains its first empty relation set in the revision', () => {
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
    const item = db.prepare("SELECT value_json FROM current_rows WHERE domain='owner-inbox.item'").get();
    const notice = JSON.parse(String(item?.value_json));
    expect(notice).toMatchObject({
      body: '公司建好了，包含 1 个业务和 1 个岗位（总办）。无需你处理。',
      kind: 'organization.changed', status: 'resolved',
    });
    const event = db.prepare('SELECT event_json FROM events WHERE event_id=?').get(String(notice.sourceId));
    const { data } = JSON.parse(String(event?.event_json));
    const subject = { kind: 'company' as const, id: company.companyId };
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
