import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { prepareRound } from '../../../src/execution/prepare-round.js';
import { prepareMailWake, put } from '../../../src/execution/wake.js';
import { companyCommit } from '../../../src/runtime/writer-commands.js';
import { ceo, company, fixture, global, host, office, owner } from '../task-4/fixture.js';

it('uses the office, freezes the submitted settings and reopens an unsent intent against its original account version', () => {
  const root = mkdtempSync(join(tmpdir(), 'wire-preparation-'));
  const f = fixture();
  try {
    f.write(tx => {
      for (const [domain, id] of [['organization.company', company.companyId], ['organization.role', ceo.roleId]] as const) {
        const ref = { domain, id };
        put(tx, ref, { ...tx.readRow(ref)!.value, presetId: 'default' });
      }
    });
    const profile = { executable: join(root, 'cli'), configDir: root, model: 'fixture', accountRef: 'fixture',
      accountConfigVersion: 'one', driverVersion: 'fixture', currency: 'USD', estimatedMicros: 20, estimateSource: 'sample', windows: [] };
    const settings = join(root, 'execution.json');
    writeFileSync(settings, JSON.stringify(profile));
    const options = { instance: host, endpoint: { instanceRoot: root, instanceId: host.instanceId },
      launch: 'e', buildId: 'b', presets: '', build: { buildId: 'b', artifactDigest: 'b'.repeat(64) }, previous: [] };
    const deps = { options, company, db: f.db, commit: companyCommit(f.writer, company, owner), idle: new Map(), prepareWake: prepareMailWake };
    expect(f.post(global, 'office-mail').status).toBe('received');
    const first = prepareRound(deps, ceo)!;
    expect(first).toMatchObject({ scope: global, intent: { workspace: office }, config: { accountConfigVersion: 'one' } });
    expect(first.systemPrompt).toContain('/installed/notes/v1');
    writeFileSync(settings, JSON.stringify({ ...profile, accountConfigVersion: 'two', executable: join(root, 'changed-cli') }));
    f.write(tx => f.configure(tx, ceo, global, '新版提示', 3));
    const retried = prepareRound(deps, ceo, first.intent)!;
    expect(retried.intent).toEqual(first.intent);
    expect(retried.systemPrompt).toBe(first.systemPrompt);
    expect(retried.config).toEqual(first.config);
  } finally { f.db.close(); rmSync(root, { recursive: true, force: true }); }
});
