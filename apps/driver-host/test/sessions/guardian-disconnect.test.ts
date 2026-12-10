import { EventEmitter } from 'node:events';
import { expect, it, vi } from 'vitest';
import { serveSharedHost } from '../../src/shared-host.js';
import { setup } from '../stage-2/task-7/fixtures.js';

const session = vi.hoisted(() => ({ open: vi.fn(), close: vi.fn(), disconnect: vi.fn() }));
vi.mock('../../src/vendor-session.js', () => ({ vendorSession: async () => session }));

it('detaches the engine link from a live vendor session on guardian IPC loss', async () => {
  const carrier = new EventEmitter();
  const { open } = setup('editor', 'run');
  const registration = { driverId: 'codex', execution: open.header.receiver };
  vi.stubEnv('RAWDESK_INSTANCE_ID', registration.execution.instanceId);
  const on = vi.spyOn(process, 'on').mockImplementation(carrier.on.bind(carrier) as typeof process.on);
  const once = vi.spyOn(process, 'once').mockImplementation(carrier.once.bind(carrier) as typeof process.once);
  try { serveSharedHost('shared'); }
  finally { on.mockRestore(); once.mockRestore(); }
  try {
    carrier.emit('message', { treeId: open.tree.launchId, message: { method: 'open', open,
      config: { driverVersion: 'v', account: { registration } } } });
    await new Promise(resolve => setImmediate(resolve));
    expect(session.open).toHaveBeenCalledOnce();
    carrier.emit('disconnect');
    await new Promise(resolve => setImmediate(resolve));
    expect(session.close).not.toHaveBeenCalled();
    expect(session.disconnect).toHaveBeenCalledOnce();
  } finally { vi.unstubAllEnvs(); }
});
