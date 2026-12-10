import { DatabaseSync } from 'node:sqlite';
import type { ExecutionScope, MessageAuthor, RoleAddress } from '@rawdesk/contracts/base';
import type { RoundRef } from '@rawdesk/contracts/round';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { describe, expect, it } from 'vitest';
import { readActivityUpdates, readRoleActivity } from '../../src/role-activity.js';

const host = { deviceId: 'mac', instanceId: 'inst' };
const world = { ...host, worldId: 'studio' };
const owner = { source: host, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
const viewer = { author: { ...world, kind: 'owner' as const, subjectId: 'owner' }, trustedOwner: true };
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

function seedActivityWorld(roleCount: number, eventCountForCeo: number) {
  const db = openWorldDatabase({ path: ':memory:', world });
  const writer = worldTransactions(db, world);
  const putRow = (tx: { apply: (c: { rows: { ref: { domain: string; id: string }; expectedVersion: number; next: { version: number; value: Record<string, unknown> } }[] }) => void },
    domain: string, id: string, value: Record<string, unknown>) =>
    tx.apply({ rows: [{ ref: { domain, id }, expectedVersion: 0, next: { version: 1, value } }] });

  const roles: RoleAddress[] = Array.from({ length: roleCount }, (_, i) => ({ ...world, roleId: i === 0 ? 'ceo' : `role-${i}` }));
  const ceo = roles[0]!;
  const ceoAuthor: MessageAuthor = { ...world, kind: 'role', subjectId: ceo.roleId };

  writer.commit({ protocolMajor: 1, method: 'test.seedOrg', target: world, commandId: 'seed-org', params: {} }, owner, tx => {
    putRow(tx, 'organization.world', world.worldId, {
      organization: { archived: false, values: { executionScope: globalScope, relations: [] } },
    });
    tx.apply({
      rows: roles.flatMap((role, idx) => {
        const round: RoundRef = { role, sessionId: `s-${idx}`, occupancyGeneration: 1, attemptId: `att-${idx}`, roundId: `r-${idx}` };
        const rows: { ref: { domain: string; id: string }; expectedVersion: number; next: { version: number; value: Record<string, unknown> } }[] = [
          { ref: { domain: 'organization.role', id: role.roleId }, expectedVersion: 0, next: { version: 1, value: {
            address: role, ...globalScope,
            organization: { archived: false, values: { displayName: role.roleId, executionScope: globalScope, relations: [] } },
          } } },
          { ref: { domain: 'occupancy.current', id: role.roleId }, expectedVersion: 0, next: { version: 1, value: {
            role, sessionId: `s-${idx}`, occupancyGeneration: 1, attemptId: `att-${idx}`, execution: host,
          } } },
          { ref: { domain: 'occupancy.attempt', id: `att-${idx}` }, expectedVersion: 0, next: { version: 1, value: {
            binding: { round, execution: host, accountRef: `acc-${idx % 2}` }, state: 'inRound',
          } } },
          { ref: { domain: 'execution.openInput', id: `att-${idx}` }, expectedVersion: 0, next: { version: 1, value: {
            attemptId: `att-${idx}`, vendorRequestId: `vr-${idx}`,
          } } },
        ];
        if (idx % 2 === 1) {
          rows.push({ ref: { domain: 'occupancy.accountBinding', id: JSON.stringify([role.roleId, 'world', null]) }, expectedVersion: 0, next: { version: 1, value: {
            role, selection: { accountRef: `acc-${idx % 2}` },
          } } });
        }
        return rows;
      }),
      events: roles.map(role => ({ eventId: `ev-role-${role.roleId}`, kind: 'role.created', target: role, commandId: `cmd-rc-${role.roleId}`, data: {} })),
    });
    return { commandId: 'seed-org', commitSequence: tx.commitSequence, status: 'applied', result: {} };
  });

  // Seed assignments, deliveries, memory.original records, and activity events.
  for (let i = 0; i < eventCountForCeo; i++) {
    const role = roles[i % roles.length]!;
    const msgId = `act-m-${i}`;
    const assnId = `assn-${i}`;
    const delivId = `deliv-${i}`;
    const delivRec = JSON.stringify([host.deviceId, host.instanceId, delivId]);
    writer.commit({ protocolMajor: 1, method: 'test.seedAct', target: world, commandId: `cmd-act-${i}`, params: {} }, owner, tx => {
      tx.noteMemoryContext?.(msgId, { occurredAtMs: 1000 + i });
      putRow(tx, 'conversations.message', msgId, {
        messageId: msgId,
        conversationId: `owner/${ceo.roleId}`,
        sender: ceoAuthor,
        recipients: [ceo],
        body: `act message ${i}`,
        commandId: `cmd-act-${i}`,
        commitSequence: tx.commitSequence,
        memberVersion: 1,
        scope: 'world',
        worldId: world.worldId,
      });
      putRow(tx, 'memory.original', delivRec, { recordId: delivRec, holder: host, sourceId: delivId, role: ceo, body: `deliver ${i}` });
      const assignment = {
        assignmentId: assnId,
        offeredTo: ceo,
        origin: { role: ceo, conversationId: `owner/${ceo.roleId}`, messageId: msgId, holder: host, commandId: `cmd-act-${i}` },
        title: `Task ${i}`,
        body: `Body ${i}`,
        commitSequence: tx.commitSequence,
      };
      const delivery = {
        deliveryId: delivId,
        assignmentId: assnId,
        sender: { role: ceo },
        mail: { role: ceo, conversationId: `owner/${ceo.roleId}`, messageId: msgId },
        commitSequence: tx.commitSequence,
      };
      tx.apply({
        rows: [
          { ref: { domain: 'assignments.assignment', id: assnId }, expectedVersion: 0, next: { version: 1, value: assignment } },
          { ref: { domain: 'assignments.delivery', id: delivId }, expectedVersion: 0, next: { version: 1, value: delivery } },
        ],
        events: [
          { eventId: `ev-msg-${i}`, kind: 'conversation.posted', target: ceo, commandId: `cmd-act-${i}`, data: { messageId: msgId } },
          { eventId: `ev-assn-${i}`, kind: 'assignment.offered', target: ceo, commandId: `cmd-act-${i}`, data: { assignmentId: assnId } },
          ...(i % 2 === 0 && role.roleId !== ceo.roleId
            ? [{ eventId: `ev-peer-${i}`, kind: 'assignment.offered', target: role, commandId: `cmd-act-${i}`, data: { assignmentId: assnId } }]
            : []),
        ],
      });
      return { commandId: `cmd-act-${i}`, commitSequence: tx.commitSequence, status: 'applied', result: {} };
    });
  }

  return { db, ceo };
}

describe('role activity read and subscribe bounded work', () => {
  it('bounds rowsReturned and keeps queryCalls invariant across role scales for scoped, world, and catchup queries', () => {
    const small = seedActivityWorld(3, 60);
    const large = seedActivityWorld(20, 60);
    try {
      const mSmall = createSqlCounter(small.db);
      const mLarge = createSqlCounter(large.db);

      const ceoSmall = mSmall(() => readRoleActivity(small.db, viewer, { scope: { world, roleId: small.ceo.roleId }, snapshotId: 'ac-1', connectionGeneration: 1 }));
      const ceoLarge = mLarge(() => readRoleActivity(large.db, viewer, { scope: { world, roleId: large.ceo.roleId }, snapshotId: 'ac-2', connectionGeneration: 1 }));
      expect(ceoSmall.result.roles).toHaveLength(1);
      expect(ceoSmall.result.events).toHaveLength(100);
      expect(ceoSmall.result.position.nextCursor).toBeTypeOf('string');
      expect(ceoSmall.rowsReturned).toBeLessThanOrEqual(ceoSmall.result.events.length + 1 + 46);
      expect(ceoLarge.rowsReturned).toBeLessThanOrEqual(ceoLarge.result.events.length + 1 + 46);
      expect(ceoSmall.queryCalls).toBe(ceoLarge.queryCalls);

      // Ensure workRecordId links remain intact on deliveries.
      const ceoWorkDeliveries = ceoSmall.result.roles[0]?.work.flatMap(w => w.deliveries) ?? [];
      expect(ceoWorkDeliveries.length).toBeGreaterThan(0);
      expect(ceoWorkDeliveries.every(d => typeof d.source.recordId === 'string')).toBe(true);

      const worldSmall = mSmall(() => readRoleActivity(small.db, viewer, { scope: { world }, snapshotId: 'aw-1', connectionGeneration: 1 }));
      const worldLarge = mLarge(() => readRoleActivity(large.db, viewer, { scope: { world }, snapshotId: 'aw-2', connectionGeneration: 1 }));
      expect(worldSmall.result.roles).toHaveLength(3);
      expect(worldLarge.result.roles).toHaveLength(20);
      expect(worldSmall.rowsReturned).toBeLessThanOrEqual(worldSmall.result.events.length + worldSmall.result.roles.length + 46);
      expect(worldLarge.rowsReturned).toBeLessThanOrEqual(worldLarge.result.events.length + worldLarge.result.roles.length + 46);
      expect(worldSmall.queryCalls).toBe(worldLarge.queryCalls);

      const catchupSmall = mSmall(() => readActivityUpdates(small.db, viewer, {
        scope: { world }, snapshotId: 'cu-1', connectionGeneration: 1, after: { commitSequence: 0, atCommitEnd: true },
      }));
      const catchupLarge = mLarge(() => readActivityUpdates(large.db, viewer, {
        scope: { world }, snapshotId: 'cu-2', connectionGeneration: 1, after: { commitSequence: 0, atCommitEnd: true },
      }));
      expect(catchupSmall.result.events).toHaveLength(100);
      expect(catchupSmall.result.caughtUp).toBe(false);
      expect(catchupSmall.rowsReturned).toBeLessThanOrEqual(catchupSmall.result.events.length + 46);
      expect(catchupLarge.rowsReturned).toBeLessThanOrEqual(catchupLarge.result.events.length + 46);
      expect(catchupSmall.queryCalls).toBe(catchupLarge.queryCalls);

      // Pagination completeness.
      const ceoCursor = ceoSmall.result.position.nextCursor;
      expect(ceoCursor).toBeTypeOf('string');
      const page2 = readRoleActivity(small.db, viewer, {
        scope: { world, roleId: small.ceo.roleId }, snapshotId: 'ac-p2', connectionGeneration: 1, ...(ceoCursor !== undefined && { cursor: ceoCursor }),
      });
      expect(page2.events.length).toBeGreaterThan(0);
    } finally {
      small.db.close();
      large.db.close();
    }
  });
});
