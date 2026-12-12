import { expect, it, vi } from 'vitest';
import { startAgentInventory } from '../../src/agent-inventory.js';

vi.mock('../../src/login-shell.js', () => ({ refreshLoginShell: async () => {} }));
vi.mock('../../src/start.js', () => ({ startSupervisor: async () => ({
  config: { mode: 'executor' }, exited: Promise.resolve(),
}) }));
vi.mock('../../src/agent-inventory.js', () => ({ startAgentInventory: vi.fn() }));
vi.mock('@rawdesk/diagnostics/crash', () => ({ installCrashCapture: vi.fn() }));
vi.mock('@rawdesk/diagnostics/metrics', () => ({ startMetrics: vi.fn() }));

it('boots the executor entry without starting local discovery', async () => {
  const argv = process.argv;
  try {
    process.argv = [process.execPath, 'main.js', '--instance=i7-test'];
    for (const key of ['RAWDESK_INSTANCE', 'RAWDESK_INSTANCE_ID', 'RAWDESK_INSTANCE_ROOT']) vi.stubEnv(key, undefined);
    await import('../../src/main.js');
    expect(startAgentInventory).not.toHaveBeenCalled();
  } finally { process.argv = argv; vi.unstubAllEnvs(); }
});
