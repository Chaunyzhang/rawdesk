import { expect, it, onTestFinished, vi } from 'vitest';
import type { GraphParams } from '@rawdesk/contracts/original';
import { originalRecord } from '@rawdesk/memory/originals';
import { explicitRelation } from '@rawdesk/memory/relations';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { readOriginalGraph } from '../../src/original-links.js';

const holder = { deviceId: 'mac', instanceId: 'desk' };
const target = { ...holder, worldId: 'studio' };

function fixture() {
  const db = openWorldDatabase({ world: target, path: ':memory:' });
  onTestFinished(() => db.close());
  db.exec('UPDATE world_state SET commit_sequence=1');
  const insert = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES (?,?,1,?,?)');
  const record = (n: number, commit = 1) => {
    const original = originalRecord({ holder, sourceId: 'm' + n, role: { ...target, roleId: 'editor' }, kind: 'message',
      author: { ...target, kind: 'owner', subjectId: 'owner' }, body: 'x'.repeat(4096), scope: 'world', worldId: target.worldId,
      occurredAtMs: n + 1, commandId: 'send-' + n });
    insert.run('memory.original', original.recordId, JSON.stringify(original), commit);
    return original.recordId;
  };
  const link = (from: string, to: string, commit = 1) => {
    const edge = explicitRelation(from, 'reply', to);
    insert.run('memory.relation', edge.edgeId, JSON.stringify(edge), commit);
  };
  const denied = new Set<string>();
  const canRead = vi.fn((item: { recordId: string }) => !denied.has(item.recordId));
  const canFollow = vi.fn(() => true);
  const read = (params: GraphParams, key = 'session') => readOriginalGraph(db, {
    method: 'memory.graph', protocolMajor: 1, commandId: 'read', target, params,
  }, { canRead, canFollow, ...(key && { previewKey: key }) }, 1);
  return { db, record, link, denied, canRead, canFollow, read };
}

it('only visits one hop of a long chain on demand and leaves raw graph traversal intact', () => {
  const { record, link, canRead, read } = fixture();
  const ids = Array.from({ length: 128 }, (_, i) => record(i));
  for (let i = 1; i < ids.length; i++) link(ids[i]!, ids[i - 1]!);
  const params = { recordId: ids[127]! };
  const page = read(params);
  expect(page.items.map(item => item.recordId)).toEqual([ids[127], ids[126]]);
  expect(canRead).toHaveBeenCalledTimes(2);
  expect(page.position.complete).toBe(true);
  expect(read({ recordId: ids[126]!, direction: 'outgoing' }).items[1]?.recordId).toBe(ids[125]);
  expect(read({ ...params, relations: ['corrects'] }).edges).toHaveLength(0);
  expect(read({ ...params, direction: 'incoming' }).edges).toHaveLength(0);
  const raw = read(params, '');
  expect(raw.items).toHaveLength(128);
  expect(raw.edges).toHaveLength(127);
});

it('pages both directions under a fixed cut, rechecks grants and binds cursors to their query and session', () => {
  const { db, record, link, denied, read } = fixture();
  const root = record(0);
  const ids = Array.from({ length: 30 }, (_, i) => record(i + 1));
  ids.forEach((id, i) => i < 15 ? link(root, id) : link(id, root));
  const params = { recordId: root, direction: 'both' as const };
  const first = read(params);
  expect(first.edges).toHaveLength(12);
  const cursor = first.position.nextCursor!;
  expect(cursor).toBeTruthy();
  expect(read({ ...params, cursor }, 'other').status).toBe('error');
  expect(read({ ...params, cursor }, '').status).toBe('error');
  expect(read({ ...params, cursor: cursor + 'x' }).status).toBe('error');
  expect(read({ ...params, direction: 'incoming', cursor }).status).toBe('error');
  expect(read({ recordId: ids[0]!, cursor }).status).toBe('error');
  db.exec('UPDATE world_state SET commit_sequence=2');
  link(root, record(99, 2), 2);
  denied.add(ids[15]!);
  const second = read({ direction: 'both', recordId: root, cursor });
  expect(second.edges).toHaveLength(12);
  const last = read({ ...params, cursor: second.position.nextCursor! });
  expect(last.position).toMatchObject({ complete: true, watermark: 1 });
  expect(last.position.nextCursor).toBeUndefined();
  const all = [first, second, last].flatMap(p => p.items.slice(1).map(item => item.recordId));
  expect(all.sort()).toEqual(ids.filter(id => !denied.has(id)).sort());
  denied.add(root);
  expect(read({ ...params, cursor })).toMatchObject({ status: 'empty', items: [], edges: [] });
});

it('bounds even a page of filtered neighbors without exposing their identifiers', () => {
  const { record, link, canFollow, read } = fixture();
  const root = record(0);
  for (let i = 1; i <= 65; i++) link(record(i), root);
  canFollow.mockReturnValue(false);
  const first = read({ recordId: root });
  expect(first.items).toHaveLength(1);
  expect(first.edges).toHaveLength(0);
  expect(canFollow).toHaveBeenCalledTimes(64);
  expect(first.position.nextCursor).toBeTruthy();
  const last = read({ recordId: root, cursor: first.position.nextCursor! });
  expect(last.position.complete).toBe(true);
  expect(canFollow).toHaveBeenCalledTimes(65);
});
