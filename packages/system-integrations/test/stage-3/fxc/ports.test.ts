import { expect, it, vi } from 'vitest';
import { listenerReader } from '../../../src/ports/listeners.js';

it.each(['win32', 'linux'] as const)('cancels an in-flight native port read on %s', async platform => {
  const controller = new AbortController();
  const nativeTable = vi.fn((signal: AbortSignal) => new Promise<never>((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }));
  const reader = listenerReader({ platform, nativeTable });
  const result = reader({ deviceId: 'desk', instanceId: 'editing' }, 1, 'read-ports', controller.signal);
  expect(nativeTable).toHaveBeenCalledExactlyOnceWith(controller.signal);
  controller.abort();
  await expect(result).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE', correlationId: 'read-ports' } });
});
