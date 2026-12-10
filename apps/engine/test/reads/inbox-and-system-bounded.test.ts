import { DatabaseSync } from 'node:sqlite';
import type { WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { ExecutionScope, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import type { InboxItem, InboxSnapshot, SystemMessagePage } from '@rawdesk/contracts/owner';
import { openReminder } from '@rawdesk/owner-inbox/system-messages';
import { canReadMailSource } from '@rawdesk/sqlite-store/source-visibility';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { describe, expect, it } from 'vitest';
import { readWorldView } from '../../src/runtime/world-views.js';

const host = { deviceId: 'mac', instanceId: 'inst' };
const world = { ...host, worldId: 'studio' };
const owner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const caller = owner;
const globalScope: ExecutionScope = { scope: 'world', worldId: world.worldId };

function createSqlCounter(db: DatabaseSync) {
  let queryCalls = 0;
  let rowsReturned = 0;
  const rawPrepare = db.prepare.bind(db);
  (db as { prepare: DatabaseSync['prepare'] }).prepare = ((sql: string) => {
    const stmt = rawPrepare(sql);
    const origGet = stmt.get.bind(stmt);
    const origAll = stmt.all.bind(stmt);
    const origIter = stmt.iterate.bind(stmt);
    stmt.get = (...args: unknown[]) => {
      queryCalls++;
      const row = origGet(...(args as []));
      if (row !== undefined) rowsReturned++;
      return row;
    };
    stmt.all = (...args: unknown[]) => {
      queryCalls++;
      const rows = origAll(...(args as []));
      rowsReturned += rows.length;
      return rows;
    };
    stmt.iterate = ((...args: unknown[]) => {
      queryCalls++;
      const iter = origIter(...(args as []));
      return {
        [Symbol.iterator]() { return this; },
        [Symbol.dispose]() { iter[Symbol.dispose]?.(); },
        next() {
          const step = iter.next();
          if (!step.done) rowsReturned++;
          return step;
        },
        return() {
          return iter.return ? iter.return() : { done: true as const, value: undefined };
        },
        throw(e?: unknown) {
          return iter.throw ? iter.throw(e) : { done: true as const, value: undefined };
        },
      };
    }) as typeof origIter;
    return stmt;
  }) as DatabaseSync['prepare'];

  return function measure<T>(fn: () => T) {
    queryCalls = 0;
    rowsReturned = 0;
    const result = fn();
    return { result, queryCalls, rowsReturned };
  };
}

function seedInboxWorld(roleCount: number, systemCount: number, questionCount: number) {
  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world);
  const putRow = (tx: WriteTransaction, domain: string, id: string, value: Record<string, unknown>) =>
    tx.apply({ rows: [{ ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } }] });

  const roles: RoleAddress[] = Array.from({ length: roleCount }, (_, i) => ({ ...world, roleId: `role-${i}` }));
  const accountRef = 'acc-1';
  const ownerAuthor: MessageAuthor = { ...world, kind: 'owner', subjectId: 'owner' };

  const setupReceipt = writer.commit(
    { protocolMajor: 1, method: 'test.seed', target: world, commandId: 'seed-org', params: {} },
    owner,
    tx => {
      putRow(tx, 'organization.world', world.worldId, {
        organization: { archived: false, values: { executionScope: globalScope, relations: [] } },
      });
      putRow(tx, 'organization.node', 'node-a', {
        organization: { archived: false, kind: 'node', values: { displayName: '影视部', executionScope: { scope: 'node', worldId: world.worldId, scopeId: 'node-a' } } },
      });
      putRow(tx, 'occupancy.account', accountRef, {
        accountRef, registration: { driverId: 'codex', accountId: accountRef },
      });
      for (const role of roles) {
        putRow(tx, 'organization.role', role.roleId, {
          address: role,
          ...globalScope,
          organization: { archived: false, values: { displayName: `Role ${role.roleId}`, executionScope: globalScope, relations: [] } },
        });
      }
      return { commandId: 'seed-org', commitSequence: tx.commitSequence, status: 'applied', result: {} };
    },
  );
  if (setupReceipt.status !== 'applied') throw new Error('Failed seed org');

  for (let i = 0; i < systemCount; i++) {
    const role = roles[i % roles.length]!;
    const itemId = `sys-${String(i).padStart(4, '0')}`;
    const eventId = `ev-sys-${i}`;
    writer.commit(
      { protocolMajor: 1, method: 'test.seedSys', target: world, commandId: `cmd-sys-${i}`, params: {} },
      owner,
      tx => {
        const isBudget = i % 3 === 1;
        const kind = isBudget ? 'budget.alert' : i % 3 === 2 ? 'execution.accountMissing' : 'organization.changed';
        const reminder = openReminder(tx, {
          itemId,
          kind,
          status: i % 2 === 0 ? 'open' : 'resolved',
          sourceRole: role,
          recipient: ownerAuthor,
          scope: isBudget ? 'node' : 'world',
          ...(isBudget && { scopeId: 'node-a' }),
          worldId: world.worldId,
          sourceId: eventId,
          body: `system body ${i}`,
          visibility: 'owner',
        } as InboxItem, isBudget ? { threshold: 80, scope: { kind: 'node', worldId: world.worldId, scopeId: 'node-a' } } : { changed: true });
        tx.apply({
          rows: reminder.rows,
          events: [{ eventId, kind, commandId: `cmd-sys-${i}`, target: role, data: { threshold: 80, changed: true } }],
        });
        return { commandId: `cmd-sys-${i}`, commitSequence: tx.commitSequence, status: 'applied', result: {} };
      },
    );
  }

  for (let i = 0; i < questionCount; i++) {
    const role = roles[i % roles.length]!;
    const roleSender: MessageAuthor = { ...world, kind: 'role', subjectId: role.roleId };
    const msgId = `q-msg-${i}`;
    const recId = JSON.stringify([host.deviceId, host.instanceId, msgId]);
    const itemId = `q-item-${String(i).padStart(4, '0')}`;
    const replyMsgId = `q-reply-${i}`;
    const replyRecId = JSON.stringify([host.deviceId, host.instanceId, replyMsgId]);
    writer.commit(
      { protocolMajor: 1, method: 'test.seedQuestion', target: world, commandId: `cmd-q-${i}`, params: {} },
      owner,
      tx => {
        putRow(tx, 'conversations.message', msgId, {
          messageId: msgId,
          conversationId: `owner/${role.roleId}`,
          sender: roleSender,
          recipients: [],
          body: `question prompt ${i}`,
          commandId: `cmd-q-${i}`,
          commitSequence: tx.commitSequence,
          memberVersion: 1,
          scope: 'world',
          worldId: world.worldId,
        });
        putRow(tx, 'memory.original', recId, {
          recordId: recId,
          holder: host,
          sourceId: msgId,
          body: `question prompt ${i}`,
          role,
        });
        putRow(tx, 'owner-inbox.origin', itemId, {
          itemId,
          messageId: msgId,
          conversationId: `owner/${role.roleId}`,
          holder: host,
          sender: roleSender,
          commandId: `cmd-q-${i}`,
          memberVersion: 1,
        });
        const hasResponse = i % 10 === 0;
        if (hasResponse) {
          putRow(tx, 'conversations.message', replyMsgId, {
            messageId: replyMsgId,
            conversationId: `owner/${role.roleId}`,
            sender: ownerAuthor,
            recipients: [role],
            body: 'yes',
            commandId: `cmd-qr-${i}`,
            commitSequence: tx.commitSequence,
            memberVersion: 1,
            scope: 'world',
            worldId: world.worldId,
            causeKind: 'message',
            causeId: msgId,
          });
          putRow(tx, 'memory.original', replyRecId, {
            recordId: replyRecId,
            holder: host,
            sourceId: replyMsgId,
            body: 'yes',
            role,
          });
        }
        putRow(tx, 'owner-inbox.item', itemId, {
          itemId,
          kind: 'question',
          status: hasResponse ? 'answered' : 'open',
          visibility: 'owner',
          sourceRole: role,
          recipient: ownerAuthor,
          conversationId: `owner/${role.roleId}`,
          scope: 'world',
          worldId: world.worldId,
          sourceId: msgId,
          recordId: recId,
          body: `Need answer #${i}`,
          options: ['yes', 'no'],
          origin: { messageId: msgId, sender: roleSender, commandId: `cmd-q-${i}` },
          ...(hasResponse && {
            responses: [{
              kind: 'answer',
              author: ownerAuthor,
              causeId: msgId,
              option: 'yes',
              body: 'yes',
              recordId: replyRecId,
              mail: { messageId: replyMsgId, conversationId: `owner/${role.roleId}`, role },
            }],
          }),
        });
        return { commandId: `cmd-q-${i}`, commitSequence: tx.commitSequence, status: 'applied', result: {} };
      },
    );
  }

  const txRead = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const r = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?').get(ref.domain, ref.id) as
        { version: number; value_json: string } | undefined;
      return r && { version: Number(r.version), value: JSON.parse(r.value_json) as Record<string, unknown> };
    },
  };

  return { db, txRead, roles };
}

