import { Duplex } from 'node:stream';
import type { Socket } from 'node:net';
import { expect, it } from 'vitest';
import { waitForRawAck } from '../../../src/execution/open-round.js';

it('delivers a socket failure while waiting for a raw output ACK receipt', async () => {
  const socket = new Duplex({ read() {}, write(_data, _encoding, done) { done(); } });
  const failure = Error('lost ACK connection');
  const waiting = waitForRawAck(socket as Socket, {} as never);
  try {
    expect(() => socket.emit('error', failure)).not.toThrow();
    await expect(waiting).rejects.toBe(failure);
  } finally { socket.destroy(); await waiting.catch(() => {}); }
});

it('rejects when the proxy closes without returning a raw output ACK receipt', async () => {
  const socket = new Duplex({ read() {}, write(_data, _encoding, done) { done(); } });
  const waiting = waitForRawAck(socket as Socket, {} as never);
  try {
    socket.push(null);
    await expect(waiting).rejects.toThrow(/raw output ACK receipt/i);
  } finally { socket.destroy(); }
});
