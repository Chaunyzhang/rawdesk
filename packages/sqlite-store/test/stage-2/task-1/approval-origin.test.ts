import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const instance = { deviceId: 'mac', instanceId: 'dev' };
const world = { ...instance, worldId: 'studio' };
const role = { ...world, roleId: 'editor' };
const worldScope = { scope: 'world', worldId: world.worldId };
const legacy = { businessId: 'books' };
const business = { scope: 'business', worldId: world.worldId, ...legacy };

it('binds an approval to the original scope, action, item, role and conversation after 005', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const migrate = (file: string) => db.exec(readFileSync(new URL('../../../migrations/' + file, import.meta.url), 'utf8'));
    for (const file of ['001-world.sql', '002-round.sql', '003-work.sql', '004-update.sql', '005-mail-read.sql']) migrate(file);
    db.prepare('INSERT INTO world_state(singleton, device_id, instance_id, world_id) VALUES (1, ?, ?, ?)')
      .run(instance.deviceId, instance.instanceId, world.worldId);
    const insert = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES (?,?,1,?,1)');
    let sequence = 0;
    function record(actionScope: object, itemScope: object, itemChange: object = {}, approvalChange: object = {}) {
      const id = String(++sequence);
      const actionId = 'action-' + id, itemId = 'item-' + id, approvalId = 'approval-' + id;
      const mailbox = { role, messageId: 'letter-' + id, conversationId: 'owner/editor' };
      const binding = { actionId, execution: instance, mailbox, ...actionScope,
        request: { kind: 'session', connectionId: 'session', requestId: id } };
      insert.run('approvals.action', actionId, JSON.stringify({ binding }));
      insert.run('owner-inbox.item', itemId, JSON.stringify({ itemId, kind: 'approval', sourceId: actionId,
        conversationId: mailbox.conversationId, sourceRole: role, ...itemScope, ...itemChange }));
      insert.run('approvals.approval', approvalId, JSON.stringify({ approvalId, actionId, itemId, state: 'pending', ...approvalChange }));
      return approvalId;
    }

    const old = record(legacy, legacy);
    migrate('006-organization.sql');
    const read = db.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.approval' AND id=?");
    expect(read.get(old)).toBeDefined();
    expect(db.prepare('SELECT minimum_engine_version FROM world_state').get()?.minimum_engine_version).toBe(1);
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(6);

    const created = record(worldScope, worldScope);
    expect(JSON.parse(String(read.get(created)?.value_json)).itemId).toBe('item-2');
    for (const [actionScope, itemScope] of [[legacy, legacy], [business, business], [legacy, business], [business, legacy]] as const) {
      expect(read.get(record(actionScope, itemScope))).toBeDefined();
    }
    const refuses = 'approval does not match original action and inbox item';
    for (const [actionScope, itemScope] of [[{}, {}], [worldScope, {}], [{}, worldScope], [worldScope, business], [legacy, worldScope],
      [business, { ...business, businessId: 'other' }], [worldScope, { ...worldScope, businessId: null }],
      [{ ...worldScope, businessId: 'books' }, worldScope], [worldScope, { ...worldScope, worldId: 'other' }]] as const) {
      expect(() => record(actionScope, itemScope)).toThrow(refuses);
    }
    for (const mismatch of [{ sourceRole: { ...role, roleId: 'other' } }, { conversationId: 'elsewhere' }, { sourceId: 'other' }]) {
      expect(() => record(worldScope, worldScope, mismatch)).toThrow(refuses);
    }
    for (const mismatch of [{ actionId: 'missing' }, { itemId: 'missing' }]) {
      expect(() => record(worldScope, worldScope, {}, mismatch)).toThrow(refuses);
    }
  } finally {
    db.close();
  }
});
