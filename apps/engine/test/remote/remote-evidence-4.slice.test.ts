import { expect, it } from 'vitest';
import { live, liveSuite } from '../slice-3g-18/live.js';

liveSuite();

// After the input was taken in the original session, Claude's reply and result name another session.
// The world host takes none of it: no reply, no terminal, and the round keeps the original handle.
it('does not take a Claude reply from another session after the input', ctx => live(ctx, async nodes => {
  const role = await nodes.spawn(await nodes.registerAccount('claude'), 'claude');
  const first = await nodes.round(role, 'remember 青柠');
  nodes.mode('claude', 'other-session');
  await nodes.send(role, 'recall');
  const other = await nodes.until(() => nodes.events('claude').find(entry => entry.event === 'otherSession') ?? expect.fail('not yet'), 10_000, 'claude otherSession event');
  const id = nodes.row('occupancy.current', role.roleId).attemptId as string;
  expect(id).not.toBe(first.id);
  // The world host saw the input taken in the original session before the other session spoke.
  await nodes.until(() => expect(nodes.row('occupancy.attempt', id)).toMatchObject({ state: 'inRound', inputState: 'consumed' }), 10_000, 'consumed input state');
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
