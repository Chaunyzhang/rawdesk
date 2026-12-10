import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { serveFinalReader } from '../../src/runtime/final-reader.js';

const world = { deviceId: 'mac', instanceId: 'dev', worldId: 'studio' };

// The final reader looks up a closed handoff by its ID. Its statement is captured as the reader prepares it,
// and SQLite's plan must search the action index instead of scanning every command receipt.
it('finds a closed handoff receipt through the action index', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rd-g18-index-'));
  try {
    const path = join(dir, 'world.sqlite');
    openWorldDatabase({ path, world, testSkipFullfsync: true }).close();
    const statements: string[] = [], opened = new Set<DatabaseSync>();
    const prepare = DatabaseSync.prototype.prepare;
    const spy = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      opened.add(this);
      statements.push(sql);
      return prepare.call(this, sql);
    });
    // Outside a worker thread the reader stops after preparing its statements.
    try { expect(() => serveFinalReader({ path, world })).toThrow('World worker entry requires a dedicated thread'); }
    finally { spy.mockRestore(); for (const db of opened) db.close(); }
    const lookup = statements.filter(sql => sql.includes('FROM command_receipts') && sql.includes("'$.actionId'"));
    expect(lookup).toHaveLength(1);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + lookup[0]).all('studio', 'handoff', 'studio', 'mac', 'dev', 'editor');
      expect(plan.map(step => step.detail)).toEqual([expect.stringMatching(/^SEARCH command_receipts USING INDEX command_receipt_action \(world_id=\? AND <expr>=\?\)$/)]);
    } finally { db.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
