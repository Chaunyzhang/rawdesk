import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { BroadcastChannel, MessageChannel } from 'node:worker_threads';
import { expect, it } from 'vitest';
import { serveWriterCommands, type WorldCommand } from '../../src/runtime/writer-commands.js';

it.each(['peerManagedTool', 'managedTool'])('keeps disconnect available during a pending %s observation', async action => {
  const { port1, port2 } = new MessageChannel();
  const observed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const handler: WorldCommand = async command => {
    if (command.params.action === action) { observed.resolve(); await release.promise; }
    return command.params.action;
  };
  serveWriterCommands(new Map([['runtime.writerControl', handler]]), () => undefined, {
    db: new DatabaseSync(':memory:'), committed: new BroadcastChannel(randomUUID()), sockets: new Set(), pending: new Map(),
    state: { closing: false, active: true, relinquished: false }, collection: { async close() { closed.resolve(); } },
    walMaintenance: { async close() {} },
  }, port1);
  const post = (id: number, name: string) => port2.postMessage({ id, input: { command: {
    commandId: String(id), method: 'runtime.writerControl', params: { action: name },
  } } });
  const controller = new AbortController();
  try {
    post(1, action);
    await observed.promise;
    const next = once(port2, 'message', { signal: controller.signal });
    post(2, 'peerDisconnected');
    expect((await next)[0]).toEqual({ id: 2, result: 'peerDisconnected' });
  } finally {
    controller.abort();
    release.resolve();
    port2.postMessage(null);
    await closed.promise;
    port2.close();
  }
});
