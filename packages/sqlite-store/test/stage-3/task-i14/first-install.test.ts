import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { incompleteCompanyInstall, verifyCompany } from '../../../src/company-db.js';
import { openRuntimeDatabase } from '../../../src/writer-epoch.js';
import { company } from '../../task-2/letter.js';

it('rediscovers only published schemas and retries an interrupted first creation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-first-install-'));
  try {
    const options = { path: join(dir, 'company.sqlite'), company };
    const interrupted = new DatabaseSync(options.path);
    interrupted.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; CREATE TABLE unpublished(id)');
    interrupted.close();
    expect(incompleteCompanyInstall(options.path)).toBe(true);
    expect(() => openRuntimeDatabase(options)).toThrow();
    const installed = openRuntimeDatabase(options, { initializeEmpty: true });
    try {
      verifyCompany(installed, company);
      expect(installed.prepare('PRAGMA user_version').get()?.user_version).toBeGreaterThanOrEqual(14);
      expect(installed.prepare("SELECT name FROM sqlite_schema WHERE name='unpublished'").get()).toBeUndefined();
      expect(incompleteCompanyInstall(options.path)).toBe(false);
    } finally { installed.close(); }
    expect(() => openRuntimeDatabase({ ...options, company: { ...company, companyId: 'different' } },
      { initializeEmpty: true })).toThrow('address mismatch');
    const foreign = new DatabaseSync(join(dir, 'existing.sqlite'));
    foreign.exec('CREATE TABLE existing(id)');
    foreign.close();
    expect(() => openRuntimeDatabase({ ...options, path: join(dir, 'existing.sqlite') }, { initializeEmpty: true })).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
