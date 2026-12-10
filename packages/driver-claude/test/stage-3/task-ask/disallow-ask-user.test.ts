import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { expect, it, onTestFinished, vi } from 'vitest';
import { allowPreToolUse, preToolUseHooks } from '../../../src/pre-tool.js';
import { attachClaude } from '../../../src/reattach.js';
import { startClaude } from '../../../src/sdk.js';

const { queries, spawned } = vi.hoisted(() => ({ queries: [] as { close(): void }[], spawned: [] as string[][] }));
vi.mock('@anthropic-ai/claude-agent-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...sdk, query: (request: Parameters<typeof sdk.query>[0]) => {
    const spawn = request.options?.spawnClaudeCodeProcess;
    const live = sdk.query({ ...request, options: { ...request.options,
      ...(spawn && { spawnClaudeCodeProcess: (options: Parameters<typeof spawn>[0]) => { spawned.push(options.args); return spawn(options); } }) } });
    queries.push(live);
    return live;
  } };
});

const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
const site = { deviceId: 'desk', instanceId: 'instance' };
const header = (requestId: string) => ({
  requestId, sender: site, receiver: site, protocolMajor: 1, connectionGeneration: 1, engineLaunchId: 'engine',
});

function hasDisallowedAskUserQuestion(args: string[]): boolean {
  return args.some((arg, index) =>
    (arg.startsWith('--disallowedTools=') && arg.slice('--disallowedTools='.length).split(',').includes('AskUserQuestion')) ||
    (arg === '--disallowedTools' && (args[index + 1] ?? '').split(',').includes('AskUserQuestion')));
}

it('passes --disallowedTools containing AskUserQuestion on startClaude and records it in launchEvidence', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'rawdesk-claude-ask-'));
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('USERPROFILE', cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const output = new PassThrough({ objectMode: true });
  let sequence = 0;
  const events = new EventEmitter();
  const exit = () => { setImmediate(() => events.emit('exit', 0, null)); return true; };
  const child = vi.fn((_options: { args: string[] }) => ({
    events, output: output as AsyncIterable<TreeOutput>, killed: false, exitCode: null, kill: exit, endInput: async () => { exit(); },
  }));

  const queriesBefore = queries.length;
  const session = startClaude({ cwd, configDir: cwd, executable: process.execPath, environment: {}, systemPrompt: 'prompt' },
    '00000000-0000-4000-8000-000000000041', {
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
    }, {
      record: async () => 'new', disconnected: () => {}, answered: async () => {},
      permission: async () => ({ behavior: 'deny', message: 'test transport' }),
    });
  const drained = session.finished.catch(() => {});
  try {
    await session.publishRawdeskMcp('http://127.0.0.1:1234/mcp');
    const argv = child.mock.calls[0]![0].args;
    const evidenceArgs = session.launchEvidence()!.args;
    expect(hasDisallowedAskUserQuestion(argv)).toBe(true);
    expect(hasDisallowedAskUserQuestion(evidenceArgs)).toBe(true);
  } finally {
    while (queries.length > queriesBefore) queries.pop()!.close();
    output.end();
    await drained;
  }
});

it('passes --disallowedTools containing AskUserQuestion to SDK query on attachClaude', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'rawdesk-claude-reattach-ask-'));
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('USERPROFILE', cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const output = new PassThrough({ objectMode: true });
  const queriesBefore = queries.length;
  spawned.length = 0;
  const attached = attachClaude({ executable: process.execPath, cwd, systemPrompt: 'prompt' }, 'session-ask', {
    tree, header, output: output as AsyncIterable<TreeOutput>, write: async () => {}, acknowledge: async () => {},
    detach: async () => { output.end(); }, hasUnreadOutput: () => false,
  }, {
    hooks: preToolUseHooks(async () => allowPreToolUse()),
    record: async () => [], permission: async () => null, answered: async () => {}, disconnected: () => {}, io: work => work(),
  });
  void attached.initialized.catch(() => {});
  try {
    await vi.waitFor(() => expect(spawned).toHaveLength(1));
    expect(hasDisallowedAskUserQuestion(spawned[0]!)).toBe(true);
  } finally {
    while (queries.length > queriesBefore) queries.pop()!.close();
    await attached.detach();
    await attached.finished.catch(() => {});
    output.end();
  }
});
