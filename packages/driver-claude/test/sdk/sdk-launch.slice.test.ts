import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { expect, it, onTestFinished, vi } from 'vitest';
import { startClaude } from '../../src/sdk.js';

const { queries } = vi.hoisted(() => ({ queries: [] as { close(): void }[] }));
vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...sdk, query: (...args: Parameters<typeof sdk.query>) => {
    const live = sdk.query(...args);
    queries.push(live);
    return live;
  } };
});

it.each([
  { scope: 'query' as const, remainingUsd: 0.5 },
  { scope: 'query' as const, remainingUsd: 0.25 },
  undefined,
])('records the real SDK argv for a new query with budget %j', async apiBudget => {
  const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
  const site = { deviceId: 'device', instanceId: 'instance' };
  const header = (requestId: string) => ({ requestId, sender: site, receiver: site, protocolMajor: 1,
    connectionGeneration: 1, engineLaunchId: 'engine' });
  const output = new PassThrough({ objectMode: true });
  const cwd = mkdtempSync(join(tmpdir(), 'rawdesk-i17-sdk-'));
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('USERPROFILE', cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const prompt = 'This local test prompt must be absent from launch evidence.';
  let sequence = 0;
  const launch = vi.fn((options: { args: string[] }) => ({ events: new EventEmitter(), output: output as AsyncIterable<TreeOutput>,
    killed: false, exitCode: null, kill: () => true, endInput: async () => {} }));
  const session = startClaude({ cwd, configDir: cwd, executable: process.execPath, model: 'model',
    environment: {}, systemPrompt: prompt, ...(apiBudget && { apiBudget }) }, '00000000-0000-4000-8000-000000000009', {
    tree, header, launch, acknowledge: async () => {},
    async write(frame) {
      const message = JSON.parse(Buffer.from(frame.bytesBase64, 'base64').toString('utf8'));
      const subtype = message.request?.subtype;
      if (subtype !== 'initialize' && subtype !== 'mcp_set_servers') return;
      const response = subtype === 'initialize'
        ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: [] }
        : { added: ['rawdesk'], removed: [], errors: {} };
      const line = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
      output.write({ kind: 'tree.output', tree, header: header(message.request_id), stream: 'stdout',
        bytesBase64: Buffer.from(line + '\n').toString('base64'), sequence: ++sequence, continued: false } satisfies TreeOutput);
    },
  }, { record: async () => 'new', disconnected: () => {}, answered: async () => {},
    permission: async () => ({ behavior: 'deny', message: 'test transport' }) });
  const drained = session.finished.catch(() => {});
  try {
    await session.publishRawdeskMcp('http://127.0.0.1:1234/mcp');
    const launchArgs = session.launchEvidence()?.args;
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch.mock.calls[0]![0].args).not.toContain('--safe-mode');
    expect(launchArgs).toEqual([
      ...(apiBudget ? ['--max-budget-usd=' + apiBudget.remainingUsd] : []), '--disallowedTools=AskUserQuestion', '--setting-sources=', '--strict-mcp-config',
      '--permission-mode=bypassPermissions', '--allow-dangerously-skip-permissions',
      '--system-prompt-snapshot', 'off', '--replay-user-messages', '--settings', '{"autoMemoryEnabled":false}',
    ]);
    expect(JSON.stringify(launchArgs)).not.toContain(prompt);
  } finally {
    queries.pop()!.close();
    output.end();
    await drained;
  }
});
