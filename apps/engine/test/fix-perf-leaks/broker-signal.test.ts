import { getEventListeners, once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { expect, it, vi } from 'vitest';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { broker } from '../../src/execution/broker.js';
import type { Start } from '../../src/runtime/writer-config.js';

// The world writer's mail schedule reads the host through broker() under one signal that lives as long as
// the writer. Each finished call must leave nothing on that signal, or the socket and its reader stay
// reachable for the writer's whole life (an idle engine kept 4,525 of them, 220 MB, after 1.5 days).
it('leaves no abort listener on a long-lived signal after each broker call', async () => {
  const root = mkdtempSync(join(tmpdir(), 'broker-signal-'));
  const endpoint = { instanceId: 'dev-broker-signal', instanceRoot: root };
  const launch = 'launch-broker-signal';
  const path = localIpcPath(socketDirectory(endpoint), 'dispatch-' + launch + '.sock');
  const server = createServer(socket => {
    createInterface({ input: socket }).once('line', line => socket.end(JSON.stringify({ value: JSON.parse(line).n }) + '\n'));
  });
  server.listen(path);
  await once(server, 'listening');
  const lifetime = new AbortController();
  try {
    const options = { endpoint, launch } as unknown as Start;
    for (let n = 0; n < 50; n++) await expect(broker(options, { n }, lifetime.signal)).resolves.toBe(n);
    // The last socket is still closing when broker() returns; its listener goes with its close event.
    await vi.waitFor(() => expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0));
  } finally {
    lifetime.abort();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  }
});
