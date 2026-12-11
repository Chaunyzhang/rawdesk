import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, expect, it, vi } from 'vitest';
import { prepareBaseline, type BaselinePreparation } from '@rawdesk/sqlite-store/backup/snapshot';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { world } from '../letter.js';

it.each([true, false])('reads the copied ticket with the optional copy observer enabled=%s', async observed => {
  const root = await mkdtemp(join(tmpdir(), 'pressure-baseline-'));
  const database = { world, path: join(root, 'source.sqlite') };
  const updateId = 'copy-window';
  const consumptionId = 'consumed-ticket';
  const ticket = JSON.stringify({ updateId, world, consumption: { consumptionId } });
  const phases: string[] = [];
  const inspected = new Error('copy inspected');
  try {
    const db = openWorldDatabase(database);
    try {
      db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES ('runtime.updateTicket',?,1,?,0)")
        .run(consumptionId, ticket);
    } finally { db.close(); }
    const options: BaselinePreparation = {
      database, instanceRoot: root, engineLaunchId: 'pressure-test',
      ...(observed && { onDatabaseCopy(phase) { phases.push(phase); } }),
      write: async request => {
        phases.push(request.operation);
        return { state: request.operation === 'claim' ? 'claimed' : 'released' };
      },
      configurationFile: async () => { throw new Error('no configuration in this snapshot'); },
      pinReferences: async (_files, directory) => {
        phases.push('inspect');
        const copy = new DatabaseSync(join(directory, 'world.sqlite'), { readOnly: true });
        try {
          expect(copy.prepare("SELECT value_json FROM current_rows WHERE domain='runtime.updateTicket' AND id=?").get(consumptionId)?.value_json)
            .toBe(ticket);
        } finally { copy.close(); }
        throw inspected;
      },
      updater: { signBaseline: async () => { throw new Error('unexpected signing'); } },
    };
    await expect(prepareBaseline(options, updateId)).rejects.toBe(inspected);
    expect(phases).toEqual(observed ? ['claim', 'started', 'completed', 'inspect', 'release'] : ['claim', 'inspect', 'release']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

afterEach(() => { vi.restoreAllMocks(); });

it('keeps synchronous=FULL and DELETE journal mode when only testSkipFullfsync is set', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pressure-fullsync-'));
  const path = join(root, 'source.sqlite');
  const updateId = 'u-fullsync';
  const db = openWorldDatabase({ world, path, testSkipFullfsync: true });
  try {
    db.prepare("INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES ('runtime.updateTicket',?,1,?,0)")
      .run('ticket-1', JSON.stringify({ updateId, world, consumption: { consumptionId: 'ticket-1' } }));
  } finally { db.close(); }
  const sqls: string[] = [];
  const origExec = DatabaseSync.prototype.exec;
  const spy = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
    sqls.push(sql);
    return origExec.call(this, sql);
  });
  const stopped = new Error('after-standalone-pragma');
  try {
    await expect(prepareBaseline({
      database: { world, path, testSkipFullfsync: true },
      instanceRoot: root,
      engineLaunchId: 'pressure-test',
      write: async () => ({ state: 'claimed' }),
      configurationFile: async () => { throw new Error('unused'); },
      pinReferences: async () => { throw stopped; },
      updater: { signBaseline: async () => { throw new Error('unused'); } },
    }, updateId)).rejects.toBe(stopped);
    const standaloneSqls = sqls.filter(s => s.includes('PRAGMA journal_mode='));
    expect(standaloneSqls).toEqual(['PRAGMA synchronous=FULL; PRAGMA fullfsync=OFF; PRAGMA journal_mode=DELETE']);
  } finally {
    spy.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
