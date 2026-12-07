import { openWorldDatabase, worldSchemaVersion } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';

it('reads interrupt receipts through the current_rows primary key', () => {
  const world = { deviceId: 'mac', instanceId: 'dev', worldId: 'world' };
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(worldSchemaVersion);
    const indexes = () => db.prepare("PRAGMA index_list('current_rows')").all();
    const domain = 'occupancy.interrupt';
    const save = db.prepare('INSERT INTO current_rows VALUES (?, ?, 1, ?, 1)');
    const receipt = { commandId: 'cmd', round: { role: { ...world, roleId: 'seat' },
      attemptId: 'original', roundId: 'round', sessionId: 'session', occupancyGeneration: 1 }, cancelState: 'unconfirmed' };
    save.run(domain, receipt.round.attemptId, JSON.stringify(receipt));
    const sql = 'SELECT version, value_json FROM current_rows WHERE domain=? AND id=?';
    const primaryKey = indexes().find(index => index.origin === 'pk');
    expect(primaryKey).toBeDefined();
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(domain, 'original');
    expect(plan.map(row => row.detail).join()).toContain('USING INDEX ' + primaryKey!.name);
    expect(db.prepare(sql).get(domain, 'original')?.value_json).toBe(JSON.stringify(receipt));
    expect(db.prepare(sql).get(domain, 'absent')).toBeUndefined();
    const query = { protocolMajor: 1, commandId: 'lookup', method: 'occupancy.interruptStatus', target: receipt.round.role,
      params: { attemptId: receipt.round.attemptId } };
    const caller = { principal: 'owner', source: world, subjectId: 'owner', sourceGeneration: 1 } as const;
    const read = worldTransactions(db, world).commit(query, caller, tx => ({
      commandId: query.commandId, status: 'applied', commitSequence: tx.commitSequence,
      result: { receipt: tx.readRow({ domain, id: receipt.round.attemptId })?.value },
    }));
    expect(read).toMatchObject({ status: 'applied', result: { receipt } });
    const next = { ...receipt, round: { ...receipt.round, attemptId: 'after' } };
    save.run(domain, next.round.attemptId, JSON.stringify(next));
    expect(db.prepare(sql).get(domain, 'after')?.value_json).toBe(JSON.stringify(next));
  } finally { db.close(); }
});
