import type { InstanceAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { operations } from '@rawdesk/contracts/devices/operations';
import { getValidator } from '@rawdesk/contracts/devices/validate';
import type { SessionToken, WorkspaceLocation } from '@rawdesk/contracts/work';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { worldTransactions } from '@rawdesk/sqlite-store/writer';
import { expect, it } from 'vitest';
import { createSessionTools } from '../../../src/mcp/server.js';
import { cliWire } from '../../../src/runtime/readers.js';

const a = { deviceId: 'a', instanceId: 'source' }, b = { deviceId: 'b', instanceId: 'target' };
const root = (holder: InstanceAddress): WorkspaceLocation => ({ holder, rootId: 'docs', relativePath: '.' });
it('preserves the remote holder for H-26 and keeps the Git graph and unrelated commands behind their existing guards', async () => {
  const world = { ...a, worldId: 'studio' };
  const request = (method: string, params: Record<string, unknown>): WireCommandEnvelope =>
    ({ commandId: 'call', method, target: b, protocolMajor: 1, params });
  const find = request('workspaces.find', { under: root(b), match: 'name', query: 'draft' });
  const outer = { ...find, method: 'session.query', target: world, params: { secret: 'test', command: find } };
  expect(cliWire(outer)).toBe(true);
  const graph = request('workspaces.gitGraph', root(b));
  expect(cliWire({ ...outer, params: { ...outer.params, command: graph } })).toBe(false);
  const session = { role: { ...world, roleId: 'editor' }, execution: a, occupancyGeneration: 1 } as SessionToken;
  const tools = createSessionTools([{ operations, getValidator }], new Map([
    [find.method, async (wire, caller) => [wire.target, caller.session.role.worldId]],
    [graph.method, async () => { throw new Error('owner-only'); }],
  ]));
  expect(await tools.call(find, session)).toEqual([b, 'studio']);
  await expect(tools.call(graph, session)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });

  const db = openWorldDatabase({ path: ':memory:', world });
  try {
    const writer = worldTransactions(db, world);
    const proposed = request('workspaces.transfer', {});
    const actor = { principal: 'owner' as const, subjectId: 'owner', source: a, sourceGeneration: 1 };
    const apply = () => ({ commandId: 'call', status: 'applied' as const, result: {}, commitSequence: 1 });
    expect(writer.commit(proposed, actor, apply)).toMatchObject({ status: 'applied' });
    expect(writer.commit({ ...proposed, target: { ...b, worldId: 'wrong' } }, actor, apply))
      .toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
    expect(writer.commit({ ...proposed, method: 'conversation.send' }, actor, apply))
      .toMatchObject({ error: { code: 'INSTANCE_MISMATCH' } });
  } finally { db.close(); }
});
