import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { expect, it, onTestFinished, vi } from 'vitest';
import { startClaude } from '../../../src/sdk.js';

const { queries } = vi.hoisted(() => ({ queries: [] as { close(): void }[] }));
vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...sdk, query: (...args: Parameters<typeof sdk.query>) => {
    const live = sdk.query(...args);
    queries.push(live);
    return live;
  } };
});

// The real SDK builds the CLI command line; the fake CLI behind the launch port only answers initialize.
it.each([['high'], [undefined]])('passes the selected effort %s to the Claude CLI and records it in launch evidence', async reasoningEffort => {
  const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
  const site = { deviceId: 'device', instanceId: 'instance' };
  const header = (requestId: string) => ({ requestId, sender: site, receiver: site, protocolMajor: 1,
    connectionGeneration: 1, engineLaunchId: 'engine' });
  const output = new PassThrough({ objectMode: true });
  const cwd = mkdtempSync(join(tmpdir(), 'rawdesk-i23-effort-'));
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('USERPROFILE', cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  let sequence = 0;
  // The fake CLI exits as soon as the SDK closes its input, so the test does not wait out the SDK's kill timer.
  const events = new EventEmitter();
  const exit = () => { setImmediate(() => events.emit('exit', 0, null)); return true; };
  const launch = vi.fn((_options: { args: string[] }) => ({ events, output: output as AsyncIterable<TreeOutput>,
    killed: false, exitCode: null, kill: exit, endInput: async () => { exit(); } }));
  const session = startClaude({ cwd, configDir: cwd, executable: process.execPath, model: 'claude-sonnet-x',
    environment: {}, systemPrompt: 'prompt', ...(reasoningEffort && { reasoningEffort }) }, '00000000-0000-4000-8000-000000000023', {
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
    const argv = launch.mock.calls[0]![0].args;
    const evidence = session.launchEvidence()!.args;
    if (reasoningEffort) {
      expect(argv).toContain('--effort=high');
      expect(evidence).toContain('--effort=high');
    } else {
      expect(argv.filter(arg => arg.startsWith('--effort'))).toEqual([]);
      expect(evidence.filter(arg => arg.startsWith('--effort'))).toEqual([]);
    }
  } finally {
    queries.pop()!.close();
    output.end();
    await drained;
  }
});
