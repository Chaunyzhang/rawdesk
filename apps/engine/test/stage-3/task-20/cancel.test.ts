import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { expect, it } from 'vitest';
import { listenLocal, engineAt, socketDirectory } from '@rawdesk/device-transport/local';

it('preserves the original command ID and unknown effect when the writer has received a cancelled command', async () => {
  const root = mkdtempSync(join(tmpdir(), 'rd-s3-20-ipc-'));
  const instance = { deviceId: 'd', instanceId: 'c' }, endpoint = { instanceRoot: join(root, 'c'), instanceId: 'c' };
  mkdirSync(endpoint.instanceRoot);
  writeFileSync(join(endpoint.instanceRoot, 'local-identity.json'), JSON.stringify({ instance, key: randomBytes(32).toString('hex') }));
  const sockets = socketDirectory(endpoint), stop = new AbortController();
  const received = Promise.withResolvers<void>(), closed = Promise.withResolvers<void>();
  const calls: string[] = [];
  const server = await listenLocal(endpoint, 'writer', async function* (frame, _source, signal) {
    calls.push(frame.request.commandId);
    received.resolve();
    await once(signal, 'abort');
    closed.resolve();
  });
  try {
    const client = engineAt(endpoint, 'writer');
    const command = { method: 'conversation.send', protocolMajor: 1, commandId: 'original', target: { ...instance, companyId: 'company' },
      params: { conversationId: 'desk', body: 'test', messageId: 'message' } } as const;
    await expect(client.command(command, AbortSignal.abort())).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
    const pending = client.command(command, stop.signal);
    await received.promise;
    stop.abort();
    await expect(pending).resolves.toMatchObject({ status: 'needsReconciliation', error: { code: 'EFFECT_UNKNOWN', correlationId: 'original' } });
    await closed.promise;
    expect(calls).toEqual(['original']);
  } finally {
    stop.abort(); await server.close();
    rmSync(sockets, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true });
  }
});
