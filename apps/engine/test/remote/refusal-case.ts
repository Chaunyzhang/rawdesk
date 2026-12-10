import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect } from 'vitest';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import type { Live } from '../slice-3g-18/live.js';

async function setupRefusedHandle(nodes: Live, driver: 'codex' | 'agy' | 'claude') {
  const account = await nodes.registerAccount(driver);
  const R = await nodes.spawn(account, driver), M = await nodes.spawn(account, driver, undefined, 'Marker');
  const first = await nodes.round(R, 'remember 青柠');
  await nodes.round(M, 'remember 柚子');
  const thread = join(nodes.vendorDir(nodes.x, driver), 'threads', first.handle.vendorSessionId + '.json');
  const saved = readFileSync(thread);
  rmSync(thread);
  const recall = await nodes.send(R, 'recall');
  const refusedRef = JSON.stringify([R.roleId, first.handle.round.sessionId, 1, first.handle.vendorSessionId]);
  const record = await nodes.until(() => nodes.row('execution.resumeRefused', refusedRef) ?? expect.fail('no refusal yet'), 10_000, 'resumeRefused record');
  const id = record.attemptId as string, refused = nodes.row('occupancy.attempt', id);
  expect(record).toMatchObject({ generation: 2, error: { code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' } });
  // Authenticated notSent with an unconsumed permit: attempt and reservation released, the letter back in the queue.
  await nodes.until(() => expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'released' }), 10_000, 'refused attempt released');
  const launch = nodes.launchRecord(refused.tree.launchId);
  expect(launch).toMatchObject({ phase: 'rejected', refusal: { code: 'NOT_FOUND', location: 'execution.resume.sessionMissing' } });
  expect(nodes.row('budget.permitUse', launch.launch.permit.permitId)).toBeUndefined();
  expect(nodes.row('budget.reservation', launch.launch.permit.intentId)).toMatchObject({ state: 'released' });
  const delivery = roundDeliveryRef(recall, R);
  expect(nodes.row(delivery.domain, delivery.id)).toMatchObject({ state: 'queued' });
  const items = () => nodes.rows('owner-inbox.item').filter(row => row.value.sourceId === id);
  expect(items()).toHaveLength(1);
  expect(items()[0]!.value).toMatchObject({ kind: 'execution.invalidReport', status: 'open' });
  for (const part of [id, '执行机上的厂商找不到原会话', '来信已放回队列']) expect(items()[0]!.value.body).toContain(part);
  const attemptsOf = (role: typeof R) => nodes.rows('occupancy.attempt').filter(row => row.value.binding.round.role.roleId === role.roleId);
  const reservationsOf = (role: typeof R) => nodes.rows('budget.reservation').filter(row => row.value.permit.binding.round.role.roleId === role.roleId);
  const counts = () => [attemptsOf(R).length, reservationsOf(R).length, nodes.events(driver).filter(entry => entry.event === 'refused').length];
  expect(counts()).toEqual([2, 2, 1]);
  return { R, M, first, thread, saved, recall, refusedRef, id, attemptsOf, reservationsOf, counts, items };
}

type RefusedSetup = Awaited<ReturnType<typeof setupRefusedHandle>>;

function assertRefusedReused(nodes: Live, driver: 'codex' | 'agy' | 'claude', setup: RefusedSetup) {
  const { M, first, attemptsOf, reservationsOf, counts, items } = setup;
  // M's schedules add nothing beside their rounds: no owner item, no reservation without its attempt.
  expect(nodes.rows('owner-inbox.item').filter(row => attemptsOf(M).some(entry => entry.id === row.value.sourceId))).toEqual([]);
  expect(reservationsOf(M)).toHaveLength(attemptsOf(M).length);
  expect(counts()).toEqual([2, 2, 1]);
  expect(items()).toHaveLength(1);
  expect(nodes.events(driver).filter(entry => entry.event === 'started').map(entry => entry.thread).sort())
    .toEqual([first.handle.vendorSessionId, nodes.rows('execution.vendorRound').find(row => row.value.round.role.roleId === M.roleId)!.value.vendorSessionId].sort());
}

// The vendor lost the first thread of seat R. Each schedule of R must reuse the refusal: immediate,
// reconnect, five-second retry, and restarted world host. A second seat M on the same executor gives each
// schedule a visible round so the test waits for M's reply instead of a timer.
export async function refusalImmediateCase(nodes: Live, driver: 'codex' | 'agy' | 'claude') {
  const setup = await setupRefusedHandle(nodes, driver);
  await nodes.send(setup.R, 'later');
  await nodes.round(setup.M, 'recall');
  assertRefusedReused(nodes, driver, setup);
}

export async function refusalReconnectCase(nodes: Live, driver: 'codex' | 'agy' | 'claude') {
  const setup = await setupRefusedHandle(nodes, driver);
  await nodes.send(setup.R, 'later');
  await nodes.stop(nodes.x);
  await nodes.start(nodes.x);
  await nodes.connectPeer();
  await nodes.round(setup.M, 'recall');
  assertRefusedReused(nodes, driver, setup);
}

export async function refusalRetryCase(nodes: Live, driver: 'codex' | 'agy' | 'claude') {
  const setup = await setupRefusedHandle(nodes, driver);
  await nodes.send(setup.R, 'later');
  // With the executor down, M's schedule arms the 5s retry; reconnect drives R and the clock retry drives both seats.
  await nodes.stop(nodes.x);
  await nodes.send(setup.M, 'recall');
  await nodes.until(() => expect(nodes.timers()).toContain(5000), 10_000, '5s retry timer');
  await nodes.start(nodes.x);
  await nodes.connectPeer();
  const marker = nodes.replies(setup.M).length;
  expect(await nodes.advance(5000)).toContain(5000);
  // M's own round may wait for the restarted executor to show M's old tree; each further retry is one more step of the clock.
  await nodes.until(async () => {
    if (nodes.replies(setup.M).length === marker && nodes.timers().includes(5000)) await nodes.advance(5000);
    expect(nodes.replies(setup.M)).toHaveLength(marker + 1);
  }, 15_000, 'marker reply after retry');
  await nodes.settled(nodes.replies(setup.M).at(-1)!.round.attemptId);
  assertRefusedReused(nodes, driver, setup);
}

export async function refusalRestartCase(nodes: Live, driver: 'codex' | 'agy' | 'claude') {
  const setup = await setupRefusedHandle(nodes, driver);
  await nodes.send(setup.R, 'later');
  // A restarted world host schedules R from its own startup.
  await nodes.restart(nodes.w);
  if (nodes.timers().includes(5000)) await nodes.advance(5000);
  await nodes.round(setup.M, 'recall');
  // Startup recovery can launch R slightly before connectPeer() finishes, arming a 5s retry that stays in
  // deferred on the controlled clock. Advance it until cleared and let M finish a round so R's connected run settles.
  await nodes.until(async () => {
    if (nodes.timers().includes(5000)) {
      await nodes.advance(5000);
      await nodes.round(setup.M, 'recall');
    }
    expect(nodes.timers()).not.toContain(5000);
  }, 8000, 'startup retry timer cleared');
  assertRefusedReused(nodes, driver, setup);
}

// After the owner restores the thread and resumes dispatch, one round checks the original handle, takes both queued
// letters, and lifts the refusal.
export async function refusalRepairCase(nodes: Live, driver: 'codex' | 'agy' | 'claude') {
  const { R, first, thread, saved, recall, refusedRef, attemptsOf } = await setupRefusedHandle(nodes, driver);
  const later = await nodes.send(R, 'later');
  writeFileSync(thread, saved);
  const dispatch = nodes.row('occupancy.dispatch', R.roleId);
  expect(await nodes.cli(['occupancy', 'resume'], R, {}, { expectedVersion: dispatch?.version ?? 0 })).toMatchObject({ status: 'applied' });
  const checked = await nodes.until(() => {
    const reply = nodes.replies(R).at(-1)!;
    expect(reply.round.attemptId).not.toBe(first.id);
    return reply;
  }, 15_000, 'checked reply after resume');
  expect(checked.body).toBe('word: 青柠');
  expect(attemptsOf(R)).toHaveLength(3);
  const verified = nodes.row('execution.vendorRound', checked.round.attemptId);
  expect(verified).toMatchObject({ vendorSessionId: first.handle.vendorSessionId, vendorConnectionGeneration: 2 });
  expect(nodes.events(driver).filter(entry => entry.event === 'turn').at(-1)).toMatchObject({ thread: first.handle.vendorSessionId,
    inputs: [expect.objectContaining({ messageId: recall }), expect.objectContaining({ messageId: later })] });
  // The next round finds the handle proven and lifts the refusal; it resumes the same session again.
  const next = await nodes.round(R, 'recall');
  expect(nodes.row('execution.resumeRefused', refusedRef)).toBeUndefined();
  expect(next).toMatchObject({ reply: 'word: 青柠', handle: { vendorSessionId: first.handle.vendorSessionId, vendorConnectionGeneration: 3 } });
  expect(attemptsOf(R)).toHaveLength(4);
}
