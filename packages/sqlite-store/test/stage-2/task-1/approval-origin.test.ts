import { expect, it } from 'vitest';
import { openWorldDatabase, worldSchemaVersion } from '@rawdesk/sqlite-store/world-db';

const instance = { deviceId: 'mac', instanceId: 'dev' };
const world = { ...instance, worldId: 'studio' };
const role = { ...world, roleId: 'editor' };
const worldScope = { scope: 'world', worldId: world.worldId };
const legacy = { businessId: 'books' };
const business = { scope: 'business', worldId: world.worldId, ...legacy };
const nodeScope = { scope: 'node', worldId: world.worldId, scopeId: 'books' };

it('binds an approval to the original scope, action, item, role and conversation', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    expect(db.prepare('PRAGMA user_version').get()?.user_version).toBe(worldSchemaVersion);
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

    const read = db.prepare("SELECT value_json FROM current_rows WHERE domain='approvals.approval' AND id=?");
    const created = record(worldScope, worldScope);
    expect(JSON.parse(String(read.get(created)?.value_json)).itemId).toBe('item-1');
    for (const [actionScope, itemScope] of [[nodeScope, nodeScope]] as const) {
      expect(read.get(record(actionScope, itemScope))).toBeDefined();
    }
    const refuses = 'approval does not match original action and inbox item';
    for (const [actionScope, itemScope] of [[legacy, legacy], [business, business], [legacy, business], [business, legacy],
      [{}, {}], [worldScope, {}], [{}, worldScope], [worldScope, nodeScope], [nodeScope, worldScope], [legacy, worldScope],
      [nodeScope, { ...nodeScope, scopeId: 'other' }], [nodeScope, { ...nodeScope, businessId: 'books' }],
      [worldScope, { ...worldScope, scopeId: 'books' }], [{ ...worldScope, scopeId: 'books' }, worldScope],
      [worldScope, { ...worldScope, businessId: null }], [{ ...worldScope, businessId: 'books' }, worldScope],
      [worldScope, { ...worldScope, worldId: 'other' }]] as const) {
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
