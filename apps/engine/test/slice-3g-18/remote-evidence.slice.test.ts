import { expect, it } from 'vitest';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import { live, liveSuite } from './live.js';

liveSuite();

// The second remote round of a seat meets a vendor that does not keep to the original session.

// Before the permit is spent, the vendor resumes another session. The executor returns an authenticated notSent receipt:
// nothing reached the vendor, the permit stays unspent and the letter goes back to the queue.
it.concurrent.for(['codex', 'agy'] as const)('returns the letter when %s resumes another session before the input', { timeout: 30_000 }, (driver, ctx) => live(ctx, async nodes => {
  const role = await nodes.spawn(await nodes.registerAccount(driver), driver);
  const first = await nodes.round(role, 'remember 青柠');
  nodes.mode(driver, 'mismatch');
  const letter = await nodes.send(role, 'recall');
  const refusedRef = JSON.stringify([role.roleId, first.handle.round.sessionId, 1, first.handle.vendorSessionId]);
  const record = await nodes.until(() => nodes.row('execution.resumeRefused', refusedRef) ?? expect.fail('no receipt yet'));
  expect(record.error).toMatchObject({ code: 'PEER_IDENTITY_MISMATCH', location: 'execution.resume.vendorSessionId' });
  const id = record.attemptId as string;
  await nodes.until(() => expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'released' }));
  const launch = nodes.launchRecord(nodes.row('occupancy.attempt', id).tree.launchId);
  expect(launch).toMatchObject({ phase: 'rejected', refusal: { code: 'PEER_IDENTITY_MISMATCH' } });
  expect(nodes.row('budget.permitUse', launch.launch.permit.permitId)).toBeUndefined();
  expect(nodes.row('budget.reservation', launch.launch.permit.intentId)).toMatchObject({ state: 'released' });
  expect(nodes.row('execution.peerReceipt', id)).toMatchObject({ state: 'rejected' });
  expect(nodes.events(driver).filter(entry => entry.event !== 'instructions').slice(-2).map(entry => entry.event)).toEqual(['process', 'mismatched']);
  const delivery = roundDeliveryRef(letter, role);
  expect(nodes.row(delivery.domain, delivery.id)).toMatchObject({ state: 'queued' });
  expect(nodes.row(delivery.domain, delivery.id).round).toBeUndefined();
  const items = nodes.rows('owner-inbox.item').filter(row => row.value.sourceId === id);
  expect(items.map(row => row.value.body)).toEqual([expect.stringContaining('执行机上的厂商续开的不是原会话')]);
  expect(items[0]!.value.body).toContain('来信已放回队列');
  expect(nodes.replies(role).map(reply => reply.body)).toEqual(['noted']);
}));

// After the input was taken in the original session, Claude's reply and result name another session.
// The world host takes none of it: no reply, no terminal, and the round keeps the original handle.
it.concurrent('does not take a Claude reply from another session after the input', ctx => live(ctx, async nodes => {
  const role = await nodes.spawn(await nodes.registerAccount('claude'), 'claude');
  const first = await nodes.round(role, 'remember 青柠');
  nodes.mode('claude', 'other-session');
  await nodes.send(role, 'recall');
  const other = await nodes.until(() => nodes.events('claude').find(entry => entry.event === 'otherSession') ?? expect.fail('not yet'));
  const id = nodes.row('occupancy.current', role.roleId).attemptId as string;
  expect(id).not.toBe(first.id);
  // The world host saw the input taken in the original session before the other session spoke.
  await nodes.until(() => expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'inRound', inputState: 'consumed' }));
  expect(nodes.row('execution.vendorRound', id)).toMatchObject({ vendorSessionId: first.handle.vendorSessionId, vendorConnectionGeneration: 2 });
  expect(other.thread).not.toBe(first.handle.vendorSessionId);
  // A later round of another seat on the same executor shows the world host has processed what came after.
  const marker = await nodes.spawn(nodes.row('occupancy.current', role.roleId).accountRef, 'claude', undefined, 'Marker');
  nodes.mode('claude', 'normal');
  await nodes.round(marker, 'remember 柚子');
  expect(nodes.replies(role).map(reply => reply.body)).toEqual(['noted']);
  expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'inRound', inputState: 'consumed' });
  expect(nodes.row('occupancy.attempt', id).terminalSourceId).toBeUndefined();
  expect(JSON.stringify(nodes.rows('execution.finalEvidence'))).not.toContain(other.thread);
}), 30_000);
