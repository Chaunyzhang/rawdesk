import { expect } from 'vitest';
import { roundDeliveryRef } from '@rawdesk/conversations/delivery';
import type { Live } from '../slice-3g-18/live.js';

// Before the permit is spent, the vendor resumes another session. The executor returns an authenticated notSent receipt:
// nothing reached the vendor, the permit stays unspent and the letter goes back to the queue.
export async function mismatchRefusalCase(nodes: Live, driver: 'codex' | 'agy') {
  const role = await nodes.spawn(await nodes.registerAccount(driver), driver);
  const first = await nodes.round(role, 'remember 青柠');
  nodes.mode(driver, 'mismatch');
  const letter = await nodes.send(role, 'recall');
  const refusedRef = JSON.stringify([role.roleId, first.handle.round.sessionId, 1, first.handle.vendorSessionId]);
  const record = await nodes.until(() => nodes.row('execution.resumeRefused', refusedRef) ?? expect.fail('no receipt yet'), 10_000, 'resumeRefused record');
  expect(record.error).toMatchObject({ code: 'PEER_IDENTITY_MISMATCH', location: 'execution.resume.vendorSessionId' });
  const id = record.attemptId as string;
  await nodes.until(() => expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'released' }), 10_000, 'refused attempt released');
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
}
