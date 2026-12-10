import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir, userInfo } from 'node:os';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { startClaude } from '../../src/sdk.js';

const { query } = vi.hoisted(() => ({ query: vi.fn(async function* (_request: { options: Options }) {}) }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }));

it('uses the system login and only passes an explicit configuration root for a custom account', async () => {
  const { username } = userInfo();
  const home = mkdtempSync(join(tmpdir(), 'rawdesk-i17-claude-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });
  const custom = join(home, 'custom');
  const environment = { HOME: '/other-home', USER: 'other', LOGNAME: 'other', CLAUDE_CONFIG_DIR: '/other', MARKER: 'allowed' };
  for (const configDir of [join(home, '.claude'), custom]) {
    const session = startClaude({ configDir, environment, cwd: home, executable: join(home, 'claude'), systemPrompt: '', model: 'model' },
      'session', { tree: { launchId: 'tree', treeId: 'tree', treeGeneration: 1 }, header: vi.fn(), launch: vi.fn(),
        write: vi.fn(), acknowledge: vi.fn() }, { record: vi.fn(), answered: vi.fn(), disconnected: vi.fn(), permission: vi.fn() });
    await session.finished;
    const env = query.mock.lastCall![0].options.env;
    expect(env).toEqual({ HOME: home, USER: username, LOGNAME: username, DISABLE_AUTOUPDATER: '1', MARKER: 'allowed',
      ...(configDir === custom && { CLAUDE_CONFIG_DIR: configDir }) });
  }
  expect(environment.CLAUDE_CONFIG_DIR).toBe('/other');
});
