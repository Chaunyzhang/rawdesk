import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { announcePairing } from '../../../src/pairing-discovery.js';

const createSocket = vi.hoisted(() => vi.fn());
vi.mock('node:dgram', () => ({ createSocket }));

it.each(['win32', 'linux'] as const)('binds multicast on %s and joins on the configured interface', async platform => {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const socket = Object.assign(new EventEmitter(), {
    bind: vi.fn(() => socket.emit('listening')), addMembership: vi.fn(), setMulticastInterface: vi.fn(),
    setMulticastTTL: vi.fn(), close: vi.fn()
  });
  createSocket.mockReturnValue(socket);
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  try {
    const service = await announcePairing('192.0.2.10', 8443);
    try {
      expect(socket.bind.mock.calls).toEqual([platform === 'win32' ? [45836] : [45836, '239.255.82.68']]);
      expect(socket.addMembership).toHaveBeenCalledWith('239.255.82.68', '192.0.2.10');
      expect(socket.setMulticastInterface).toHaveBeenCalledWith('192.0.2.10');
    } finally { service.close(); }
  } finally { Object.defineProperty(process, 'platform', original); }
});
