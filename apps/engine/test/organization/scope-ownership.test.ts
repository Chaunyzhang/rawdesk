import { randomUUID } from 'node:crypto';
import { assignmentHandlers } from '@rawdesk/command-runtime/assignment-commands';
import { execute } from '@rawdesk/command-runtime/execute';
import type { CreateWorldRequest, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { getValidator as base } from '@rawdesk/contracts/base/validate';
import { getValidator as owner } from '@rawdesk/contracts/owner/validate';
import { getValidator as round } from '@rawdesk/contracts/round/validate';
import { getValidator as work } from '@rawdesk/contracts/work/validate';
import { companyLikeApplySteps, companyLikeIds } from '@rawdesk/organization/fixtures/company-like';
import { BUILTIN_RAW_ROLE_ID, worldAddressFor } from '@rawdesk/organization/world';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it, onTestFinished } from 'vitest';
import { readWorldView } from '../../src/runtime/world-views.js';
import { sessionReadContext, worldReaders } from '../../src/runtime/readers.js';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { mailHandlers } from '../../src/server.js';

function setupOwnershipWorld() {
  const instance = { deviceId: 'test', instanceId: 'ownership-unit' };
  const workspace = { ownerDeviceId: instance.deviceId, rootId: 'office', relativePath: '.' };
  const caller = { source: instance, principal: 'owner' as const, subjectId: 'owner', sourceGeneration: 1 };
  const create: CreateWorldRequest = {
    method: 'organization.create', protocolMajor: 1, commandId: 'create', target: instance, params: { workspace },
  };
  const world = worldAddressFor(create, caller);
  const role = { ...world, roleId: BUILTIN_RAW_ROLE_ID };
  const applyRequestId = 'ownership-org';
  const defaultNodeId = companyLikeIds(world.worldId, applyRequestId).nodeId;
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  onTestFinished(() => db.close());

  const writer = worldTransactions(db, world);
  const mail = mailHandlers(world);
  expect(execute(writer, create, caller, mail(create.method)).status).toBe('applied');
  expect(execute(writer, {
    method: 'organization.apply', protocolMajor: 1, commandId: 'apply', target: world,
    params: { requestId: applyRequestId, steps: companyLikeApplySteps() },
  }, caller, mail('organization.apply')).status).toBe('applied');
  const unused = () => { throw new Error('Unexpected assignment service call'); };
  const dispatch = assignmentHandlers({ settingsFor: unused, sessions: { revoke: unused }, artifacts: { registered: unused } });
  const stmt = db.prepare('SELECT version, value_json FROM current_rows WHERE domain=? AND id=?');
  const reader = {
    world,
    readRow(ref: { domain: string; id: string }) {
      const row = stmt.get(ref.domain, ref.id) as { version: number; value_json: string } | undefined;
      return row && { version: Number(row.version), value: JSON.parse(String(row.value_json)) as Record<string, unknown> };
    },
  };
  const counts = () => db.prepare(`SELECT commit_sequence, (SELECT count(*) FROM current_rows) AS rows,
    (SELECT count(*) FROM command_receipts) AS receipts, (SELECT count(*) FROM events) AS events,
    (SELECT count(*) FROM outbox) AS outbox FROM world_state`).get();
  const request = (method: string, params: Record<string, unknown>): WireCommandEnvelope => ({
    method, protocolMajor: 1, commandId: randomUUID(), target: method === 'assignments.dispatch' ? role : world, params,
  });
  const read = async (cmd: WireCommandEnvelope) => {
    if (cmd.method !== 'budget.read') return readWorldView(db, reader, { request: cmd, caller, trustedOwner: true });
    const budgetReader = worldReaders({ instance, launch: 'unit' } as never, { localOwner: () => true } as never, {} as never)['budget.read']!;
    const snap = snapshotReader(db);
    const ctx = { ...sessionReadContext(world, async q => snap(q)), caller };
    for await (const value of budgetReader(cmd, ctx)) return value;
  };

  return { db, world, role, workspace, caller, writer, mail, dispatch, defaultNodeId, counts, request, read };
}

