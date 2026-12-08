import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { accountBindingRef } from '@rawdesk/occupancy/accounts';
import { reconnectWorldPeer } from '@rawdesk/privacy/device-trust';
import { watermark } from '@rawdesk/sqlite-store/world-db';
import { twoNodes, type Callback } from './two-nodes.js';
import { business, owner, world } from '../stage-2/task-4/fixture.js';

const hostProcesses = vi.hoisted(() => new Map<ChildProcess, Promise<unknown>>());

// Same sandbox shims as slice-8: the boot UUID and kernel limits are hidden here.
vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, { value(file: string, args: string[], ...rest: unknown[]) {
    if (process.platform === 'darwin' && file === '/usr/sbin/sysctl') return Promise.resolve({ stdout: args[1] === 'kern.bootsessionuuid' ? 'fixture-boot' : '20000\n200000\n2000' });
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped, fork(...args: Parameters<typeof actual.fork>) {
    const child = actual.fork(...args);
    if (Array.isArray(args[1]) && args[1].includes('--shared-host')) hostProcesses.set(child, once(child, 'exit'));
    return child;
  }, spawn: (...args: Parameters<typeof actual.spawn>) => {
    const options = args[2];
    if (process.platform === 'darwin' && typeof args[0] === 'string' && args[0].endsWith('/rawdesk-tree-proxy') && options?.env)
      options.env = { ...options.env, DYLD_INSERT_LIBRARIES: join(dirname(args[0]), 'boot-probe.dylib') };
    return actual.spawn(...args);
  } };
});
const memory = vi.hoisted(() => ({ available: 1024 ** 3 }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), freemem: () => memory.available }));

// The second round runs from two starting points: the first tree still resident and idle, or already exited.
it.each(['resident', 'exited'])('continues the first vendor session in the second ordinary remote round (old tree %s)', async scenario => {
  const nodes = await twoNodes(hostProcesses);
  try {
    const { fixture } = nodes;
    const role = fixture.spawn();
    const first = await nodes.round(role, 'remember 青柠');
    expect(first.reply).toBe('noted');
    expect(first.context.resume).toBeUndefined();
    const session = fixture.row('execution.vendorRound', first.id);
    const original = (await nodes.inventory()).find(entry => entry.tree.launchId === first.frame.launch.tree.launchId)!;
    if (scenario === 'exited') {
      for (const pid of [original.agent.pid, original.proxy.pid]) process.kill(pid, 'SIGKILL');
      for (let n = 0; (await nodes.live(original)) && n < 200; n++) await new Promise(resolve => setTimeout(resolve, 10));
      expect(await nodes.live(original)).toBe(false);
    }
    const second = await nodes.round(role, 'recall');
    expect(second.context.resume).toEqual({ vendorSessionId: session.vendorSessionId,
      generation: session.vendorConnectionGeneration + 1, sourceTree: first.frame.launch.tree });
    expect(second.frame.launch.tree.launchId).not.toBe(first.frame.launch.tree.launchId);
    expect(fixture.row('execution.vendorRound', second.id)).toMatchObject({ vendorSessionId: session.vendorSessionId,
      vendorConnectionGeneration: session.vendorConnectionGeneration + 1 });
    expect(second.reply).toBe('word: 青柠');
    // Process events: one thread was started, then resumed once while no other process held it.
    const log = nodes.events();
    expect(log.filter(entry => entry.event === 'started')).toHaveLength(1);
    expect(log.filter(entry => entry.event === 'resumed')).toEqual([expect.objectContaining({ thread: session.vendorSessionId, otherHolders: [] })]);
    expect(await nodes.live(original)).toBe(false);
    // Codex metering continues from the first tree's checkpoint: each round is billed for its own 7 output tokens.
    const usage = (open: typeof first) => fixture.rows('budget.usage')
      .filter(row => row.value.reading?.consumptionId === open.frame.launch.permit.consumptionId).map(row => row.value.reading.tokens.output);
    expect(usage(first)).toEqual([7]);
    expect(usage(second)).toEqual([7]);
    // The executor keeps the first launch as evidence. A reconnect resumes streams only for the second tree.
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
  const nodes = await twoNodes(hostProcesses, call => first === 'lookup' && call.method === 'failed' && !replay && !!(replay = call));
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
    // The immediate schedule, the five-second retry and a restarted host all drive the same entry. None of them
    // allocates an attempt, launch or reservation for this handle, and no blank vendor session starts.
    const attempts = fixture.rows('occupancy.attempt').length, reservations = fixture.rows('budget.reservation').length;
    for (let n = 0; n < 3; n++) await fixture.drive(role);
    expect(nodes.opens).toHaveLength(2);
    expect(fixture.rows('occupancy.attempt')).toHaveLength(attempts);
    expect(fixture.rows('budget.reservation')).toHaveLength(reservations);
    expect(nodes.events().filter(entry => entry.event === 'started')).toHaveLength(1);
    expect(nodes.events().filter(entry => entry.event === 'refused')).toHaveLength(1);
  } finally { await nodes.close(); }
}, 30_000);

// A new appointment opens its own vendor session: after a changed Agent with carry and after a clear handoff,
// the new generation's first round starts a new thread and cannot read the earlier word.
it.each([['occupancy.selectAgent', 'carry'], ['occupancy.replace', 'clear']] as const)('starts a new vendor session after %s with %s', async (method, mode) => {
  const nodes = await twoNodes(hostProcesses);
  try {
    const { fixture } = nodes;
    const role = fixture.spawn();
    const first = await nodes.round(role, 'remember 青柠');
    const session = fixture.row('execution.vendorRound', first.id);
    const scope = business('a');
    const binding = accountBindingRef(role, scope);
    const params = method === 'occupancy.replace'
      ? { occupancyGeneration: 1, selection: { accountRef: fixture.account, driverId: 'codex', model: 'remote-model' }, mode }
      : { scope, occupancyGeneration: 1, agent: { driverId: 'codex', execution: nodes.executor.address }, mode };
    const receipt = await fixture.placement.handlers.get(method)!({ protocolMajor: 1, commandId: 'switch', method, target: role, params,
      ...(method !== 'occupancy.replace' && { expectedVersion: fixture.row(binding.domain, binding.id).version }) }, owner);
    expect(receipt).toMatchObject({ status: 'applied' });
    expect(fixture.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 2 });
    const next = await nodes.round(role, 'recall');
    expect(next.context.resume).toBeUndefined();
    expect(next.frame.launch.permit.binding.round.occupancyGeneration).toBe(2);
    const handle = fixture.row('execution.vendorRound', next.id);
    expect(handle.vendorSessionId).not.toBe(session.vendorSessionId);
    expect(next.reply).toBe('word: unknown');
    expect(nodes.events().filter(entry => entry.event === 'started').map(entry => entry.thread)).toEqual([session.vendorSessionId, handle.vendorSessionId]);
    expect(nodes.events().filter(entry => entry.event === 'resumed')).toEqual([]);
  } finally { await nodes.close(); }
}, 30_000);
