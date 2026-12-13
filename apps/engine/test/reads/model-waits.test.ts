import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DomainChanges, TransactionPort, WriteTransaction } from '@rawdesk/command-runtime/ports';
import type { SessionToken } from '@rawdesk/contracts/work';
import { localFailure } from '@rawdesk/device-transport/local';
import { modelReads } from '../../src/mcp/model-reads.js';

const execution = { deviceId: 'host', instanceId: 'engine' };
const role = { ...execution, worldId: 'a'.repeat(64), roleId: 'raw' };
const session: SessionToken = { role, execution, sessionId: 's', occupancyGeneration: 1, scope: 'world',
  worldId: role.worldId, tree: { treeId: 'tree', launchId: 'launch', treeGeneration: 1 }, tokenDigest: 'digest', revoked: false };
const status = { method: 'occupancy.status', target: { ...role, roleId: 'manager' }, params: {}, protocolMajor: 1, commandId: 'one' };
const job = { method: 'assignments.read', target: { ...execution, worldId: role.worldId }, params: { assignmentId: 'task' },
  protocolMajor: 1, commandId: 'job' };
const active = () => true;
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function commits(reads: ReturnType<typeof modelReads>) {
  const writer = reads.observe({ commit(_cmd, _caller, run) {
    return run({ apply() {}, readRow() { return { version: 1, value: { assignmentId: 'task', causeKind: 'assignment', causeId: 'task' } }; } } as unknown as WriteTransaction);
  } } satisfies TransactionPort);
  function apply(changes: DomainChanges) {
    writer.commit({} as never, {} as never, tx => {
      tx.apply(changes);
      return { status: 'applied', commandId: 'commit', result: {}, commitSequence: 42 };
    });
  }
  return {
    put(domain: string, id: string, value = {}) { apply({ rows: [{ ref: { domain, id }, next: { version: 1, value } }] }); },
    remove(domain: string, id: string) { apply({ deletes: [{ ref: { domain, id }, expectedVersion: 1 }] }); },
  };
}

