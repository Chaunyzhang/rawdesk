import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { incompleteWorldInstall, verifyWorld, worldSchemaVersion } from '../../../src/world-db.js';
import { openRuntimeDatabase } from '../../../src/writer-epoch.js';
import { world } from '../../task-2/letter.js';

it('rediscovers only published schemas and retries an interrupted first creation', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-first-install-'));
  try {
    const options = { path: join(dir, 'world.sqlite'), world };
    const interrupted = new DatabaseSync(options.path);
    interrupted.exec('PRAGMA journal_mode=WAL; BEGIN IMMEDIATE; CREATE TABLE unpublished(id)');
    interrupted.close();
    expect(incompleteWorldInstall(options.path)).toBe(true);
    expect(() => openRuntimeDatabase(options)).toThrow();
    const installed = openRuntimeDatabase(options, { initializeEmpty: true });
    try {
      verifyWorld(installed, world);
      expect(installed.prepare('PRAGMA user_version').get()?.user_version).toBe(worldSchemaVersion);
      expect(installed.prepare("SELECT name FROM sqlite_schema WHERE name='unpublished'").get()).toBeUndefined();
      expect(incompleteWorldInstall(options.path)).toBe(false);
    } finally { installed.close(); }
    expect(() => openRuntimeDatabase({ ...options, world: { ...world, worldId: 'different' } },
      { initializeEmpty: true })).toThrow('address mismatch');
    const foreign = new DatabaseSync(join(dir, 'existing.sqlite'));
    foreign.exec('CREATE TABLE existing(id)');
    foreign.close();
    expect(() => openRuntimeDatabase({ ...options, path: join(dir, 'existing.sqlite') }, { initializeEmpty: true })).toThrow();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
