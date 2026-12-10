import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { expect, it, onTestFinished, vi } from 'vitest';
import { attachClaude } from '../../../src/reattach.js';
import { startClaude } from '../../../src/sdk.js';

// The real SDK builds the CLI command line. The wrapper only records the argv it spawns with.
const { queries, notifySpawn, waitForSpawn } = vi.hoisted(() => {
  const waiters: ((args: string[]) => void)[] = [];
  return { queries: [] as { close(): void }[],
    notifySpawn(args: string[]) { waiters.shift()?.(args); },
    waitForSpawn() { return new Promise<string[]>(resolve => waiters.push(resolve)); },
  };
});
vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...sdk, query: (request: Parameters<typeof sdk.query>[0]) => {
    const spawn = request.options?.spawnClaudeCodeProcess;
    const live = sdk.query({ ...request, options: { ...request.options,
      ...(spawn && { spawnClaudeCodeProcess: (options: Parameters<typeof spawn>[0]) => { notifySpawn(options.args); return spawn(options); } }) } });
    queries.push(live);
    return live;
  } };
});

const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
const site = { deviceId: 'device', instanceId: 'instance' };
const header = (requestId: string) => ({ requestId, sender: site, receiver: site, protocolMajor: 1,
  connectionGeneration: 1, engineLaunchId: 'engine' });

function home() {
  const cwd = mkdtempSync(join(tmpdir(), 'rawdesk-i23-effort-'));
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('USERPROFILE', cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  return cwd;
}

// A new session through the fake CLI, which only answers initialize and the MCP publication.
async function launch(selected: { model?: string; reasoningEffort?: string }) {
  const cwd = home();
  const output = new PassThrough({ objectMode: true });
  let sequence = 0;
  // The fake CLI exits as soon as the SDK closes its input, so the test does not wait out the SDK's kill timer.
  const events = new EventEmitter();
  const exit = () => { setImmediate(() => events.emit('exit', 0, null)); return true; };
  const child = vi.fn((_options: { args: string[] }) => ({ events, output: output as AsyncIterable<TreeOutput>,
    killed: false, exitCode: null, kill: exit, endInput: async () => { exit(); } }));
  const session = startClaude({ cwd, configDir: cwd, executable: process.execPath, environment: {}, systemPrompt: 'prompt', ...selected },
    '00000000-0000-4000-8000-000000000023', {
      tree, header, launch: child, acknowledge: async () => {},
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
    return { argv: child.mock.calls[0]![0].args, evidence: session.launchEvidence()!.args };
  } finally {
    queries.pop()!.close();
    output.end();
    await drained;
  }
}

const flags = (args: string[], flag: string) => args.filter(arg => arg.startsWith(flag));

it.each([['high'], [undefined]])('passes the selected effort %s to the Claude CLI and records it in launch evidence', async reasoningEffort => {
  const { argv, evidence } = await launch({ model: 'claude-sonnet-x', ...(reasoningEffort && { reasoningEffort }) });
  expect(flags(argv, '--effort')).toEqual(reasoningEffort ? ['--effort=high'] : []);
  expect(flags(evidence, '--effort')).toEqual(reasoningEffort ? ['--effort=high'] : []);
});

// Ruling r7, items 2 and 3: the official default launches without --model, and Claude picks its own model.
it('launches a new session without --model for the official default and with it for a named model', async () => {
  expect(flags((await launch({})).argv, '--model')).toEqual([]);
  expect(flags((await launch({ model: 'claude-sonnet-x' })).argv, '--model')).toEqual(['--model=claude-sonnet-x']);
});

it('reattaches to the running CLI without --model for the official default and with it for a named model', async () => {
  const cwd = home();
  for (const model of [undefined, 'claude-sonnet-x']) {
    const output = new PassThrough({ objectMode: true });
    const queriesBefore = queries.length;
    let attached: ReturnType<typeof attachClaude> | undefined;
    try {
      const spawnArgs = waitForSpawn();
      attached = attachClaude({ executable: process.execPath, cwd, systemPrompt: 'prompt', ...(model && { model }) }, 'session', {
        tree, header, output: output as AsyncIterable<TreeOutput>, write: async () => {}, acknowledge: async () => {},
        detach: async () => { output.end(); }, hasUnreadOutput: () => false,
      }, {
        hooks: { PreToolUse: [{ hooks: [] }] }, record: async () => [], permission: async () => null, answered: async () => {}, disconnected: () => {}, io: work => work(),
      });
      void attached.initialized.catch(() => {});
      expect(flags(await spawnArgs, '--model')).toEqual(model ? ['--model=' + model] : []);
    } finally {
      while (queries.length > queriesBefore) queries.pop()!.close();
      await attached?.detach();
      await attached?.finished.catch(() => {});
      output.end();
    }
  }
});
