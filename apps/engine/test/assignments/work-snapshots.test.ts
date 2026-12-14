import { StatementSync } from 'node:sqlite';
import { expect, it, onTestFinished, vi } from 'vitest';
import { snapshotReader } from '@rawdesk/sqlite-store/read-worker';
import { openWorldDatabase } from '@rawdesk/sqlite-store/world-db';
import { occupancyStatus } from '../../src/execution/wake.js';
import { worldReaders } from '../../src/runtime/readers.js';
import { assignmentRevisionReader, latestAssignmentReader, seatSnapshots } from '../../src/runtime/work-snapshots.js';
import { ceo, editor, host, world } from '../support/world.js';

const base = { protocolMajor: 1 as const, commandId: 'snapshot', target: world };
const role = (roleId: string) => ({ ...world, roleId });
function store() {
  const db = openWorldDatabase({ path: ':memory:', world, testSkipFullfsync: true });
  onTestFinished(() => db.close());
  const insert = db.prepare('INSERT INTO current_rows(domain,id,version,value_json,commit_sequence) VALUES(?,?,1,?,?)');
  const add = (domain: string, id: string, value: object, sequence = 1) => insert.run(domain, id, JSON.stringify(value), sequence);
  return { db, add };
}

it('reads any number of requested seats with one watermark, one keyed lookup and at most one attempt batch', () => {
  const { db, add } = store();
  const roleIds = Array.from({ length: 255 }, (_, i) => 'seat' + i);
  for (const id of roleIds) add('occupancy.current', id, { role: role(id), sessionId: id, occupancyGeneration: 5 });
  add('occupancy.current', editor.roleId, { role: editor, sessionId: 's', occupancyGeneration: 3, attemptId: 'active' });
  add('occupancy.attempt', 'active', { binding: { round: { role: editor, attemptId: 'active' } }, state: 'inRound' });
  add('occupancy.dispatch', editor.roleId, { role: editor, version: 1, paused: true });
  add('occupancy.summary', editor.roleId, { record: { role: editor }, handoffId: 'pending', phase: 'queued' });
  add('occupancy.mcpServers', editor.roleId, { servers: [{ name: 'helper' }] });
  const reference = snapshotReader(db)({ domains: ['occupancy.current', 'occupancy.attempt', 'occupancy.dispatch',
    'occupancy.summary', 'occupancy.mcpServers'] });
  const read = seatSnapshots(db, world);
  const request = (ids: [string, ...string[]]) => ({ ...base, method: 'occupancy.statuses' as const, params: { roleIds: ids } });
  const spies = [vi.spyOn(StatementSync.prototype, 'all'), vi.spyOn(StatementSync.prototype, 'get'),
    vi.spyOn(StatementSync.prototype, 'iterate')];
  const count = () => spies.reduce((n, spy) => n + spy.mock.calls.length, 0);
  try {
    for (const n of [1, 4, 32, 256]) {
      const ids: [string, ...string[]] = ['missing', ...roleIds.slice(0, n - 1).reverse()];
      const before = count();
      const { statuses } = read.statuses(request(ids));
      expect(count() - before).toBe(2);
      expect(statuses).toEqual(ids.map(id => occupancyStatus(reference, role(id))));
      ids[0] = editor.roleId;
      const busy = read.statuses(request(ids));
      expect(count() - before).toBe(5);
      expect(busy.statuses[0]).toEqual(occupancyStatus(reference, editor));
    }
    expect(() => read.statuses({ ...request(['missing']), target: { ...world, worldId: 'other' } }))
      .toThrow(expect.objectContaining({ error: expect.objectContaining({ code: 'INSTANCE_MISMATCH' }) }));
  } finally { for (const spy of spies) spy.mockRestore(); }
});

