import { expect, it, vi } from 'vitest';
import type { WorldAddress } from '@rawdesk/contracts/base';

vi.mock('electron', () => ({ app: { once: vi.fn(), getPath: vi.fn() }, nativeImage: {}, shell: { openExternal: vi.fn() } }));

const { agentLogin } = await import('../../src/main/agents.js');

const world: WorldAddress = { deviceId: 'dev-1', instanceId: 'inst-1', worldId: 'world-1' };

function engine(answers: unknown[]) {
  const queries: { params: Record<string, unknown> }[] = [];
  const commands: { method: string }[] = [];
  const client = {
    instance: { deviceId: world.deviceId, instanceId: world.instanceId },
    query: async (request: { params: Record<string, unknown> }) => { queries.push(request); return answers.shift(); },
    command: async (request: { method: string }) => { commands.push(request); return {}; },
  };
  return { shell: { client: async () => client as never }, queries, commands };
}

const quiet = () => new AbortController().signal;

it('opens the agent’s own sign-in page and asks again with the flow until the agent reports it signed in', async () => {
  const { shell, queries, commands } = engine([
    { flowId: 'f1', status: 'pending', url: 'https://auth.example/sign-in' },
    { flowId: 'f1', status: 'pending' },
    { flowId: 'f1', status: 'completed' },
  ]);
  const opened: string[] = [];
  const result = await agentLogin(shell, world, 'codex', quiet(), {
    platform: 'darwin', openUrl: async (url) => { opened.push(url); },
    openTerminal: async () => { throw new Error('a browser sign-in must not open a terminal'); },
    wait: async () => {},
  });
  expect(result).toEqual({ ok: true, value: true });
  expect(opened).toEqual(['https://auth.example/sign-in']);
  expect(queries.slice(1).map(q => q.params.flowId)).toEqual(['f1', 'f1']);
  expect(commands.map(c => c.method)).toEqual(['agents.rescan']);
});

it('reports a failed or timed-out browser sign-in as still signed out, and opens only web pages', async () => {
  const failed = engine([{ flowId: 'f2', status: 'pending', url: 'file:///etc/passwd' }, { flowId: 'f2', status: 'failed' }]);
  const opened: string[] = [];
  const result = await agentLogin(failed.shell, world, 'claude', quiet(), {
    platform: 'darwin', openUrl: async (url) => { opened.push(url); }, wait: async () => {},
  });
  expect(result).toMatchObject({ ok: false, error: { code: 'ACCOUNT_LOGIN_REQUIRED' } });
  expect(opened).toEqual([]);

  let clock = 0;
  const stuck = engine(Array.from({ length: 10 }, () => ({ flowId: 'f3', status: 'pending' })));
  const timedOut = await agentLogin(stuck.shell, world, 'claude', quiet(), {
    platform: 'darwin', openUrl: async () => {}, waitMs: 3000, pollMs: 1000, now: () => clock, wait: async () => { clock += 1000; },
  });
  expect(timedOut).toMatchObject({ ok: false, error: { code: 'ACCOUNT_LOGIN_REQUIRED' } });
  expect(stuck.commands.map(c => c.method)).toEqual(['agents.rescan']);
});
