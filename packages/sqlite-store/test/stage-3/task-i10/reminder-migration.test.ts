import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const migrations = new URL('../../../migrations/', import.meta.url);

it('upgrades existing full-budget notices and closes the outstanding one when a limit is removed', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const migrate = (name: string) => db.exec(readFileSync(new URL(name, migrations), 'utf8'));
    for (const name of readdirSync(migrations).filter(name => name < '015-').sort()) migrate(name);
    const row = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)');
    const event = db.prepare('INSERT INTO events(event_id,commit_sequence,event_json) VALUES(?,?,?)');
    const scope = { kind: 'company' as const, scopeId: 'company', currency: 'USD' };
    const ledger = JSON.stringify(['company','company',null]);
    const full = (version: number) => JSON.stringify(['budget.threshold', ledger, version, 100]);
    const role = { companyId: 'company', deviceId: 'd', instanceId: 'i', roleId: 'pm' };
    for (const version of [1, 2]) {
      const id = full(version);
      event.run(id, version, JSON.stringify({ eventId: id, kind: 'budget.threshold', target: role, data: { scope, threshold: 100 } }));
      row.run('owner-inbox.item', id, JSON.stringify({ itemId: id, kind: 'budget.alert', sourceRole: role, sourceId: id,
        conversationId: 'owner/pm', visibility: 'business', businessId: 'business', body: '公司的预算已用满。', status: 'open' }), version);
    }
    row.run('budget.ledger', ledger, JSON.stringify({ scope, used: 100, reserved: 0, limitVersion: 2 }), 2);
    row.run('budget.limit', ledger, JSON.stringify({ scope, limit: 100 }), 2);
    migrate('015-system-messages.sql');
    const get = db.prepare("SELECT value_json ->> '$.status' AS status FROM current_rows WHERE domain='owner-inbox.item' AND id=?");
    const status = (version: number) => get.get(full(version))?.status;
    expect(status(1)).toBe('resolved');
    expect(status(2)).toBe('open');
    // Publish the unlimited cap and its ledger revision just as an owner settings transaction does.
    db.exec('BEGIN');
    db.prepare("UPDATE current_rows SET value_json=json_remove(value_json,'$.limit'),version=version+1,commit_sequence=3 WHERE domain='budget.limit' AND id=?").run(ledger);
    db.prepare("UPDATE current_rows SET value_json=json_set(value_json,'$.limitVersion',3),version=version+1,commit_sequence=3 WHERE domain='budget.ledger' AND id=?").run(ledger);
    db.exec('COMMIT');
    expect(status(2)).toBe('resolved');
  } finally { db.close(); }
});
