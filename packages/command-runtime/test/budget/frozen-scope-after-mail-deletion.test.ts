import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import type { CommandEnvelope, Message, RecipientReceipt, WorldAddress } from '@rawdesk/contracts/base';
import { ledgerId, readLedger } from '@rawdesk/budget/limits';
import { priceCatalog } from '@rawdesk/budget/prices';
import { queuedDelivery, recordDelivery } from '@rawdesk/conversations/delivery';
import { assignOccupant } from '@rawdesk/occupancy/attempt';
import { registerAccount } from '@rawdesk/occupancy/accounts';
import { worldAddressFor } from '@rawdesk/organization/world';
import { createBudgetPort } from '../../src/admit-round.js';
import { assignmentHandlers } from '../../src/assignment-commands.js';
import { execute } from '../../src/execute.js';
import { organizationHandlers } from '../../src/organization-commands.js';
import { accountingReadDomains } from '../../src/pricing-commands.js';
import { priceTableRef } from '../../src/pricing-ports.js';
import type { AuthenticatedCaller, TransactionPort, WriteTransaction } from '../../src/ports.js';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const engineRequire = createRequire(new URL('../../../../apps/engine/package.json', import.meta.url));
const { openWorldDatabase, watermark } = engineRequire('@rawdesk/sqlite-store/world-db') as {
  openWorldDatabase: (opts: { path: string; world: WorldAddress; testSkipFullfsync?: true }) => DatabaseSync;
  watermark: (db: DatabaseSync) => number;
};
const { worldTransactions } = engineRequire('@rawdesk/sqlite-store/writer') as {
  worldTransactions: (db: DatabaseSync, world: WorldAddress) => TransactionPort;
};
const { mailHandlers } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/mail-routes.js')) as {
  mailHandlers: (world: WorldAddress) => (method: string) => Parameters<typeof execute>[3];
};
const { worldReaders } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/readers.js')) as {
  worldReaders: (options: unknown, control: unknown, finalReaders: unknown) => Record<string, (wire: unknown, ctx: unknown) => AsyncIterableIterator<Record<string, unknown>>>;
};
const { letterCompletion } = engineRequire(join(repoRoot, 'apps/engine/target/src/runtime/final-collection.js')) as {
  letterCompletion: (db: DatabaseSync, world: WorldAddress) => {
    queued: () => boolean;
    complete: (writer: TransactionPort, caller: AuthenticatedCaller) => {
      commitSequence: number;
      completed: { messageId: string; deletedRows: number }[];
    };
  };
};