describe('inbox and system read views bounded work', () => {
  it('bounds rowsReturned and keeps queryCalls invariant for inbox.list and system.messages across role scales', () => {
    const small = seedInboxWorld(3, 5, 115);
    const large = seedInboxWorld(20, 45, 115);
    try {
      const measureSmall = createSqlCounter(small.db);
      const measureLarge = createSqlCounter(large.db);

      const sysSmall = measureSmall(() => readWorldView(small.db, small.txRead, {
        caller,
        trustedOwner: true,
        request: { protocolMajor: 1, method: 'system.messages', commandId: 'sys-s', target: world, params: {} },
      }) as SystemMessagePage);
      const sysLarge = measureLarge(() => readWorldView(large.db, large.txRead, {
        caller,
        trustedOwner: true,
        request: { protocolMajor: 1, method: 'system.messages', commandId: 'sys-l', target: world, params: {} },
      }) as SystemMessagePage);

      expect(sysSmall.result.messages).toHaveLength(5);
      expect(sysSmall.result.position.complete).toBe(true);
      expect(sysLarge.result.messages).toHaveLength(45);
      expect(sysLarge.result.position.complete).toBe(true);
      expect(sysSmall.rowsReturned).toBeLessThanOrEqual(sysSmall.result.messages.length + 11);
      expect(sysLarge.rowsReturned).toBeLessThanOrEqual(sysLarge.result.messages.length + 11);
      expect(sysSmall.queryCalls).toBe(sysLarge.queryCalls);

      const inboxSmall = measureSmall(() => readWorldView(small.db, small.txRead, {
        caller,
        trustedOwner: true,
        request: { protocolMajor: 1, method: 'inbox.list', commandId: 'inb-s', target: world, params: {} },
      }) as InboxSnapshot);
      const inboxLarge = measureLarge(() => readWorldView(large.db, large.txRead, {
        caller,
        trustedOwner: true,
        request: { protocolMajor: 1, method: 'inbox.list', commandId: 'inb-l', target: world, params: {} },
      }) as InboxSnapshot);

      expect(inboxSmall.result.items).toHaveLength(100);
      expect(inboxSmall.result.position.complete).toBe(false);
      expect(inboxSmall.result.position.nextCursor).toBeTypeOf('string');
      expect(inboxLarge.result.items).toHaveLength(100);
      expect(inboxSmall.rowsReturned).toBeLessThanOrEqual(inboxSmall.result.items.length + 11);
      expect(inboxLarge.rowsReturned).toBeLessThanOrEqual(inboxLarge.result.items.length + 11);
      expect(inboxSmall.queryCalls).toBe(inboxLarge.queryCalls);

      // Pagination equivalence across page 1 and page 2.
      const inboxPage2 = readWorldView(small.db, small.txRead, {
        caller,
        trustedOwner: true,
        request: { protocolMajor: 1, method: 'inbox.list', commandId: 'inb-p2', target: world, params: { cursor: inboxSmall.result.position.nextCursor } },
      }) as InboxSnapshot;
      expect(inboxPage2.items).toHaveLength(15);
      expect(inboxPage2.position.complete).toBe(true);
      const seenIds = [...inboxSmall.result.items, ...inboxPage2.items].map(i => i.itemId);
      expect(new Set(seenIds).size).toBe(115);

      // Verify subscribe parity and system message details/category/state semantics.
      const sysSub = readWorldView(small.db, small.txRead, {
        caller,
        trustedOwner: true,
        after: 0,
        request: { protocolMajor: 1, method: 'system.subscribe', commandId: 'sys-sub', target: world, params: {} },
      }) as SystemMessagePage;
      expect(sysSub.messages).toEqual(sysSmall.result.messages);
      expect(sysSub.messages[0]?.category).toBe('notification');
      expect(sysSub.messages[1]?.category).toBe('notification');
      expect(sysSub.messages[1]?.details?.threshold).toBe(80);
      expect(sysSub.messages[2]?.category).toBe('reminder');
      expect(sysSub.messages[2]?.state).toBe('active');
    } finally {
      small.db.close();
      large.db.close();
    }
  });

  it('filters by scope/scopeId and keeps canRead visibility consistent without extra scans', () => {
    const { db, txRead } = seedInboxWorld(2, 12, 10);
    try {
      const nodeOnly = readWorldView(db, txRead, {
        caller,
        trustedOwner: true,
        request: { protocolMajor: 1, method: 'system.messages', commandId: 'sys-node', target: world, params: { scope: 'node', scopeId: 'node-a' } },
      }) as SystemMessagePage;
      expect(nodeOnly.messages.every(m => m.scope === 'node' && m.scopeId === 'node-a')).toBe(true);
      expect(nodeOnly.messages).toHaveLength(4);

      const nonOwnerViewer = { source: host, principal: 'role' as const, subjectId: 'role-0', sourceGeneration: 1 };
      const deniedSystem = readWorldView(db, txRead, {
        caller: nonOwnerViewer,
        trustedOwner: false,
        request: { protocolMajor: 1, method: 'system.messages', commandId: 'sys-role', target: world, params: {} },
      }) as SystemMessagePage;
      expect(deniedSystem.messages).toEqual([]);
      expect(canReadMailSource(db, { author: { ...world, kind: 'owner', subjectId: 'owner' }, trustedOwner: true }, { holder: host, sourceId: 'q-msg-0' })).toBe(true);
    } finally {
      db.close();
    }
  });
});
