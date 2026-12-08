import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { dirname, join } from 'node:path';
import { expect, it, vi } from 'vitest';
import type { RoleAddress, WireCommandEnvelope } from '@rawdesk/contracts/base';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { summaryTitle } from '@rawdesk/occupancy/handoff-input';
import { createFinalReaders } from '../../src/runtime/final-reader.js';
import { twoNodes } from './two-nodes.js';
import { owner, world } from '../stage-2/task-4/fixture.js';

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

type Nodes = Awaited<ReturnType<typeof twoNodes>>;
const kindOf = (call: { params: any }) => (call.params?.report ?? call.params)?.kind;

// The owner switches the remote seat to a new appointment of the same Agent with a summary.
function switchCommand(nodes: Nodes, role: RoleAddress, commandId: string): WireCommandEnvelope {
  return { protocolMajor: 1, commandId, method: 'occupancy.replace', target: role, params: { occupancyGeneration: 1,
    selection: { accountRef: nodes.fixture.account, driverId: 'codex', model: 'remote-model' }, mode: 'summary' } };
}
function status(readers: ReturnType<typeof createFinalReaders>, nodes: Nodes, role: RoleAddress, handoffId?: string) {
  return readers.finalReader(nodes.fixture.options, world.worldId).request({ kind: 'public', caller: owner, trustedOwner: true,
    request: { protocolMajor: 1, commandId: 'status', target: role, method: 'occupancy.status', params: handoffId ? { handoffId } : {} } });
}

it('writes the summary in the original remote session and starts the new Agent with it verbatim', async () => {
  const nodes = await twoNodes(hostProcesses);
  const readers = createFinalReaders(new URL('../../target/src/main.js', import.meta.url));
  try {
    const { fixture } = nodes;
    const role = fixture.spawn();
    const first = await nodes.round(role, 'remember 青柠');
    const session = fixture.row('execution.vendorRound', first.id);
    const waiting = fixture.send(role, 'recall');
    const command = switchCommand(nodes, role, 'switch');
    const received = await fixture.placement.handlers.get('occupancy.replace')!(command, owner);
    expect(received).toMatchObject({ status: 'received', actionId: expect.any(String) });
    const id = String((received as { actionId: string }).actionId);
    // The target capacity was measured on the executor's own link.
    expect(fixture.row('occupancy.summary', role.roleId)).toMatchObject({ handoffId: id, phase: 'waiting', capacity: { unit: 'utf8-bytes-v1' } });
    expect(await status(readers, nodes, role)).toMatchObject({ summaryHandoff: { handoffId: id, phase: 'waiting' } });

    // Held dispatch admits only the summary round. It resumes the original vendor session with the writing request alone.
    await fixture.drive(role);
    expect(nodes.opens).toHaveLength(2);
    const writing = nodes.opens[1]!, attempt = nodes.attemptOf(writing);
    expect(writing.context.resume).toEqual({ vendorSessionId: session.vendorSessionId,
      generation: session.vendorConnectionGeneration + 1, sourceTree: first.frame.launch.tree });
    expect(writing.frame.inputs).toEqual([{ kind: 'occurrence', occurrenceId: id, scope: expect.anything(), prompt: expect.stringContaining(id) }]);
    await nodes.callback(call => call.launch.permit.binding.round.attemptId === attempt && kindOf(call) === 'driver.terminal', 'summary terminal');
    const turn = nodes.events().filter(entry => entry.event === 'turn').at(-1)!;
    expect(turn).toMatchObject({ thread: session.vendorSessionId, answer: 'summary: word 青柠' });
    expect(turn.inputs).toEqual([{ kind: 'occurrence', text: expect.stringContaining(id) }]);
    const delivery = roundDeliveryRef(waiting, role);
    expect(fixture.row(delivery.domain, delivery.id)).toMatchObject({ state: 'queued' });

    // The next schedule publishes the new appointment. The original command now replays its terminal receipt.
    fixture.placement.recover();
    const applied = await fixture.placement.handlers.get('occupancy.replace')!(command, owner);
    expect(applied).toMatchObject({ status: 'applied', actionId: id, result: { occupancyGeneration: 2 } });
    expect(await fixture.placement.handlers.get('occupancy.replace')!(command, owner)).toEqual(applied);
    expect(fixture.row('occupancy.summary', role.roleId)).toBeUndefined();
    expect(fixture.row('occupancy.handoff', id)).toBeUndefined();
    expect(fixture.row('occupancy.handoffInput', id)).toMatchObject({ input: { mode: 'summary', input: { body: summaryTitle + 'summary: word 青柠' } } });

    // The successor's first round starts a new vendor session whose instructions hold the summary word for word, and takes the letter.
    await fixture.drive(role);
    expect(nodes.opens).toHaveLength(3);
    const successor = nodes.opens[2]!, next = nodes.attemptOf(successor);
    expect(successor.context.resume).toBeUndefined();
    expect(successor.frame.launch.permit.binding.round.occupancyGeneration).toBe(2);
    expect(successor.frame.inputs).toEqual([expect.objectContaining({ messageId: waiting })]);
    await nodes.callback(call => call.launch.permit.binding.round.attemptId === next && kindOf(call) === 'driver.terminal', 'successor terminal');
    const started = nodes.events().filter(entry => entry.event === 'started');
    expect(started).toHaveLength(2);
    expect(started[1]!.thread).not.toBe(session.vendorSessionId);
    expect(started[1]!.prompt).toContain(summaryTitle + 'summary: word 青柠');
    expect(fixture.row('occupancy.handoffInput', id)).toBeUndefined();
    // The summary round is billed once to the original account, metered from the first tree's checkpoint; the successor separately.
    const usage = (open: { frame: typeof first.frame }) => fixture.rows('budget.usage')
      .filter(row => row.value.reading?.consumptionId === open.frame.launch.permit.consumptionId).map(row => row.value.reading.tokens.output);
    expect(writing.frame.launch.permit.binding).toMatchObject({ accountRef: first.frame.launch.permit.binding.accountRef, round: { occupancyGeneration: 1 } });
    expect(writing.frame.launch.tree.launchId).not.toBe(first.frame.launch.tree.launchId);
    expect([usage(first), usage(writing), usage(successor)]).toEqual([[7], [7], [7]]);

    // By ID the role reads its applied handoff. Another role's ID and an unknown ID read the same: no handoff.
    expect(await status(readers, nodes, role, id)).toMatchObject({ summaryHandoff: { handoffId: id, phase: 'applied', occupancyGeneration: 2 } });
    const other = fixture.spawn();
    const plain = await status(readers, nodes, other);
    expect(await status(readers, nodes, other, id)).toEqual(plain);
    expect(await status(readers, nodes, role, 'unknown')).toEqual(await status(readers, nodes, role));
    expect(plain).not.toHaveProperty('summaryHandoff');
  } finally { await readers.closeFinalReaders(); await nodes.close(); }
}, 30_000);

