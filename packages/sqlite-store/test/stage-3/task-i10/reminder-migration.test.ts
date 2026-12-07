import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const migrations = new URL('../../../migrations/', import.meta.url);
const migrate = (db: DatabaseSync, name: string) => db.exec(readFileSync(new URL(name, migrations), 'utf8'));
function migrateThrough14(db: DatabaseSync) {
  for (const name of readdirSync(migrations).filter(name => name < '015-').sort()) migrate(db, name);
}

it('upgrades existing full-budget notices and closes the outstanding one when a limit is removed', () => {
  const db = new DatabaseSync(':memory:');
  try {
    migrateThrough14(db);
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
    migrate(db, '015-system-messages.sql');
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

it.each([
  { cycle: [], expected: 'resolved' }, { cycle: [0], expected: 'resolved' }, { cycle: [1], expected: 'open' },
])('migrates a full account window at cycle one with saved cycle $cycle', ({ cycle, expected }) => {
  const db = new DatabaseSync(':memory:');
  try {
    migrateThrough14(db);
    const scope = { kind: 'accountWindow', scopeId: 'account', windowId: 'week', currency: 'BPS' };
    const ledger = JSON.stringify(['accountWindow', 'account', 'week']);
    const id = JSON.stringify(['budget.threshold', ledger, 1, ...cycle, 100]);
    const row = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,1)');
    row.run('budget.limit', ledger, JSON.stringify({ scope, limit: 10000 }));
    row.run('budget.ledger', ledger, JSON.stringify({ scope, used: 10000, reserved: 0, limitVersion: 1, windowCycle: 1 }));
    row.run('owner-inbox.item', id, JSON.stringify({ itemId: id, kind: 'budget.alert', status: 'open' }));
    db.prepare('INSERT INTO events(event_id,commit_sequence,event_json) VALUES(?,1,?)')
      .run(id, JSON.stringify({ kind: 'budget.threshold', data: { scope, threshold: 100 } }));
    migrate(db, '015-system-messages.sql');
    expect(db.prepare("SELECT value_json ->> '$.status' AS status FROM current_rows WHERE domain='owner-inbox.item' AND id=?")
      .get(id)?.status).toBe(expected);
  } finally { db.close(); }
});

it.each(['insert', 'update'])('clears only the recovered account’s old attempt reminders on status %s', change => {
  const db = new DatabaseSync(':memory:');
  try {
    migrateThrough14(db);
    const row = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,1)');
    const login = 'execution.ACCOUNT_LOGIN_REQUIRED', quota = 'execution.ACCOUNT_QUOTA_EXHAUSTED';
    for (const [attempt, account, kind] of [['first', 'A', login], ['second', 'A', quota], ['third', 'B', login]] as const) {
      row.run('occupancy.attempt', attempt, JSON.stringify({ binding: { accountRef: account, round: { attemptId: attempt } } }));
      const id = JSON.stringify([kind, attempt]);
      row.run('owner-inbox.item', id, JSON.stringify({ itemId: id, kind, status: 'open' }));
    }
    if (change === 'update') row.run('occupancy.accountStatus', 'A', JSON.stringify({ state: 'loginRequired' }));
    migrate(db, '015-system-messages.sql');
    const reminders = db.prepare("SELECT value_json ->> '$.status' AS status, version, commit_sequence AS seq FROM current_rows WHERE domain='owner-inbox.item' AND id=?");
    expect(reminders.get(JSON.stringify([login, 'first']))?.status).toBe('open');
    db.prepare(`INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES('occupancy.accountStatus','A',1,?,2)
      ON CONFLICT(domain,id) DO UPDATE SET version=version+1,value_json=excluded.value_json,commit_sequence=excluded.commit_sequence`)
      .run(JSON.stringify({ state: 'available' }));
    expect(reminders.get(JSON.stringify([login, 'first']))).toEqual({ status: 'resolved', version: 2, seq: 2 });
    expect(reminders.get(JSON.stringify([quota, 'second']))).toEqual({ status: 'resolved', version: 2, seq: 2 });
    expect(reminders.get(JSON.stringify([login, 'third']))).toEqual({ status: 'open', version: 1, seq: 1 });
  } finally { db.close(); }
});
