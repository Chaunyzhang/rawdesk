import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough } from 'node:stream';
import type { RoleMcpServer } from '@rawdesk/contracts/harness';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import { expect, it, onTestFinished, vi } from 'vitest';
import { claudeOpened } from '../../src/capabilities.js';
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

const tree = { launchId: 'launch', treeId: 'tree', treeGeneration: 1 };
const site = { deviceId: 'device', instanceId: 'instance' };
const header = (requestId: string) => ({ requestId, sender: site, receiver: site, protocolMajor: 1,
  connectionGeneration: 1, engineLaunchId: 'engine' });

// The real SDK against a fake CLI: the test answers initialize and mcp_set_servers on the CLI's stdout,
// and keeps each mcp_set_servers request the SDK wrote.
async function publish(servers?: readonly RoleMcpServer[]) {
  const output = new PassThrough({ objectMode: true });
  const cwd = mkdtempSync(join(tmpdir(), 'rd-claude-mcp-'));
  vi.stubEnv('HOME', cwd);
  vi.stubEnv('USERPROFILE', cwd);
  onTestFinished(() => { vi.unstubAllEnvs(); rmSync(cwd, { recursive: true, force: true }); });
  const asked: Record<string, unknown>[] = [];
  let sequence = 0;
  const session = startClaude({ cwd, configDir: cwd, executable: process.execPath, model: 'model', environment: {}, systemPrompt: '' },
    '00000000-0000-4000-8000-000000000010', {
      tree, header, acknowledge: async () => {},
      launch: () => {
        // The fake CLI exits as soon as it is told to stop, so closing the query does not wait out the SDK's grace period.
        const events = new EventEmitter();
        const exit = () => { queueMicrotask(() => events.emit('exit', 0, null)); return true; };
        return { events, output: output as AsyncIterable<TreeOutput>, killed: false, exitCode: null, kill: exit,
          endInput: async () => { exit(); } };
      },
      async write(frame) {
        const message = JSON.parse(Buffer.from(frame.bytesBase64, 'base64').toString('utf8'));
        const subtype = message.request?.subtype;
        if (subtype !== 'initialize' && subtype !== 'mcp_set_servers') return;
        if (subtype === 'mcp_set_servers') asked.push(message.request);
        const response = subtype === 'initialize'
          ? { commands: [], agents: [], models: [], account: {}, output_style: 'default', available_output_styles: [] }
          : { added: Object.keys(message.request.servers), removed: [], errors: {} };
        const line = JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response } });
        output.write({ kind: 'tree.output', tree, header: header(message.request_id), stream: 'stdout',
          bytesBase64: Buffer.from(line + '\n').toString('base64'), sequence: ++sequence, continued: false } satisfies TreeOutput);
      },
    }, { record: async () => 'new', disconnected: () => {}, answered: async () => {},
      permission: async () => ({ behavior: 'deny', message: 'test transport' }) });
  const drained = session.finished.catch(() => {});
  try {
    await (servers ? session.publishRawdeskMcp('http://127.0.0.1:1234/mcp', servers) : session.publishRawdeskMcp('http://127.0.0.1:1234/mcp'));
    return { asked, args: session.launchEvidence()?.args };
  } finally {
    queries.pop()!.close();
    output.end();
    await drained;
  }
}

it('hands Claude rawdesk and exactly the chosen servers in one setMcpServers, with no settings or other MCP config read', async () => {
  const { asked, args } = await publish([
    { name: 'notes', transport: 'stdio', command: '/fixture/notes-mcp', args: ['--serve'], env: { NOTES_TOKEN: 'test-value-1' } },
    { name: 'tracker', transport: 'http', url: 'https://tracker.invalid/mcp', headers: { Authorization: 'test-value-2' } },
  ]);
  expect(asked).toEqual([{ subtype: 'mcp_set_servers', servers: {
    notes: { type: 'stdio', command: '/fixture/notes-mcp', args: ['--serve'], env: { NOTES_TOKEN: 'test-value-1' } },
    tracker: { type: 'http', url: 'https://tracker.invalid/mcp', headers: { Authorization: 'test-value-2' } },
    rawdesk: { type: 'http', url: 'http://127.0.0.1:1234/mcp' },
  } }]);
  expect(args).toContain('--strict-mcp-config');
  expect(args).toContain('--setting-sources=');
  // The values go to the CLI on its input, never on its command line or in the launch record.
  expect(JSON.stringify(args)).not.toContain('test-value');
});

it('hands Claude only rawdesk when the role chose nothing', async () => {
  const { asked } = await publish();
  expect(asked).toEqual([{ subtype: 'mcp_set_servers', servers: { rawdesk: { type: 'http', url: 'http://127.0.0.1:1234/mcp' } } }]);
});

it('reports each chosen server with the state Claude gave in the init message, next to the ones left out', () => {
  const round = { role: { ...site, worldId: 'world', roleId: 'role' }, sessionId: 's', occupancyGeneration: 1, roundId: 'r', attemptId: 'a' };
  const context = { session: { tree, driverLaunchId: 'host', vendorInstanceId: 'cli' },
    runtime: { execution: site, driverId: 'claude', platform: 'darwin-arm64', authMode: 'subscription' as const, configurationDigest: 'digest' },
    launch: { sdkVersion: '1', cwd: '/fixture', args: [], promptDigest: 'p' } };
  const roleMcp = { servers: [{ name: 'notes' }, { name: 'tracker' }, { name: 'wiki' }, { name: 'search' }],
    withheld: [{ name: 'billing', source: 'role' as const, state: 'notConnected' as const, reason: 'notGranted' as const, detail: 'cred-billing' }] };
  const [opened] = claudeOpened(context, { workspaceIdentity: {} as never, accountRef: 'a', accountConfigVersion: '1', settingsVersion: 'v', roleMcp },
    { round, vendorSessionId: 'session', vendorConnectionGeneration: 1 }, 'open', { uuid: 'init', mcp_servers: [
      { name: 'rawdesk', status: 'connected' }, { name: 'notes', status: 'connected' }, { name: 'tracker', status: 'needs-auth' },
      { name: 'wiki', status: 'pending' },
    ] });
  expect(opened.settings?.mcpServers).toEqual([
    { name: 'billing', source: 'role', state: 'notConnected', reason: 'notGranted', detail: 'cred-billing' },
    { name: 'notes', source: 'role', state: 'connected' },
    { name: 'search', source: 'role', state: 'unknown' },
    { name: 'tracker', source: 'role', state: 'failed', detail: 'needs-auth' },
    { name: 'wiki', source: 'role', state: 'pending' },
  ]);
  const [plain] = claudeOpened(context, { workspaceIdentity: {} as never, accountRef: 'a', accountConfigVersion: '1', settingsVersion: 'v' },
    { round, vendorSessionId: 'session', vendorConnectionGeneration: 1 }, 'open', { uuid: 'init' });
  expect(plain.settings).not.toHaveProperty('mcpServers');
});
