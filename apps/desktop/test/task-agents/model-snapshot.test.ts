import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { agentModels, publishAgentModels } from '../../src/ui/shared/api/agents.js';

vi.mock('electron', () => ({ app: {}, nativeImage: {} }));
vi.mock('node:child_process', async importActual => ({
  ...await importActual<typeof import('node:child_process')>(),
  spawn: vi.fn(() => { throw new Error('a read must never launch Claude'); }),
}));

it('publishes one catalog for all menus, replacing stale, switched or removed logins', () => {
  const agent = { driverId: 'agy' };
  const models = { state: 'listed' as const, models: [{ model: 'A', efforts: ['high'], aliases: ['fast'], isDefault: true }] };
  publishAgentModels([{ agent, models }]);
  expect(agentModels('agy')).toEqual([{ id: 'A', name: 'A', efforts: ['high'], aliases: ['fast'], recommended: true }]);
  publishAgentModels([{ agent, models: { ...models, stale: true } }]);
  expect(agentModels('agy')).toEqual([]);
  publishAgentModels([{ agent, models: { ...models, models: [{ model: 'B', efforts: [] }] } }]);
  expect(agentModels('agy')?.map(m => m.id)).toEqual(['B']);
  publishAgentModels([]);
  expect(agentModels('agy')).toEqual([]);
});

it('compatibility IPC reads only the current config and never spawns on cache miss', async () => {
  const { spawn } = await import('node:child_process');
  const { agentModels: read } = await import('../../src/main/agents.js');
  const root = await mkdtemp(join(tmpdir(), 'rd-models-'));
  try {
    const driverId = 'claude';
    const registration = { driverId, configRef: 'current', authMode: 'subscription' };
    await writeFile(join(root, 'execution.json'), JSON.stringify({
      localAgents: [{ registration, state: 'available', executable: '/fixture/claude', configDir: '/fixture/login' }],
    }));
    expect(await read(root, driverId)).toEqual([]);
    const row = (model: string, stale: boolean) => ({ driverId, table: { state: 'listed', stale, models: [{ model }] } });
    for (const stale of [false, true]) {
      await writeFile(join(root, 'agent-models.json'), JSON.stringify({ entries: {
        previous: row('wrong-login', false), current: row('current-login', stale),
      } }));
      expect((await read(root, driverId)).map(m => m.id)).toEqual(stale ? [] : ['current-login']);
    }
    expect(spawn).not.toHaveBeenCalled();
  } finally { await rm(root, { recursive: true, force: true }); }
});
