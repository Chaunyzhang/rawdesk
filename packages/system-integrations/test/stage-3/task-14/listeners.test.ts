import { expect, it, vi } from 'vitest';
import { listenerReader } from '../../../src/ports/listeners.js';

const address = { deviceId: 'device', instanceId: 'dev-instance' };
const signal = new AbortController().signal;

it('reports the actual macOS listener table, including both wildcard families and shared listeners', async () => {
  const reader = listenerReader({ platform: 'darwin', now: () => 456, macTable: async () => `
Proto Recv-Q Send-Q Local Address Foreign Address (state)
tcp4       0      0  *.8080                 *.*                    LISTEN
tcp4       0      0  *.8080                 *.*                    LISTEN
tcp6       0      0  *.8080                 *.*                    LISTEN
tcp6       0      0  ::1.443                 *.*                   LISTEN
tcp4       0      0  127.0.0.1.9090          *.*                    LISTEN
tcp4       0      0  127.0.0.1.9091          *.*                    ESTABLISHED
` });
  expect(await reader(address, 7, 'list', signal)).toMatchObject({
    holder: address, observedAtMs: 456, position: { target: address, connectionGeneration: 7, complete: true },
    listeners: [{ address: '0.0.0.0', port: 8080 }, { address: '::', port: 8080 },
      { address: '::1', port: 443 }, { address: '127.0.0.1', port: 9090 }],
  });
});

it.each(['win32', 'linux'] as const)('delegates to the native backend on %s and deduplicates its output', async platform => {
  const nativeTable = vi.fn(async () => [{ address: '127.0.0.1', port: 5000, pid: 20 },
    { address: '127.0.0.1', port: 5000, pid: 21 }]);
  const macTable = vi.fn();
  const snapshot = await listenerReader({ platform, nativeTable, macTable })(address, 1, 'native', signal);
  expect(nativeTable).toHaveBeenCalledOnce();
  expect(macTable).not.toHaveBeenCalled();
  expect(snapshot.listeners).toEqual([{ address: '127.0.0.1', port: 5000 }]);
});

it('distinguishes a successful empty table from command failure and an invalid port', async () => {
  const macTable = vi.fn(async () => '');
  const read = listenerReader({ platform: 'darwin', macTable });
  expect((await read(address, 1, 'empty', signal)).listeners).toEqual([]);
  macTable.mockRejectedValueOnce(new Error('Permission denied'));
  await expect(read(address, 1, 'denied', signal)).rejects.toMatchObject({ error: {
    code: 'EXTERNAL_UNAVAILABLE', correlationId: 'denied',
  } });
  macTable.mockResolvedValueOnce('tcp4 0 0 *.65536 *.* LISTEN');
  await expect(read(address, 1, 'invalid', signal)).rejects.toMatchObject({ error: {
    code: 'EXTERNAL_UNAVAILABLE', correlationId: 'invalid',
  } });
});
