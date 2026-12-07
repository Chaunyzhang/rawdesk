import { EventEmitter } from 'node:events';
import { expect, it } from 'vitest';
import { recycleHost } from '../../../src/recycle-host.js';
import { SharedTreePeer } from '../../../src/shared-tree-peer.js';
import { hostRequest } from '../../../src/version-host.js';

it('U06b completes recycle only on the replacement carrier and original adopt request', async () => {
  function carrier() {
    const sent = Promise.withResolvers<{ method: string; id: string }>();
    const peer = Object.assign(new EventEmitter(), { connected: true, disconnect() {},
      send(packet: { method: string; id: string }) { sent.resolve(packet); } });
    return { peer, sent: sent.promise };
  }
  const old = carrier(), next = carrier();
  const tree = new SharedTreePeer(old.peer);
  const interrupted = hostRequest(tree, 'adoptLive', 'adopted', {});
  await old.sent;
  tree.move(next.peer);
  const retired = interrupted.then(() => 'accepted', (error: Error) => error.message);
  expect(await Promise.race([retired, Promise.resolve().then(() => 'still waiting on old generation')]))
    .toBe('Host disconnected during adoptLive');

  const steps: string[] = [];
  const adoption = recycleHost({ vendor: 'claude', version: 'fixture' }, [{
    async releaseAtSafePoint() { steps.push('released'); return { sequence: 7 }; },
  }], {
    async startReplacement() {
      return { async reattach(cut) {
        steps.push(await hostRequest<string>(tree, 'adoptLive', 'adopted', { cut }));
      } };
    },
    async exitOldHost() { steps.push('retired'); },
  });
  const { id } = await next.sent;
  old.peer.emit('message', { method: 'adopted', id, result: 'old generation' });
  next.peer.emit('message', { method: 'adopted', id: 'other-request', result: 'other request' });
  next.peer.emit('message', { method: 'safePointReleased', id, result: 'prior step' });
  next.peer.emit('message', { method: 'adopted', id, result: 'current generation' });
  await adoption;
  expect(steps).toEqual(['released', 'current generation', 'retired']);
});
