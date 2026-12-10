import { expect, it } from 'vitest';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';

const instance = { deviceId: 'mac', instanceId: 'dev' };
const world = { ...instance, worldId: 'studio' };
const role = { ...world, roleId: 'editor' };
const worldScope = { scope: 'world', worldId: world.worldId };
const nodeScope = { scope: 'node', worldId: world.worldId, scopeId: 'books' };

it('binds an approval to the original scope, action, item, role, conversation and owner evidence', () => {
  const db = openWorldDatabase({ path: ':memory:', world });
  try {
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
    for (const [actionScope, itemScope] of [
      [{}, {}], [worldScope, {}], [{}, worldScope], [worldScope, nodeScope], [nodeScope, worldScope],
      [nodeScope, { ...nodeScope, scopeId: 'other' }],
      [worldScope, { ...worldScope, scopeId: 'books' }], [{ ...worldScope, scopeId: 'books' }, worldScope],
      [worldScope, { ...worldScope, worldId: 'other' }]] as const) {
      expect(() => record(actionScope, itemScope)).toThrow(refuses);
    }
    for (const mismatch of [{ sourceRole: { ...role, roleId: 'other' } }, { conversationId: 'elsewhere' }, { sourceId: 'other' }]) {
      expect(() => record(worldScope, worldScope, mismatch)).toThrow(refuses);
    }
    for (const mismatch of [{ actionId: 'missing' }, { itemId: 'missing' }]) {
      expect(() => record(worldScope, worldScope, {}, mismatch)).toThrow(refuses);
    }
    // Same session/vendor request + toolCallId enforces work_session_action / work_vendor_action uniqueness, and mismatched owner decisions are rejected.
    expect(() => insert.run('approvals.action', 'dup-session', JSON.stringify({
      binding: { actionId: 'dup-session', execution: instance, mailbox: { role, messageId: 'letter-1', conversationId: 'owner/editor' },
        ...worldScope, request: { kind: 'session', connectionId: 'session', requestId: '1' } },
    }))).toThrow(/work_session_action/);
    const round = { role, occupancyGeneration: 1, sessionId: 'vs-1', roundId: 'r-1', attemptId: 'att-1' };
    const target = { round, vendorSessionId: 'vs-1', vendorConnectionGeneration: 1 };
    const originalAction = { sourceId: 'src-1', commandId: 'cmd-1', holder: instance, round,
      settingsVersion: 'v1', originalRef: 'ref-1', causeId: 'cause-1', ...worldScope };
    expect(() => insert.run('approvals.action', 'dup-vendor-1', JSON.stringify({
      binding: { actionId: 'dup-vendor-1', execution: instance, originalAction, mailbox: { role, messageId: 'letter-1', conversationId: 'owner/editor' },
        ...worldScope, request: { kind: 'vendor', target, vendorRequestId: 'vr-1', toolCallId: 'tc-1' } },
    }))).not.toThrow();
    expect(() => insert.run('approvals.action', 'dup-vendor-2', JSON.stringify({
      binding: { actionId: 'dup-vendor-2', execution: instance, originalAction, mailbox: { role, messageId: 'letter-1', conversationId: 'owner/editor' },
        ...worldScope, request: { kind: 'vendor', target, vendorRequestId: 'vr-1', toolCallId: 'tc-2' } },
    }))).toThrow(/work_vendor_action/);

    insert.run('owner.challenge', 'chg-limit', JSON.stringify({
      challengeId: 'chg-limit', controlId: 'owner-ui', world, expiresAtMs: 1800,
      request: { targetId: 'budget.limit:node:books', targetVersion: 0, operation: 'budget.setLimit', operationDigest: 'a'.repeat(64) },
    }));
    insert.run('owner.decision', 'dec-limit', JSON.stringify({
      decisionId: 'dec-limit', challengeId: 'chg-limit', controlId: 'owner-ui', commandId: 'set-limit', decidedAtMs: 1000,
      targetId: 'budget.limit:node:books', targetVersion: 0, operation: 'budget.setLimit', operationDigest: 'a'.repeat(64),
    }));
    expect(() => insert.run('approvals.decision', 'dec-limit', JSON.stringify({
      approvalId: created, actionId: 'action-1', decisionId: 'dec-limit', outcome: 'approved',
    }))).toThrow('approval decision does not match owner evidence');
  } finally {
    db.close();
  }
});
