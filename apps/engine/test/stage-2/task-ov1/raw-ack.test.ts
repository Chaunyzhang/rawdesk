import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { expect, it } from 'vitest';
import { waitForRawAck } from '../../../src/execution/open-round.js';

it('delivers a socket failure while checking an empty legacy receipt', async () => {
  const socket = new Duplex({ read() {}, write(_data, _encoding, done) { done(); } });
  const abort = new AbortController(), confirming = Promise.withResolvers<void>(), applied = Promise.withResolvers<boolean>();
  const failure = Error('lost ACK connection');
  const waiting = waitForRawAck(socket as Socket, {} as never, () => {
    confirming.resolve();
    return applied.promise;
  }, abort.signal);
  try {
    socket.push(null);
    await confirming.promise;
    expect(() => socket.emit('error', failure)).not.toThrow();
    await expect(waiting).rejects.toBe(failure);
  } finally { applied.resolve(true); abort.abort(); socket.destroy(); await waiting.catch(() => {}); }
});
