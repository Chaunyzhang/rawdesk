import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import { serveSharedHost } from '../../src/shared-host.js';
import * as vendorSessionMod from '../../src/vendor-session.js';
import { setup } from './fixtures.js';

afterEach(() => vi.restoreAllMocks());

const session = { open: vi.fn(), close: vi.fn(), disconnect: vi.fn() };

it('detaches the engine link from a live vendor session on guardian IPC loss', async () => {
  vi.spyOn(vendorSessionMod, 'vendorSession').mockResolvedValue(session as never);
  const carrier = new EventEmitter();
  const { open } = setup('editor', 'run');
  const registration = { driverId: 'codex', execution: open.header.receiver };
  const on = vi.spyOn(process, 'on').mockImplementation(carrier.on.bind(carrier) as typeof process.on);
  const once = vi.spyOn(process, 'once').mockImplementation(carrier.once.bind(carrier) as typeof process.once);
  try { serveSharedHost('shared', registration.execution.instanceId); }
  finally { on.mockRestore(); once.mockRestore(); }
  carrier.emit('message', { treeId: open.tree.launchId, message: { method: 'open', open,
    config: { driverVersion: 'v', account: { registration } } } });
  await new Promise(resolve => setImmediate(resolve));
  expect(session.open).toHaveBeenCalledOnce();
  carrier.emit('disconnect');
  await new Promise(resolve => setImmediate(resolve));
  expect(session.close).not.toHaveBeenCalled();
  expect(session.disconnect).toHaveBeenCalledOnce();
});
