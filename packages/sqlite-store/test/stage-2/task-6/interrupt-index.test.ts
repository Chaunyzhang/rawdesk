import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { companyTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';

it('reads original and later interrupt receipts through the existing primary key before and after 008', () => {
  const db = new DatabaseSync(':memory:');
  const migrations = new URL('../../../migrations/', import.meta.url);
  try {
    for (const sql of readdirSync(migrations).filter(f => /^00[1-7]-/.test(f)).sort()) {
      db.exec(readFileSync(new URL(sql, migrations), 'utf8'));
    }
    db.exec("INSERT INTO company_state(singleton, device_id, instance_id, company_id) VALUES (1,'mac','dev','company')");
    const minimum = () => db.prepare('SELECT minimum_engine_version FROM company_state').get();
    const indexes = () => db.prepare("PRAGMA index_list('current_rows')").all();
    const originalMinimum = minimum();
    const originalIndexes = indexes();
    const domain = 'occupancy.interrupt';
    const save = db.prepare('INSERT INTO current_rows VALUES (?, ?, 1, ?, 1)');
    const receipt = { commandId: 'cmd', round: { role: { deviceId: 'mac', instanceId: 'dev', companyId: 'company', roleId: 'seat' },
      attemptId: 'original', roundId: 'round', sessionId: 'session', occupancyGeneration: 1 }, cancelState: 'unconfirmed' };
    save.run(domain, receipt.round.attemptId, JSON.stringify(receipt));
    const sql = 'SELECT version, value_json FROM current_rows WHERE domain=? AND id=?';
    function verifyRead() {
      const primaryKey = indexes().find(index => index.origin === 'pk');
      expect(primaryKey).toBeDefined();
      const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all(domain, 'original');
      expect(plan.map(row => row.detail).join()).toContain('USING INDEX ' + primaryKey!.name);
      expect(db.prepare(sql).get(domain, 'original')?.value_json).toBe(JSON.stringify(receipt));
      expect(db.prepare(sql).get(domain, 'absent')).toBeUndefined();
      const company = { deviceId: 'mac', instanceId: 'dev', companyId: 'company' };
      const query = { protocolMajor: 1, commandId: 'lookup', method: 'occupancy.interruptStatus', target: receipt.round.role,
        params: { attemptId: receipt.round.attemptId } };
      const caller = { principal: 'owner', source: company, subjectId: 'owner', sourceGeneration: 1 } as const;
      const read = companyTransactions(db, company).commit(query, caller, tx => ({
        commandId: query.commandId, status: 'applied', commitSequence: tx.commitSequence,
        result: { receipt: tx.readRow({ domain, id: receipt.round.attemptId })?.value },
      }));
      expect(read).toMatchObject({ status: 'applied', result: { receipt } });
    }
    verifyRead();
    db.exec(readFileSync(new URL('008-harness.sql', migrations), 'utf8'));
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(8);
    expect(indexes()).toEqual(originalIndexes);
    expect(minimum()).toEqual(originalMinimum);
    verifyRead();
    const next = { ...receipt, round: { ...receipt.round, attemptId: 'after' } };
    save.run(domain, next.round.attemptId, JSON.stringify(next));
    expect(db.prepare(sql).get(domain, 'after')?.value_json).toBe(JSON.stringify(next));
  } finally { db.close(); }
});