it('wakes on committed mail and target updates without polling, isolates identities and preserves each waiter’s baseline', async () => {
  let stamp = '1';
  const revision = vi.fn(() => ({ attempt: 'a', stamp }));
  const reads = modelReads(revision);
  const { put } = commits(reads);
  const load = vi.fn(async () => ({ paused: stamp === '2' }));
  const read = (id: string, wait?: number) => reads.read({ ...status, commandId: id }, session, load, wait, active);
  await read('initial');
  await read('confirmation');
  const first = read('first');
  const second = read('second');
  const count = revision.mock.calls.length;
  put('occupancy.dispatch', 'other');
  put('conversations.roundDelivery', 'message', { state: 'queued', message: { role: status.target } });
  await vi.advanceTimersByTimeAsync(9000);
  expect(revision).toHaveBeenCalledTimes(count);
  expect(load).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(1);
  expect(await reads.read(status, { ...session, tokenDigest: 'separate' }, load, undefined, active)).toEqual({ paused: false });
  stamp = '2';
  // A diagnostic races the blocked readers. All three must see the same update.
  const inspecting = read('inspect', 0);
  put('occupancy.dispatch', 'manager');
  expect(await Promise.all([first, second, inspecting])).toEqual(Array(3).fill({ paused: true }));
  expect(load).toHaveBeenCalledTimes(3);
  expect(await read('confirm-update')).toHaveProperty('next');
  const mail = read('mail');
  put('conversations.roundDelivery', 'message', { state: 'queued', message: { role } });
  expect(await mail).toEqual({ view: 'unchanged', roleId: 'manager', assignmentId: undefined });
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['revoke', 'replace', 'forget'])('invalidates all waiting requests on %s with per-command failures', async reason => {
  let attempt = 'a', valid = true;
  const reads = modelReads(() => ({ attempt, stamp: '1' }));
  const { put } = commits(reads);
  const load = vi.fn(async () => ({ paused: false }));
  const read = (commandId: string) => reads.read({ ...status, commandId }, session, load, undefined, () => valid);
  await read('initial');
  await read('confirmation');
  const pending = ['one', 'two'].map(commandId => expect(read(commandId)).rejects.toMatchObject({
    error: { code: 'ACCESS_DENIED', correlationId: commandId },
  }));
  expect(vi.getTimerCount()).toBe(1);
  if (reason === 'forget') reads.forget(session.tokenDigest);
  if (reason === 'replace') { attempt = 'b'; put('occupancy.current', role.roleId, { attemptId: 'b' }); }
  if (reason === 'revoke') { valid = false; put('session.token', session.tokenDigest, { revoked: true }); }
  await Promise.all(pending);
  expect(vi.getTimerCount()).toBe(0);
  expect(load).toHaveBeenCalledTimes(1);
  if (valid) expect(await read('new')).toEqual({ paused: false });
});

it('arms before the authorized assignment read, handles deletion during the read and checks again on timeout', async () => {
  const reads = modelReads(() => ({ attempt: 'a', stamp: undefined }));
  const { remove } = commits(reads);
  const snapshot = { version: 1, todos: [{ todoId: 'old' }] };
  const delayed = Promise.withResolvers<typeof snapshot>();
  let count = 0;
  const read = () => reads.read(job, session, async () => {
    count++;
    if (count <= 2) return snapshot;
    if (count === 3) return delayed.promise;
    if (count === 7) throw localFailure('ACCESS_DENIED', job.commandId);
    return { version: 1, todos: [] };
  }, undefined, active);
  await read();
  await read();
  const pending = read();
  remove('assignments.todo', 'old');
  delayed.resolve(snapshot);
  expect(await pending).toEqual({ version: 1, todos: [] });
  expect(count).toBe(4);
  await read();
  const denied = expect(read()).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  await vi.advanceTimersByTimeAsync(10_000);
  await denied;
  expect(count).toBe(7);
  expect(vi.getTimerCount()).toBe(0);
});

it('wakes an expanded read on the matching receipt and preserves changes outside the summary', async () => {
  const reads = modelReads(() => ({ attempt: 'one', stamp: undefined }));
  const { put } = commits(reads);
  const snapshot = (tail: string) => ({
    assignment: { origin: { role }, assignmentId: 'task' }, version: 1,
    deliveries: [{ delivery: { deliveryId: 'v', sender: { role }, mail: { role } },
      message: { messageId: 'm', body: 'x'.repeat(4096) + tail } }],
  });
  let current = snapshot('before');
  const load = vi.fn(async () => current);
  const first = await reads.read(job, session, load, 0, active);
  expect(first).toMatchObject({ view: 'summary', truncated: true });
  const full = reads.read(job, session, load, 30_000, active, true);
  await vi.advanceTimersByTimeAsync(0);
  put('artifacts.deliveryReceipt', 'another', { assignmentId: 'other' });
  await vi.advanceTimersByTimeAsync(5000);
  expect(load).toHaveBeenCalledTimes(2);
  const separate = { ...session, tokenDigest: 'second' };
  expect(await reads.read(job, separate, load, 30_000, active, true)).toEqual(current);
  current = snapshot('after');
  put('artifacts.deliveryReceipt', 'v', { assignmentId: 'task' });
  expect(await full).toEqual(current);
  expect(vi.getTimerCount()).toBe(0);
  // Both projections are identical, but the prior original is no longer current.
  expect(await reads.read(job, session, load, 0, active)).toEqual(first);
  expect(await reads.read(job, session, load, 0, active)).toHaveProperty('view', 'unchanged');
});

it('rechecks an original changed before the wait when its attachment disappears during the first load', async () => {
  const reads = modelReads(() => ({ attempt: 'one', stamp: undefined }));
  const { remove } = commits(reads);
  await reads.read(job, session, async () => ({ version: 1 }), 0, active);
  const delayed = Promise.withResolvers<{ version: number; attachments: string[] }>();
  const load = vi.fn<() => typeof delayed.promise>().mockImplementationOnce(() => delayed.promise)
    .mockResolvedValue({ version: 2, attachments: [] });
  const pending = reads.read(job, session, load, 30_000, active, true);
  remove('artifacts.deliveryReceipt', 'receipt');
  delayed.resolve({ version: 2, attachments: ['withdrawn'] });
  expect(await pending).toEqual({ version: 2, attachments: [] });
  expect(load).toHaveBeenCalledTimes(2);
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects a session revoked during the final asynchronous refresh and never caches its result', async () => {
  let stamp = '1', valid = true;
  const reads = modelReads(() => ({ attempt: 'a', stamp }));
  const { put } = commits(reads);
  const delayed = Promise.withResolvers<{ paused: boolean }>();
  const load = vi.fn(async () => stamp === '1' ? { paused: false } : delayed.promise);
  const read = () => reads.read(status, session, load, undefined, () => valid);
  await read();
  await read();
  const pending = read();
  stamp = '2';
  put('occupancy.current', status.target.roleId);
  await vi.advanceTimersByTimeAsync(0);
  expect(load).toHaveBeenCalledTimes(2);
  valid = false;
  put('session.token', session.tokenDigest, { revoked: true });
  delayed.resolve({ paused: true });
  await expect(pending).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  expect(vi.getTimerCount()).toBe(0);
  valid = true;
  expect(await read()).toEqual({ paused: true });
  expect(load).toHaveBeenCalledTimes(3);
});

it('reduces serial calls at a 5.6s alternating cadence, separately counting requests, identical states and backend loads', async () => {
  // Synthetic timing only. Two initial states and 19 changes over 398 slots.
  // Each sequential client takes 5.6s after receiving its previous reply.
  const cadence = 5600, slots = 398;
  async function replay(waitMs?: number) {
    const started = Date.now();
    const ids = ['manager', 'data'];
    const versions = new Map(ids.map(id => [id, 1]));
    const reads = modelReads((_caller, target) => ({ attempt: 'a', stamp: target && String(versions.get(target)) }));
    const { put } = commits(reads);
    for (let n = 1; n <= 19; n++) {
      const id = ids[n % 2]!;
      setTimeout(() => {
        versions.set(id, versions.get(id)! + 1);
        put('occupancy.dispatch', id);
      }, n * 20 * cadence);
    }
    const last = new Map<string, number>();
    const metrics = { requests: 0, identical: 0, loads: 0, hints: 0, waits: 0 };
    const clock = () => Date.now() - started;
    while (clock() < slots * cadence) {
      const id = ids[metrics.requests % 2]!;
      const wire = { ...status, target: { ...role, roleId: id }, commandId: 'call-' + ++metrics.requests };
      const version = versions.get(id)!;
      if (last.get(id) === version) metrics.identical++;
      last.set(id, version);
      const request = reads.read(wire, session, async () => {
        metrics.loads++;
        return { occupancyGeneration: versions.get(id), paused: false };
      }, waitMs, active);
      let pending = true;
      void request.finally(() => { pending = false; });
      await vi.advanceTimersByTimeAsync(0);
      if (pending) metrics.waits++;
      while (pending && vi.getTimerCount()) await vi.advanceTimersToNextTimerAsync();
      const result = await request as { next?: string };
      if (result.next) metrics.hints++;
      await vi.advanceTimersByTimeAsync(cadence);
    }
    expect(vi.getTimerCount()).toBe(0);
    return metrics;
  }
  const immediate = await replay(0);
  const automatic = await replay();
  console.log('Synthetic alternating status reads', { immediate, automatic });
  expect(immediate).toMatchObject({ requests: 398, identical: 377, waits: 0 });
  expect(automatic.requests).toBeLessThan(immediate.requests * 0.6);
  expect(automatic.waits).toBeGreaterThan(100);
  expect(automatic.loads).toBeLessThanOrEqual(immediate.loads);
  expect(automatic.hints).toBeLessThanOrEqual(automatic.loads);
});

it('coalesces a fixed burst without discarding any incoming calls or extending the deadline', async () => {
  const reads = modelReads(() => ({ attempt: 'a', stamp: '1' }));
  const load = vi.fn(async () => ({ paused: false }));
  const read = (commandId: string) => reads.read({ ...status, commandId }, session, load, undefined, active);
  await read('initial');
  await read('confirmation');
  const burst = Array.from({ length: 398 }, (_, i) => read('extra-' + i));
  expect(vi.getTimerCount()).toBe(1);
  await vi.advanceTimersByTimeAsync(10_000);
  const replies = await Promise.all(burst);
  expect(replies).toHaveLength(398);
  expect(replies.every(reply => (reply as { view: string }).view === 'unchanged')).toBe(true);
  expect(load).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});

it('uses a commit racing the initial TTL refresh without starting a second deadline', async () => {
  let stamp = '1';
  const reads = modelReads(() => ({ attempt: 'a', stamp }));
  const { put } = commits(reads);
  const delayed = Promise.withResolvers<{ paused: boolean }>();
  const read = (load: () => Promise<unknown>) => reads.read(status, session, load, undefined, active);
  await read(async () => ({ paused: false }));
  await vi.advanceTimersByTimeAsync(80_000);
  await read(async () => ({ paused: false }));
  await vi.advanceTimersByTimeAsync(11_000);
  const pending = read(async () => stamp === '1' ? delayed.promise : { paused: true });
  expect(vi.getTimerCount()).toBe(1);
  stamp = '2';
  put('occupancy.dispatch', status.target.roleId);
  delayed.resolve({ paused: false });
  expect(await pending).toEqual({ paused: true });
  expect(vi.getTimerCount()).toBe(0);
});

it('re-reads the sender’s assignment on a queued launch block without waiting for a version change', async () => {
  const reads = modelReads(() => ({ attempt: 'one', stamp: undefined }));
  const { put } = commits(reads);
  let current: object = { version: 1 };
  const load = vi.fn(async () => current);
  await reads.read(job, session, load, 0, active);
  const pending = reads.read(job, session, load, 30_000, active);
  await vi.advanceTimersByTimeAsync(0);
  current = { version: 1, reasonCode: 'workspaceUnavailable', reason: '工作目录不可用' };
  put('conversations.roundDelivery', 'dispatch', { state: 'queued', message: { messageId: 'dispatch', role: status.target } });
  expect(await pending).toEqual(current);
  expect(vi.getTimerCount()).toBe(0);
});
