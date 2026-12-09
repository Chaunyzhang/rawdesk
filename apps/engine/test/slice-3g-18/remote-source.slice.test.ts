import type { ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { twoNodes } from './two-nodes.js';

const hostProcesses = vi.hoisted(() => new Map<ChildProcess, Promise<unknown>>());
vi.mock('node:child_process', async original => (await import('./host-shims.js')).childProcessShim(await original(), hostProcesses));
const memory = vi.hoisted(() => ({ available: 1024 ** 3 }));
vi.mock('node:os', async original => ({ ...await original<typeof import('node:os')>(), freemem: () => memory.available }));

// The source round's checkpoint still holds a report that was never acknowledged, so the executor cannot show that the
// source tree may retire and refuses the resume as execution.resume.sourceTree. The shared driver host is stopped
// meanwhile, so nothing rewrites that checkpoint. The refusal reaches the world host by the live failed callback or,
// when that callback is lost, by the lookup of the refused launch.
it.each(['failed', 'lookup'])('resumes only after the executor shows the source tree retired (%s first)', async first => {
  let dropped = false;
  const nodes = await twoNodes(hostProcesses, call => first === 'lookup' && call.method === 'failed' && !dropped && (dropped = true));
  const stopped: ChildProcess[] = [];
  try {
    const { fixture } = nodes;
    const role = fixture.spawn();
    const opening = await nodes.round(role, 'remember 青柠');
    const session = fixture.row('execution.vendorRound', opening.id), source = opening.frame.launch.tree;
    const resume = { vendorSessionId: session.vendorSessionId, generation: session.vendorConnectionGeneration + 1, sourceTree: source };
    const checkpoint = join(nodes.execRoot, 'trees', source.launchId, 'driver.json');
    await vi.waitFor(() => {
      const state = JSON.parse(readFileSync(checkpoint, 'utf8'));
      expect([state.reports.length, state.extraReports?.length ?? 0, !!state.active, !!state.protocolRound]).toEqual([0, 0, false, false]);
    }, { timeout: 5000, interval: 20 });
    for (const child of hostProcesses.keys()) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGSTOP'); stopped.push(child); }
    const saved = readFileSync(checkpoint, 'utf8');
    writeFileSync(checkpoint, JSON.stringify({ ...JSON.parse(saved), reports: [{ id: 'undelivered', report: { kind: 'driver.activity' } }] }));
    const counts = () => ({ attempts: fixture.rows('occupancy.attempt').length, launches: fixture.rows('execution.remoteLaunch').length,
      opens: nodes.opens.length, reservations: fixture.rows('budget.reservation').length, items: fixture.rows('owner-inbox.item').length });
    const before = counts();
    const messageId = fixture.send(role, 'recall');
    await fixture.drive(role);
    expect(nodes.opens).toHaveLength(2);
    const refused = nodes.opens[1]!, id = nodes.attemptOf(refused);
    expect(refused.context.resume).toEqual(resume);
    await nodes.callback(call => call.method === 'failed' && call.launch.permit.binding.round.attemptId === id, 'refusal');
    if (first === 'lookup') {
      expect(fixture.row('occupancy.attempt', id).state).not.toBe('released');
      await fixture.drive(role);
    }
    // The refused attempt is released with its reservation and the letter is queued again. This is no failure of the
    // handle: nothing is shown to the owner and no refusal of the handle is recorded.
    expect(nodes.launchRecord(refused.frame.launch.tree.launchId)).toMatchObject({ phase: 'rejected',
      refusal: { code: 'WRITE_CONFLICT', location: 'execution.resume.sourceTree' } });
    expect(fixture.row('occupancy.attempt', id)).toMatchObject({ state: 'released' });
    expect(fixture.row('budget.reservation', refused.frame.launch.permit.intentId)).toMatchObject({ state: 'released' });
    const delivery = roundDeliveryRef(messageId, role);
    expect(fixture.row(delivery.domain, delivery.id)).toMatchObject({ state: 'queued' });
    const pending = JSON.stringify([role.roleId, session.round.sessionId, session.round.occupancyGeneration, source.launchId]);
    expect(fixture.row('execution.sourcePending', pending)).toMatchObject({ attemptId: id });
    expect(fixture.rows('execution.resumeRefused')).toEqual([]);
    const held = counts();
    expect(held).toEqual({ ...before, attempts: before.attempts + 1, launches: before.launches + 1, opens: before.opens + 1,
      reservations: before.reservations + 1 });
    // Each further drive asks the executor by the refused launch. While the source tree is not shown retired,
    // no attempt, launch, reservation or owner item is added.
    const asked = nodes.lookups.length;
    for (let n = 0; n < 3; n++) expect(await fixture.drive(role)).toBe('retry');
    expect(counts()).toEqual(held);
    expect(nodes.lookups.slice(asked)).toEqual(Array(3).fill({ launchId: refused.frame.launch.tree.launchId,
      found: expect.objectContaining({ state: 'rejected' }) }));
    expect(nodes.lookups.slice(asked).filter(entry => entry.found.sourceRetired)).toEqual([]);
    // The checkpoint is whole again. The next lookup shows the source tree retired, and exactly one round resumes the session.
    writeFileSync(checkpoint, saved);
    for (const child of stopped.splice(0)) child.kill('SIGCONT');
    await fixture.drive(role);
    expect(nodes.lookups.slice(asked + 3)).toEqual([{ launchId: refused.frame.launch.tree.launchId,
      found: expect.objectContaining({ state: 'rejected', sourceRetired: true }) }]);
    expect(counts()).toEqual({ ...held, attempts: held.attempts + 1, launches: held.launches + 1, opens: held.opens + 1,
      reservations: held.reservations + 1 });
    const resumed = nodes.opens.at(-1)!, next = nodes.attemptOf(resumed);
    expect(resumed.context.resume).toEqual(resume);
    expect(fixture.row('execution.sourcePending', pending)).toBeUndefined();
    await nodes.callback(call => call.launch.permit.binding.round.attemptId === next && (call.params?.report ?? call.params)?.kind === 'driver.terminal', 'terminal of recall');
    expect(fixture.rows('execution.finalEvidence').find(row => row.value.kind === 'reply' && row.value.round.attemptId === next)?.value.body).toBe('word: 青柠');
    expect(nodes.launchRecord(source.launchId)).toMatchObject({ phase: 'retired' });
    expect(nodes.events().filter(entry => entry.event === 'resumed')).toEqual([expect.objectContaining({ thread: session.vendorSessionId, otherHolders: [] })]);
  } finally {
    for (const child of stopped) child.kill('SIGCONT');
    await nodes.close();
  }
}, 30_000);
