import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { TreeIdentityReport } from '@rawdesk/contracts/tree';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/darwin/process-identity';
import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../../', import.meta.url));
const fixture = new URL('../../../../../fixtures/upgrades/stage-2.mjs', import.meta.url);

it('keeps the company-office round, private reply, consumed approval and posted charge through writer handoff and rollback', { timeout: 60_000 }, async () => {
  const { verifyOfficeFixture } = await import(fixture.href);
  const temp = await mkdtemp(join(tmpdir(), 'rawdesk-office-compat-'));
  try {
    const office = await verifyOfficeFixture(root, temp);
    expect(office).toMatchObject({ role: 'ceo', chargedMicros: 20, writerEpoch: 4 });
    expect(office.watermark).toBeGreaterThan(0);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

it.skipIf(process.platform !== 'darwin')('releases the simulated vendor when its proxy dies before cleanup', { timeout: 60_000 }, async () => {
  const { createOfficeCompany, withOfficeTree } = await import(fixture.href);
  const temp = await mkdtemp(join(tmpdir(), 'rd36-exit-'));
  try {
    await mkdir(join(temp, 'bin'));
    execFileSync('/usr/bin/xcrun', ['clang', join(root, 'packages/process-platform/native/macos/process-identity.c'),
      '-lproc', '-o', join(temp, 'bin/process-identity')]);
    const sample = createOfficeCompany(root, temp, { deviceId: 'fixture-mac', instanceId: 'fixture' });
    const report: TreeIdentityReport = await withOfficeTree(root, temp, sample, async (identity: TreeIdentityReport) => {
      process.kill(identity.proxy.pid, 'SIGKILL');
      return identity;
    });
    expect(report.agent).toBeDefined();
    const processes = await readProcessSnapshot(temp);
    for (const original of [report.proxy, report.agent!]) {
      const live = processes.get(original.pid);
      expect(live && sameProcess(live, original)).toBeFalsy();
    }
  } finally { await rm(temp, { recursive: true, force: true }); }
});
