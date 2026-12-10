import type { ChildProcess } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { reconnectWorldPeer } from '@rawdesk/privacy/device-trust';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { twoNodes, type Callback } from './two-nodes.js';
import { world } from '../stage-2/task-4/fixture.js';

const hostProcesses = vi.hoisted(() => new Map<ChildProcess, Promise<unknown>>());
const proxyProcesses = vi.hoisted(() => new Map<number, Promise<unknown>>());
vi.mock('node:child_process', async original => (await import('./host-shims.js')).childProcessShim(await original(), hostProcesses, proxyProcesses));
const memory = vi.hoisted(() => ({ available: 1024 ** 3 }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), freemem: () => memory.available }));

// The first tree exited before the second round resumed the session. The executor keeps the first launch as evidence;
// a reconnect resumes the read stream only for the tree that now holds the session.
it('resumes only the new tree\'s read stream after a reconnect', async () => {
  const nodes = await twoNodes(hostProcesses, undefined, proxyProcesses);
  try {
    const { fixture } = nodes;
    const role = fixture.spawn();
    const first = await nodes.round(role, 'remember 青柠');
    const original = (await nodes.inventory()).find(entry => entry.tree.launchId === first.frame.launch.tree.launchId)!;
    for (const pid of [original.agent.pid, original.proxy.pid]) process.kill(pid, 'SIGKILL');
    await nodes.waitTreeDead(original);
    expect(await nodes.live(original)).toBe(false);
    const second = await nodes.round(role, 'recall');
    expect(second.reply).toBe('word: 青柠');
    expect(nodes.launchRecord(first.frame.launch.tree.launchId)).toMatchObject({ phase: 'retired' });
    nodes.left.disconnect(nodes.executor);
    fixture.commit('test.reconnect', tx => tx.apply(reconnectWorldPeer(tx, { peer: nodes.executor, connectionGeneration: 3 }, world)));
    await nodes.left.connect('wss://127.0.0.1', nodes.executor, 3);
    await nodes.callback(call => call.method === 'resume', 'stream resumption after reconnect');
    expect(nodes.calls.filter(call => call.method === 'resume').map(call => call.launch.tree.launchId)).toEqual([second.frame.launch.tree.launchId]);
  } finally { await nodes.close(); }
}, 30_000);

// The vendor lost the first thread. The executor's authenticated notSent receipt reaches the world host
// either by the live failed callback or, when that callback is lost, by the lookup of the original launch.
it.each(['failed', 'lookup'])('returns mail and opens no blank session when the vendor refuses the handle (%s first)', async first => {
  let replay: Callback | undefined;
  const nodes = await twoNodes(hostProcesses, call => first === 'lookup' && call.method === 'failed' && !replay && !!(replay = call), proxyProcesses);
  try {
    const { fixture } = nodes;
    const role = fixture.spawn();
    const opening = await nodes.round(role, 'remember 青柠');
    const session = fixture.row('execution.vendorRound', opening.id);
    rmSync(join(nodes.configDir, 'threads', session.vendorSessionId + '.json'));
    const messageId = fixture.send(role, 'recall');
    await fixture.drive(role);
    expect(nodes.opens).toHaveLength(2);
    const refused = nodes.opens[1]!, id = nodes.attemptOf(refused);
    expect(refused.context.resume?.vendorSessionId).toBe(session.vendorSessionId);
    await nodes.callback(call => call.method === 'failed' && call.launch.permit.binding.round.attemptId === id, 'refusal');
    replay ??= nodes.calls.find(call => call.method === 'failed' && call.launch.permit.binding.round.attemptId === id);
    expect(nodes.calls.filter(call => call.method === 'failed' && call.launch.permit.binding.round.attemptId !== id)).toEqual([]);
    expect(replay!.params).toMatchObject({ uncertain: false, rejection: { attemptId: id, dispatch: 'notSent',
      error: { code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' } } });
    if (first === 'lookup') {
      expect(fixture.row('occupancy.attempt', id).state).not.toBe('released');
      await fixture.drive(role);
    }
    expect(nodes.launchRecord(refused.frame.launch.tree.launchId)).toMatchObject({ phase: 'rejected',
      refusal: { code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' } });
    // Authenticated notSent with an unconsumed permit: the attempt and reservation are released and the mail is back in the queue.
    expect(fixture.row('budget.permitUse', refused.frame.launch.permit.permitId)).toBeUndefined();
    expect(fixture.row('budget.reservation', refused.frame.launch.permit.intentId)).toMatchObject({ state: 'released' });
    expect(fixture.row('occupancy.attempt', id)).toMatchObject({ state: 'released' });
    const delivery = roundDeliveryRef(messageId, role);
    expect(fixture.row(delivery.domain, delivery.id)).toMatchObject({ state: 'queued' });
    const items = fixture.rows('owner-inbox.item').filter(row => row.value.sourceId === id);
    expect(items).toHaveLength(1);
    expect(items[0]!.value).toMatchObject({ kind: 'execution.invalidReport', status: 'open' });
    for (const part of [id, '执行机上的厂商找不到原会话', '来信已放回队列']) expect(items[0]!.value.body).toContain(part);
    expect(fixture.row('execution.resumeRefused', JSON.stringify([role.roleId, session.round.sessionId, session.round.occupancyGeneration,
      session.vendorSessionId]))).toMatchObject({ attemptId: id, error: { code: 'NOT_FOUND' } });
    // The same evidence again changes nothing.
    const settled = watermark(fixture.db);
    expect(await fixture.callback(replay!.peer, replay!.launch, 'failed', replay!.params)).toBe(true);
    expect(watermark(fixture.db)).toBe(settled);
    // The immediate schedule, the controlled five-second retry and a restarted world host are proven through the CLI
    // in remote-refusal-*.slice.test.ts. Here: further drives of the same entry allocate nothing and start no blank session.
    const attempts = fixture.rows('occupancy.attempt').length, reservations = fixture.rows('budget.reservation').length;
    await fixture.drive(role);
    expect(nodes.opens).toHaveLength(2);
    expect(fixture.rows('occupancy.attempt')).toHaveLength(attempts);
    expect(fixture.rows('budget.reservation')).toHaveLength(reservations);
    expect(nodes.events().filter(entry => entry.event === 'started')).toHaveLength(1);
    expect(nodes.events().filter(entry => entry.event === 'refused')).toHaveLength(1);
  } finally { await nodes.close(); }
}, 30_000);