it('rejects foreign-scope commands and queries without writing state', async () => {
  const { world, role, workspace, caller, writer, mail, dispatch, counts, request, read } = setupOwnershipWorld();
  const before = counts();
  const letter = { messageId: 'letter', conversationId: 'desk', recipients: [role], body: 'hello' };
  const offer = { messageId: 'offer', conversationId: 'assignment', body: 'draft', workspace };
  const foreign = { scope: 'node', worldId: 'other-world', scopeId: 'other-node' };

  for (const [cmd, handler, validate] of [
    [request('conversation.send', { ...letter, workspace, ...foreign }), mail('conversation.send'), base()],
    [request('assignments.dispatch', { ...offer, ...foreign }), dispatch['assignments.dispatch'], work()],
  ] as const) {
    expect(validate(cmd)).toBe(true);
    expect(execute(writer, cmd, caller, handler)).toMatchObject({
      status: 'failed', error: { code: 'INVALID_ARGUMENT', correlationId: cmd.commandId },
    });
  }
  for (const [method, validate] of [['budget.read', round()], ['inbox.list', owner()]] as const) {
    const cmd = request(method, foreign);
    expect(validate(cmd)).toBe(true);
    await expect(read(cmd)).rejects.toMatchObject({
      error: expect.objectContaining({ code: 'INVALID_ARGUMENT', correlationId: cmd.commandId }),
    });
  }
  expect(counts()).toEqual(before);

  const worldScope = { scope: 'world', worldId: world.worldId };
  for (const [cmd, handler] of [
    [request('conversation.send', { ...letter, ...worldScope }), mail('conversation.send')],
    [request('assignments.dispatch', { ...offer, ...worldScope }), dispatch['assignments.dispatch']],
  ] as const) {
    expect(execute(writer, { ...cmd, expectedVersion: 10 }, caller, handler)).toMatchObject({
      status: 'failed', error: { code: 'WRITE_CONFLICT', correlationId: cmd.commandId, location: 'expectedVersion' },
    });
  }
});

it('accepts world, node, and default seat requests across mail, dispatch, budget, and inbox views', async () => {
  const { world, role, workspace, caller, writer, mail, dispatch, defaultNodeId, request, read } = setupOwnershipWorld();
  const letter = { messageId: 'letter', conversationId: 'desk', recipients: [role], body: 'hello' };
  const offer = { messageId: 'offer', conversationId: 'assignment', body: 'draft', workspace };

  for (const fields of [
    { scope: 'world', worldId: world.worldId },
    { scope: 'node', worldId: world.worldId, scopeId: defaultNodeId },
  ] as const) {
    const send = request('conversation.send', { ...letter, messageId: randomUUID(), workspace, ...fields });
    const assign = request('assignments.dispatch', { ...offer, messageId: randomUUID(), ...fields });
    expect(base()(send)).toBe(true);
    expect(work()(assign)).toBe(true);
    expect(execute(writer, send, caller, mail('conversation.send'))).toMatchObject({ status: 'received' });
    expect(execute(writer, assign, caller, dispatch['assignments.dispatch'])).toMatchObject({
      status: 'applied', result: { assignment: fields },
    });
    const budget = await read(request('budget.read', fields));
    if (fields.scope === 'world') expect(budget).not.toHaveProperty('node');
    else expect(budget).toMatchObject({ node: { scope: { kind: 'node', scopeId: defaultNodeId } } });
    expect(await read(request('inbox.list', fields))).toMatchObject({ items: [] });
  }

  expect(execute(writer, request('conversation.send', { ...letter, workspace }), caller, mail('conversation.send')).status).toBe('received');
  expect(execute(writer, request('assignments.dispatch', offer), caller, dispatch['assignments.dispatch'])).toMatchObject({
    status: 'applied', result: { assignment: { scope: 'world', worldId: world.worldId } },
  });
});
