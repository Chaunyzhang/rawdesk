import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import { openRoundDigest, type RoleMcpServer } from '@rawdesk/contracts/harness';
import type { TreeOutput } from '@rawdesk/contracts/tree';
import * as sdk from '@rawdesk/driver-claude/sdk';
import { CheckpointFile } from '../../src/checkpoint.js';
import { claudeEnvironment } from '../../src/claude-host.js';
import type { EngineConnection } from '../../src/engine-link.js';
import { HostedSession, type HolderConfig } from '../../src/session.js';
import { claudeProtocol, HostedSessions } from '../../src/sessions.js';
import { device, header, setup } from './fixtures.js';

// A hosted Claude session whose SDK is replaced: the test keeps what the session handed to setMcpServers,
// feeds the CLI's stdout lines itself and keeps the reports the engine got.
async function hosted(resolved: Partial<HolderConfig>) {
  const dir = await mkdtemp(join(tmpdir(), 'rd-claude-role-mcp-'));
  const { seat, tree, open, workspace, permit } = setup('A', sdk.claudeDriverVersion);
  const store = await CheckpointFile.load(join(dir, 'state'), tree, 1, 'vendor-A', { testSkipSync: true });
  onTestFinished(async () => { await store.release(); vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });
  const launch = vi.fn(() => ({ events: new EventEmitter(), output: (async function* () {})(), killed: false,
    exitCode: null, kill: () => false, endInput: async () => {} }));
  let callbacks: Parameters<typeof sdk.startClaude>[3];
  const published: [string, readonly RoleMcpServer[] | undefined][] = [];
  const evidence = { sdkVersion: sdk.claudeDriverVersion, cwd: dir, args: [], promptDigest: 'a'.repeat(64) };
  vi.spyOn(sdk, 'startClaude').mockImplementation((config, _id, port, handlers) => {
    callbacks = handlers;
    port.launch({ command: config.executable, args: [], cwd: dir, env: {}, signal: new AbortController().signal });
    return { finished: new Promise<void>(() => {}), launchEvidence: () => evidence, send() {},
      async publishRawdeskMcp(url, servers) { published.push([url, servers]); } };
  });
  const config = { executable: process.execPath, cwd: dir, configDir: dir, tree, environment: {}, systemPrompt: '', model: 'model',
    grantVersion: 1, driverVersion: sdk.claudeDriverVersion, settingsVersion: 'config', accountConfigVersion: '1', accountRef: permit.binding.accountRef,
    workspaceIdentity: { workspace, volumeId: 'v', fileId: 'f' }, ...resolved };
  const session = new HostedSession(store, { proxy: { tree, header, launch, write: vi.fn(), acknowledge: vi.fn() },
    pipe: { hasUnreadOutput: () => false, detach: async () => {} }, registration: async () => ({ ...device, engineLaunchId: 'engine' }),
    resolve: async () => config, consumePermit: async () => 'consumed' as const, admit: vi.fn(), bindWrapperDispatch: undefined,
    rawdeskMcpUrl: async () => 'http://localhost/rawdesk', modelUsageDifferences: vi.fn(),
    opening: launched => ({ session: { tree, driverLaunchId: 'host', vendorInstanceId: seat.vendorInstanceId }, launch: launched,
      runtime: { execution: device, driverId: 'claude', platform: 'test', authMode: 'subscription', configurationDigest: 'b'.repeat(64) } }) }, 'host');
  const opens = new Map<string, typeof open>();
  const endpoint = await new HostedSessions('driver', sdk.claudeDriverVersion, 'host').bind(store, seat, 1, claudeProtocol(session), {
    issuedOpen: async id => { const original = opens.get(id); return original && { ...original, kind: 'driver.openRoundV2', originalRequestId: id }; },
    consumePermit: async () => 'consumed' as const, execution: () => undefined,
  });
  const reports: { kind: string }[] = [];
  const connection: EngineConnection = { local: device, peer: device, generation: 1, engineLaunchId: 'engine',
    async deliver(report) { reports.push(report); if (report.kind === 'driver.checkpoint') return {}; } };
  await endpoint.handshake(connection, { kind: 'driver.handshake', tree, header: header('connect', 1), challenge: 'q' });
  let sequence = 0;
  return {
    published, reports,
    begin() {
      const body = { ...open, header: header('open-1', 1) };
      const frame = { ...body, parameterDigest: openRoundDigest(body) };
      opens.set('open-1', frame);
      return endpoint.open(connection, frame);
    },
    output(body: object) {
      const line = JSON.stringify({ uuid: 'raw-' + ++sequence, session_id: 'vendor-A', ...body });
      const frame: TreeOutput = { tree, header: header('raw'), kind: 'tree.output', stream: 'stdout', sequence,
        continued: false, bytesBase64: Buffer.from(line + '\n').toString('base64') };
      return callbacks.record(frame);
    },
  };
}

it('a Claude round hands the planned servers to setMcpServers and reports what init says of them', async () => {
  const servers: RoleMcpServer[] = [{ name: 'notes', transport: 'stdio', command: '/fixture/notes-mcp', args: [], env: { NOTES_TOKEN: 'test-value' } }];
  const withheld = [{ name: 'billing', source: 'role' as const, state: 'notConnected' as const, reason: 'notGranted' as const, detail: 'cred-billing' }];
  const h = await hosted({ roleMcp: { servers, withheld } });
  await h.begin();
  expect(h.published).toEqual([['http://localhost/rawdesk', servers]]);
  await h.output({ type: 'system', subtype: 'init', model: 'model', mcp_servers: [{ name: 'rawdesk', status: 'connected' }, { name: 'notes', status: 'connected' }] });
  const opened = h.reports.find(report => report.kind === 'driver.roundOpenedV2');
  expect(opened).toMatchObject({ settings: { mcpServers: [withheld[0], { name: 'notes', source: 'role', state: 'connected' }] } });
  expect(JSON.stringify(opened)).not.toContain('test-value');
});

it('starts the Claude CLI so that it gives a local MCP server only the basic login variables of its environment', () => {
  expect(claudeEnvironment('/tree/bin', '/tree/bin/rawdesk', { RAWDESK_SESSION_TOKEN: 'test-token', CLAUDE_CODE_MCP_ALLOWLIST_ENV: '0' }))
    .toEqual({ PATH: '/tree/bin', RAWDESK_CLI: '/tree/bin/rawdesk', RAWDESK_SESSION_TOKEN: 'test-token', CLAUDE_CODE_MCP_ALLOWLIST_ENV: '1' });
});
