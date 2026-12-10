import { getEventListeners, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { connectWithSignal } from '@rawdesk/device-transport/local';

let dir: string;
let path: string;
let server: Server;
const accepted = new Set<Socket>();

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'connect-signal-'));
  path = join(dir, 's.sock');
  server = createServer(socket => { accepted.add(socket); socket.once('close', () => accepted.delete(socket)); });
  server.listen(path);
  await once(server, 'listening');
});

afterEach(async () => {
  for (const socket of accepted) socket.destroy();
  await new Promise(resolve => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

it('removes its abort listener when the socket closes', async () => {
  const lifetime = new AbortController();
  for (let i = 0; i < 20; i++) {
    const socket = connectWithSignal({ path }, lifetime.signal);
    await once(socket, 'connect');
    socket.destroy();
    await once(socket, 'close');
  }
  expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0);
});

it('destroys an open socket with an AbortError when the signal aborts', async () => {
  const lifetime = new AbortController();
  const socket = connectWithSignal({ path }, lifetime.signal);
  await once(socket, 'connect');
  const failed = once(socket, 'error');
  lifetime.abort(new Error('writer closing'));
  const [error] = await failed;
  expect(error).toMatchObject({ name: 'AbortError', code: 'ABORT_ERR', cause: lifetime.signal.reason });
  expect(socket.destroyed).toBe(true);
});

it('destroys the socket at once under an already aborted signal', async () => {
  const socket = connectWithSignal({ path }, AbortSignal.abort());
  const [error] = await once(socket, 'error');
  expect(error).toMatchObject({ name: 'AbortError' });
  expect(socket.destroyed).toBe(true);
});