it('fails at once with no cost when the original remote session was never established', async () => {
  const nodes = await twoNodes(hostProcesses);
  const readers = createFinalReaders(new URL('../../target/src/main.js', import.meta.url));
  try {
    const { fixture } = nodes;
    const role = fixture.spawn();
    fixture.send(role, 'hello');
    const command = switchCommand(nodes, role, 'never');
    const received = await fixture.placement.handlers.get('occupancy.replace')!(command, owner);
    const id = String((received as { actionId: string }).actionId);
    const reservations = fixture.rows('budget.reservation').length;
    await fixture.drive(role);
    expect(nodes.opens).toHaveLength(0);
    expect(fixture.rows('budget.reservation')).toHaveLength(reservations);
    fixture.placement.recover();
    const failed = await fixture.placement.handlers.get('occupancy.replace')!(command, owner);
    expect(failed).toMatchObject({ status: 'failed', actionId: id, error: { code: 'NOT_FOUND', location: 'handoff.summary.sessionNotEstablished' } });
    expect(fixture.row('occupancy.current', role.roleId)).toMatchObject({ occupancyGeneration: 1 });
    expect(await status(readers, nodes, role, id)).toMatchObject({ summaryHandoff: { handoffId: id, phase: 'failed', reason: 'sessionNotEstablished' } });
    expect(nodes.events().filter(entry => entry.event === 'started' || entry.event === 'resumed')).toEqual([]);
  } finally { await readers.closeFinalReaders(); await nodes.close(); }
}, 30_000);
