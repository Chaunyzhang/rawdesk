import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('keeps the company-office round, private reply, consumed approval and posted charge through writer handoff and rollback', async () => {
  const root = fileURLToPath(new URL('../../../../../', import.meta.url));
  const fixture = new URL('../../../../../fixtures/upgrades/stage-2.mjs', import.meta.url);
  const { verifyOfficeFixture } = await import(fixture.href);
  const temp = await mkdtemp(join(tmpdir(), 'rawdesk-office-compat-'));
  try {
    const office = await verifyOfficeFixture(root, temp);
    expect(office).toMatchObject({ role: 'ceo', chargedMicros: 20, writerEpoch: 4 });
    expect(office.watermark).toBeGreaterThan(0);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