it('keeps tracked closed workers on demand and leaves unfiltered history available', () => {
  const { db, add } = store();
  for (let i = 0; i <= 24; i++) {
    const id = 'worker-' + i;
    add('organization.worker', id, { role: role(id), version: 1, archived: i > 0 }, i + 1);
    add('organization.role', id, { displayName: id });
    if (!i) add('occupancy.current', id, { role: role(id), occupancyGeneration: 3 });
  }
  const read = seatSnapshots(db, world);
  const query = (params = {}) => read.workers({ ...base, method: 'organization.listWorkers', params }).workers;
  expect(query()).toHaveLength(25);
  expect(query({ activeOnly: true })).toMatchObject([{ displayName: 'worker-0', occupancyGeneration: 3 }]);
  expect(query({ activeOnly: true, includeRoleIds: ['missing', 'worker-9'] }))
    .toMatchObject([{ displayName: 'worker-0' }, { displayName: 'worker-9', worker: { archived: true } }]);
});

it('uses indexed candidates and indexed rechecks, excludes historical links and falls back for incomplete indexes', () => {
  const { db, add } = store();
  const origin = { role: ceo, conversationId: 'chat' };
  for (const id of ['a', 'b']) add('assignments.assignment', id, { assignmentId: id, offeredTo: editor, origin });
  add('assignments.assignment', 'c', { assignmentId: 'c', origin }, 2);
  add('assignments.claim', 'c', { assignmentId: 'c', claimant: { role: role('claimant') }, claimVersion: 1 });
  add('assignments.state', 'c', { assignmentId: 'c', assignee: role('assignee'), status: 'claimed', version: 1 });
  add('assignments.action', 'move', { assignmentId: 'c', fromRole: role('from'), toRole: role('assignee'),
    stateVersion: 1, actionId: 'move', kind: 'transfer' });
  add('assignments.delivery', 'delivery', { assignmentId: 'c', deliveryId: 'delivery',
    sender: { role: role('sender') }, mail: { ...origin, messageId: 'delivery-message' } });
  db.prepare('INSERT INTO activity_role_assignments(role_id, assignment_id) VALUES (?,?)').run(editor.roleId, 'c');
  const prepare = vi.spyOn(db, 'prepare');
  const latest = latestAssignmentReader(db);
  expect(latest(editor.roleId)).toBe('b');
  const sql = prepare.mock.calls.at(-1)![0];
  prepare.mockRestore();
  const plan = db.prepare('EXPLAIN QUERY PLAN ' + sql).all({ $role: editor.roleId }).map(row => row.detail).join('\n');
  for (const index of ['sqlite_autoindex_activity_role_assignments_1', 'collaboration_action_version', 'work_deliveries_by_assignment'])
    expect(plan).toContain(index);
  for (const id of [ceo.roleId, 'claimant', 'assignee', 'from', 'sender']) expect(latest(id)).toBe('c');
  expect(latest('unknown')).toBeUndefined();
  db.prepare('DELETE FROM activity_role_assignments WHERE role_id=? AND assignment_id=?').run(editor.roleId, 'b');
  expect(latestAssignmentReader(db)(editor.roleId)).toBe('b');
});

it('tracks required child progress without changing unrelated cards and skips unknown ids in input order', () => {
  const { db, add } = store();
  for (const id of ['parent', 'child', 'other']) add('assignments.assignment', id, { assignmentId: id });
  add('assignments.requirements', 'parent', { ids: ['child'] }, 2);
  const read = assignmentRevisionReader(db);
  const ids = ['other', 'parent', 'missing', 'child'];
  expect(read(ids).map(r => [r.assignmentId, r.progressVersion])).toEqual([['other', 1], ['parent', 2], ['child', 1]]);
  add('assignments.todo', JSON.stringify(['child', 'draft']), { assignmentId: 'child', todoId: 'draft' }, 3);
  expect(read(ids).map(r => r.progressVersion)).toEqual([1, 3, 3]);
});

it('requires the local owner for desktop request options before opening a world', async () => {
  const readers = worldReaders({ instance: host } as never, { localOwner: () => false } as never, {} as never);
  for (const request of [
    { ...base, target: editor, method: 'assignments.list', params: { latestOnly: true } },
    { ...base, method: 'organization.listWorkers', params: { activeOnly: true } },
    { ...base, method: 'organization.listWorkers', params: { includeRoleIds: ['past'] } },
  ]) {
    const result = readers[request.method]!(request, {} as never);
    await expect(result[Symbol.asyncIterator]().next()).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  }
});
