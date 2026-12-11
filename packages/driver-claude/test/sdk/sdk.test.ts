import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { expect, it, vi } from 'vitest';
import { claudeMaxBudgetUsd } from '../../src/capabilities.js';
import { startClaude, type SessionConfig } from '../../src/sdk.js';

const { query, initializationResult, setMcpServers } = vi.hoisted(() => {
  const initializationResult = vi.fn(async () => ({}));
  const setMcpServers = vi.fn(async (_servers: unknown) => ({ added: ['rawdesk'], errors: {} }));
  const query = vi.fn((_request: { prompt: AsyncIterable<unknown>; options: Options }) => ({
    initializationResult, setMcpServers, async *[Symbol.asyncIterator]() {},
  }));
  return { query, initializationResult, setMcpServers };
});
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query }));

it('checks the holder file identity and records actual safe launch flags before publishing MCP on the SDK query', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'rawdesk-claude-task8-'));
  try {
    const info = await stat(cwd, { bigint: true });
    const config: SessionConfig = { cwd, model: 'main-model', systemPrompt: 'Use /fixture/skills/review/2.',
      executable: '/fixture/claude', configDir: '/fixture/config', environment: {},
      workspaceIdentity: { workspace: { ownerDeviceId: 'desk', rootId: 'work', relativePath: '.' },
        volumeId: String(info.dev), fileId: String(info.ino) }, apiBudget: { remainingUsd: 0.25, scope: 'session', baselineUsd: 0.75 } };
    const launch = vi.fn(() => ({
      events: new EventEmitter(), output: (async function* () {})(), killed: false, exitCode: null,
      kill: vi.fn(), endInput: async () => {},
    }));
    const port = { tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 },
      launch, header: vi.fn(), write: vi.fn(), acknowledge: vi.fn() };
    const callbacks = { record: vi.fn(), disconnected: vi.fn(), answered: vi.fn(), permission: vi.fn() };
    const session = startClaude(config, 'session', port, callbacks);
    const request = query.mock.lastCall![0];
    expect(request.options).toMatchObject({ strictMcpConfig: true, settingSources: [], mcpServers: {},
      extraArgs: { 'system-prompt-snapshot': 'off', 'replay-user-messages': null }, maxBudgetUsd: 1,
      settings: { autoMemoryEnabled: false } });
    expect(request.options.systemPrompt).toMatchObject({ append: config.systemPrompt });
    const args = ['--append-system-prompt', config.systemPrompt, '--strict-mcp-config', '--setting-sources=',
      '--system-prompt-snapshot', 'off', '--settings', '{"autoMemoryEnabled":false,"includeGitInstructions":false}', '--max-budget-usd=1'];
    request.options.spawnClaudeCodeProcess!({ command: config.executable, args, cwd, env: {}, signal: new AbortController().signal });
    expect(() => request.options.spawnClaudeCodeProcess!({ command: config.executable, args,
      cwd: '/private/tmp', env: {}, signal: new AbortController().signal })).toThrow('identity changed');
    expect(launch).toHaveBeenCalledTimes(1);
    await session.publishRawdeskMcp('http://127.0.0.1:1234/mcp');
    expect(initializationResult.mock.invocationCallOrder[0]).toBeLessThan(setMcpServers.mock.invocationCallOrder[0]!);
    expect(setMcpServers).toHaveBeenCalledWith({ rawdesk: { type: 'http', url: 'http://127.0.0.1:1234/mcp' } });
    session.send('00000000-0000-4000-8000-000000000001', 'begin');
    const sent = await request.prompt[Symbol.asyncIterator]().next();
    expect(sent.value).toMatchObject({ type: 'user', session_id: 'session', message: { content: 'begin' } });
    await session.finished;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it('sets a query-scoped API limit and leaves platform admission in charge when vendor scope is unknown', () => {
  expect(claudeMaxBudgetUsd({ remainingUsd: 0.25, scope: 'query' })).toBe(0.25);
  expect(claudeMaxBudgetUsd(undefined)).toBeUndefined();
});

it('starts Claude with the role’s MCP servers, naming credentials by variable so argv and launch records carry no value', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'rawdesk-claude-mcp-'));
  try {
    const config: SessionConfig = { cwd, systemPrompt: 'p', executable: '/fixture/claude', configDir: '/fixture/config',
      environment: { RAWDESK_MCP_A: 'ghp_secret' }, toolServers: [
        { name: 'github', transport: 'stdio', command: 'gh-mcp', args: [], env: [{ name: 'TOKEN', variable: 'RAWDESK_MCP_A' }] },
        { name: 'figma', transport: 'http', url: 'https://x/mcp', headers: [{ name: 'Authorization', variable: 'RAWDESK_MCP_B', prefix: 'Bearer ' }] },
      ] };
    const launch = vi.fn(() => ({ events: new EventEmitter(), output: (async function* () {})(), killed: false, exitCode: null,
      kill: vi.fn(), endInput: async () => {} }));
    const port = { tree: { launchId: 'launch', treeId: 'tree', treeGeneration: 1 }, launch, header: vi.fn(), write: vi.fn(), acknowledge: vi.fn() };
    const session = startClaude(config, 'session', port, { record: vi.fn(), disconnected: vi.fn(), answered: vi.fn(), permission: vi.fn() });
    const request = query.mock.lastCall![0];
    // figma's credential did not reach the process, so it is left out.
    expect(request.options.mcpServers).toEqual({ github: { type: 'stdio', command: 'gh-mcp', args: [], env: { TOKEN: '${RAWDESK_MCP_A}' } } });
    expect(request.options.env).toMatchObject({ RAWDESK_MCP_A: 'ghp_secret' });
    const mcpConfig = JSON.stringify({ mcpServers: request.options.mcpServers });
    request.options.spawnClaudeCodeProcess!({ command: config.executable, args: ['--mcp-config', mcpConfig, '--strict-mcp-config'], cwd,
      env: {}, signal: new AbortController().signal });
    expect(session.launchEvidence()?.args).toEqual(['--strict-mcp-config']);
    expect(mcpConfig).not.toContain('ghp_secret');
    await session.finished;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