it('preserves frozen node billing, assignment order and worktree across cross-node role move, real mail deletion, and node archive', async () => {
  const source = { deviceId: 'mac', instanceId: 'frozen-scope' };
  const caller: AuthenticatedCaller = { source, principal: 'owner', subjectId: 'owner', sourceGeneration: 1 };
  const office = { ownerDeviceId: source.deviceId, rootId: 'office', relativePath: '.' };
  const rootA = { ownerDeviceId: source.deviceId, rootId: 'root-a', relativePath: '.' };
  const rootB = { ownerDeviceId: source.deviceId, rootId: 'root-b', relativePath: '.' };
  const createWorldCmd: CommandEnvelope<'organization.create'> = {
    protocolMajor: 1, commandId: 'create-world', method: 'organization.create', target: source,
    params: { workspace: office },
  };
  const world = worldAddressFor(createWorldCmd, caller);
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  try {
    const org = organizationHandlers();
    const writer = worldTransactions(db, world);
    expect(execute(writer, createWorldCmd, caller, org['organization.create']).status).toBe('applied');
    const mail = mailHandlers(world);
    const nodeA = { scope: 'node' as const, worldId: world.worldId, scopeId: 'nodeA' };
    const nodeB = { scope: 'node' as const, worldId: world.worldId, scopeId: 'nodeB' };
    const editor = { ...world, roleId: 'editor-1' };

    for (const [cmdId, params] of [
      ['n-a', { kind: 'node', id: 'nodeA', displayName: 'NodeA', carriesBudget: true, carriesCredentials: true, executionScope: nodeA }],
      ['n-b', { kind: 'node', id: 'nodeB', displayName: 'NodeB', carriesBudget: true, carriesCredentials: true, executionScope: nodeB }],
      ['r-ed', { kind: 'role', id: editor.roleId, displayName: 'Editor1', executionScope: nodeA }],
    ] as const) {
      expect(execute(writer, {
        protocolMajor: 1, commandId: cmdId, method: 'organization.create', target: world, expectedVersion: 0, params: { ...params },
      }, caller, mail('organization.create')).status).toBe('applied');
    }
    for (const [cmdId, id, ws] of [['n-a-roots', 'nodeA', rootA], ['n-b-roots', 'nodeB', rootB]] as const) {
      expect(execute(writer, {
        protocolMajor: 1, commandId: cmdId, method: 'organization.update', target: world, expectedVersion: 1,
        params: { subject: { kind: 'node', id }, changes: { roots: { preferredRoot: ws, roots: [{ kind: 'folder', workspace: ws }] } } },
      }, caller, mail('organization.update')).status).toBe('applied');
    }

    const budget = createBudgetPort();
    const commitTx = (id: string, fn: (tx: WriteTransaction) => void) => writer.commit(
      { protocolMajor: 1, method: 'fixture.' + id, commandId: id, target: world, params: {} }, caller, tx => {
        fn(tx);
        return { status: 'applied', commandId: id, commitSequence: tx.commitSequence, result: {} };
      });

    commitTx('seed-a', tx => {
      const reg = registerAccount(tx, { execution: source, driverId: 'codex', configRef: 'c1', authMode: 'apiKey' });
      tx.apply(reg.changes);
      const table = {
        vendor: 'codex', currency: 'USD', version: 'v1', sourceRef: 'src', effectiveFromMs: 0, tokensPerUnit: 1_000_000,
        models: [{ model: 'm1', rates: { input: 45, output: 0, cacheRead: 0, cacheCreation: 0 } }],
      };
      const tRef = priceTableRef(table);
      const cRef = priceCatalog('codex', 'USD');
      tx.apply({
        rows: [
          { ref: tRef, expectedVersion: 0, next: { version: 1, value: table } },
          { ref: cRef, expectedVersion: 0, next: { version: 1, value: { tableIds: [tRef.id] } } },
        ],
      });
      tx.apply(assignOccupant(tx, editor, {
        execution: source, ...nodeA, accountRef: reg.result.accountRef, accountConfigVersion: '1',
        accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', relationVersion: 1,
        grantVersion: 0, ruleVersion: 0, sessionId: 'sess-a',
      }, 0));
    });

    const assign = assignmentHandlers({
      sessions: { revoke: () => { throw new Error('unused'); } },
      artifacts: { registered: () => undefined },
      settingsFor: () => ({
        execution: source, accountRef: 'acc-1', accountConfigVersion: '1', accountWindowIds: [], model: 'm1',
        driverVersion: '1', settingsVersion: '1', relationVersion: 1, grantVersion: 0, ruleVersion: 0,
      }),
    });
    const dispatched = execute(writer, {
      protocolMajor: 1, commandId: 'offer-a', method: 'assignments.dispatch', target: { ...world, roleId: 'raw' },
      params: { ...nodeA, offeredTo: editor, conversationId: 'offer-chat', messageId: 'm-offer', body: 'Do A', workspace: rootA },
    }, caller, assign['assignments.dispatch']);
    expect(dispatched.status).toBe('applied');
    if (!('result' in dispatched) || !dispatched.result) throw Error('expected dispatch result');
    const assignmentId = (dispatched.result.assignment as { assignmentId: string }).assignmentId;
    const roundA = { role: editor, occupancyGeneration: 1, sessionId: 'sess-a', roundId: 'r-a', attemptId: 'att-a' };
    let consumptionIdA = '';

    commitTx('tree-and-consume-a', tx => {
      tx.apply({ rows: [{ ref: { domain: 'workspaces.worktree', id: 'wt-a' }, expectedVersion: 0, next: { version: 1, value: {
        worktreeId: 'wt-a', assignmentId, worker: editor, state: 'active', version: 1, baseCommit: '1'.repeat(40),
        holder: world, repository: { workspace: rootA, volumeId: 'v', fileId: 'f' }, checkout: { workspace: rootA, volumeId: 'v', fileId: 'f2' },
      } } }] });
      const regAcc = String((tx.readRow({ domain: 'occupancy.current', id: editor.roleId })!.value as { accountRef: string }).accountRef);
      const binding = {
        round: roundA, ...nodeA, relationVersion: 1, execution: source, accountRef: regAcc, accountConfigVersion: '1',
        accountWindowIds: [], model: 'm1', driverVersion: '1', settingsVersion: '1', ruleVersion: 0, grantVersion: 0,
      };
      const res = budget.reserve(tx, {
        binding, intentId: 'int-a', currency: 'USD', estimatedMicros: 30, windows: [],
        basis: { kind: 'estimated', sourceRef: 'e', observedAtMs: 1 },
      });
      if (!res.admitted) throw Error('expected int-a admitted');
      consumptionIdA = res.permit.consumptionId;
      tx.apply(res.changes);
      tx.apply(budget.consumePermit(tx, res.permit));
      const offerMsg = tx.readRow({ domain: 'conversations.message', id: 'm-offer' })!.value as Message;
      const deliveryRef = { domain: 'conversations.delivery', id: JSON.stringify(['m-offer', editor.roleId]) };
      const deliveryRow = tx.readRow(deliveryRef)!;
      tx.apply({
        rows: [{
          ref: deliveryRef,
          expectedVersion: deliveryRow.version,
          next: { version: deliveryRow.version + 1, value: { ...(deliveryRow.value as RecipientReceipt), status: 'consumed', commitSequence: tx.commitSequence } },
        }],
      });
      tx.apply(recordDelivery(tx, { ...queuedDelivery(offerMsg, editor), state: 'consumed', round: roundA, evidenceRef: 'open/att-a' }));
    });

    // Move editor across nodes: nodeA -> nodeB
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'move-ed', method: 'organization.update', target: world, expectedVersion: 1,
      params: { subject: { kind: 'role', id: editor.roleId }, changes: { executionScope: nodeB } },
    }, caller, mail('organization.update')).status).toBe('applied');

    // Delete m-offer through the real letterCompletion production flow (not raw SQL DELETE)
    const letters = letterCompletion(db, world);
    expect(letters.queued()).toBe(true);
    expect(letters.complete(writer, caller).completed.map(c => c.messageId)).toEqual(['m-offer']);
    expect(db.prepare("SELECT count(*) AS n FROM current_rows WHERE domain IN ('conversations.message','conversations.delivery')").get())
      .toEqual({ n: 0 });
    expect(db.prepare('SELECT message_id FROM memory_message_completions WHERE message_id=?').get('m-offer'))
      .toEqual({ message_id: 'm-offer' });

    // Settlement AND late usage correction after real mail deletion & cross-node move still post to frozen nodeA + world, never nodeB
    commitTx('clear-chk', tx => {
      tx.apply(budget.settle(tx, consumptionIdA, {
        kind: 'driver.terminal', state: 'completed', sourceRef: 'term-a',
        header: { protocolMajor: 1, sender: source, receiver: source, engineLaunchId: 'e', connectionGeneration: 1, requestId: 'q1' },
        target: { round: roundA, vendorSessionId: 'v1', vendorConnectionGeneration: 1 },
        reading: { consumptionId: consumptionIdA, sourceId: 'term-a', model: 'm1', tokens: { input: 1_000_000, output: 0 },
          basis: { kind: 'reported', sourceRef: 'term-a', observedAtMs: 2 } },
      }));
      expect(readLedger(tx, { kind: 'node', scopeId: 'nodeA', currency: 'USD' }).value).toMatchObject({ used: 45, reserved: 0, correction: 0 });
      expect(readLedger(tx, { kind: 'world', scopeId: world.worldId, currency: 'USD' }).value).toMatchObject({ used: 45, reserved: 0, correction: 0 });
      tx.apply(budget.correct(tx, {
        consumptionId: consumptionIdA, sourceId: 'term-a', model: 'm1', tokens: { input: 2_000_000, output: 0 },
        basis: { kind: 'reported', sourceRef: 'late-amend', observedAtMs: 9 },
      }));
      expect(readLedger(tx, { kind: 'node', scopeId: 'nodeA', currency: 'USD' }).value).toMatchObject({ used: 90, reserved: 0, correction: 45 });
      expect(readLedger(tx, { kind: 'world', scopeId: world.worldId, currency: 'USD' }).value).toMatchObject({ used: 90, reserved: 0, correction: 45 });
      expect(tx.readRow({ domain: 'budget.ledger', id: ledgerId({ kind: 'node', scopeId: 'nodeB', currency: 'USD' }) })).toBeUndefined();
      expect(tx.readRow({ domain: 'assignments.assignment', id: assignmentId })?.value).toMatchObject({ ...nodeA, workspace: rootA });
      expect(tx.readRow({ domain: 'workspaces.worktree', id: 'wt-a' })?.value).toMatchObject({ assignmentId, checkout: { workspace: rootA } });
    });

    // Archiving nodeA still preserves nodeA historical budget readings through worldReaders()['budget.read']
    expect(execute(writer, {
      protocolMajor: 1, commandId: 'arch-a', method: 'organization.archive', target: world, expectedVersion: 2,
      params: { subject: { kind: 'node', id: 'nodeA' } },
    }, caller, mail('organization.archive')).status).toBe('applied');
    const readers = worldReaders({}, { localOwner: () => true }, { finalReader: () => { throw new Error('unused'); } });
    const params = { scope: 'node' as const, worldId: world.worldId, scopeId: 'nodeA' };
    const ctx = {
      caller,
      signal: new AbortController().signal,
      world: () => ({
        changed: new AbortController().signal,
        read: async () => {
          const domains = [...accountingReadDomains(params), 'organization.world', 'organization.node'];
          const rows = db.prepare(`SELECT domain, id, version, value_json FROM current_rows WHERE domain IN (${domains.map(() => '?').join(',')})`)
            .all(...domains).map(r => ({
              ref: { domain: String(r.domain), id: String(r.id) },
              row: { version: Number(r.version), value: JSON.parse(String(r.value_json)) },
            }));
          return { watermark: watermark(db), rows };
        },
      }),
    };
    let budgetRead: Record<string, unknown> | undefined;
    for await (const page of readers['budget.read']!({
      protocolMajor: 1, commandId: randomUUID(), method: 'budget.read', target: world, params,
    }, ctx)) {
      budgetRead = page;
    }
    expect(budgetRead).toMatchObject({
      world: { used: 90, reserved: 0, correction: 45 },
      node: { scope: { kind: 'node', scopeId: 'nodeA', currency: 'USD' }, used: 90, reserved: 0, correction: 45 },
    });
  } finally {
    db.close();
  }
});
