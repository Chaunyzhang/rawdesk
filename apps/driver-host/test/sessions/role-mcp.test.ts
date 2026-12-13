import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { expect, it, onTestFinished, vi } from 'vitest';
import type { RoleMcpServer } from '@rawdesk/contracts/harness';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { withLoopback, findCommand, mcpLauncher, mcpReport, roleMcpPlan } from '../../src/role-mcp.js';
import { vendorAdapter } from '../../src/vendor-adapter.js';
import { header, setup } from './fixtures.js';

type Message = Record<string, any>;
const recordedAgy = JSON.parse(readFileSync(new URL('../../../../fixtures/provider-streams/agy/session.json', import.meta.url), 'utf8'));

// Two servers the role chose, credentials already in place (test values only).
const chosen: RoleMcpServer[] = [
  { name: 'notes', transport: 'stdio', command: '/fixture/notes-mcp', args: ['--serve'], env: { NOTES_TOKEN: 'test-value-1' } },
  { name: 'tracker', transport: 'http', url: 'https://tracker.invalid/mcp', headers: { Authorization: 'Bearer test-value-2' } },
];

// Drives the production adapter against a fake vendor: the test answers each request frame by frame.
function fakeVendor(driver: 'codex' | 'agy', mcpServers: readonly RoleMcpServer[],
  options: { url?: string; permissionMode?: string } = {}) {
  const { tree, permit } = setup('editor', 'fixture');
  const session = { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' };
  const faults: string[] = [];
  const outgoing: Message[] = [];
  let next = Promise.withResolvers<Message>();
  let sequence = 0;
  const adapter = vendorAdapter(driver, { rawdeskFault: reason => faults.push(reason), session, accountRef: permit.binding.accountRef, cwd: '/fixture', systemPrompt: '',
    url: 'http://localhost/rawdesk', ...options, milestone: async () => {}, report: () => {}, mcpServers,
    live() { throw Error('No execution in this test'); },
    async write(frame) { outgoing.push(frame); next.resolve(frame); next = Promise.withResolvers<Message>(); } });
  const receive = (frame: Message) => {
    const evidence = { header: header(String(++sequence)), sequence, sourceRef: 'wire/' + sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued: false,
      bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') }, evidence);
  };
  // The frame at this place in the order the adapter writes, whether already written or still to come.
  const written = async (index: number) => {
    while (outgoing.length <= index) await next.promise;
    return outgoing[index]!;
  };
  return { adapter, outgoing, receive, written, faults };
}

async function openAgy(mcpServers: readonly RoleMcpServer[]) {
  const vendor = fakeVendor('agy', mcpServers);
  const booting = vendor.adapter.initialize();
  vendor.receive({ ...recordedAgy.initialize, id: vendor.outgoing[0]!.id });
  const opening = await vendor.written(1);
  expect(opening).toMatchObject({ method: 'session/new' });
  vendor.receive({ jsonrpc: '2.0', id: opening.id, result: { sessionId: 'session-A' } });
  await booting;
  return { ...vendor, opening };
}

async function openCodex(mcpServers: readonly RoleMcpServer[], options?: { url: string; permissionMode: string }) {
  const vendor = fakeVendor('codex', mcpServers, options);
  const booting = vendor.adapter.initialize();
  vendor.receive({ id: vendor.outgoing[0]!.id, result: {} });
  const thread = await vendor.written(2);
  expect(thread).toMatchObject({ method: 'thread/start' });
  vendor.receive({ id: thread.id, result: { thread: { id: 'thread-A' } } });
  await booting;
  return { ...vendor, thread };
}

it('agy gets rawdesk and exactly the chosen servers in session/new, and its own global servers are reported as not closable', async () => {
  const { adapter, opening } = await openAgy(chosen);
  expect(opening.params.mcpServers).toEqual([
    { name: 'rawdesk', type: 'http', url: 'http://localhost/rawdesk', headers: [] },
    { name: 'notes', command: '/fixture/notes-mcp', args: ['--serve'], env: [{ name: 'NOTES_TOKEN', value: 'test-value-1' }] },
    { name: 'tracker', type: 'http', url: 'https://tracker.invalid/mcp', headers: [{ name: 'Authorization', value: 'Bearer test-value-2' }] },
  ]);
  expect(await adapter.mcpStatus()).toEqual([
    { name: 'notes', source: 'role', state: 'submitted' },
    { name: 'tracker', source: 'role', state: 'submitted' },
    { name: '*', source: 'vendorGlobal', state: 'unknown', reason: 'cannotDisable' },
  ]);
});

it('agy with nothing chosen gets only rawdesk', async () => {
  const { opening } = await openAgy([]);
  expect(opening.params.mcpServers).toEqual([{ name: 'rawdesk', type: 'http', url: 'http://localhost/rawdesk', headers: [] }]);
});

it('codex gets rawdesk and exactly the chosen servers as mcp_servers entries in the thread config', async () => {
  const { thread } = await openCodex(chosen);
  const servers = Object.fromEntries(Object.entries(thread.params.config).filter(([key]) => key.startsWith('mcp_servers.')));
  expect(servers).toEqual({
    'mcp_servers.rawdesk': { url: 'http://localhost/rawdesk', enabled: true },
    'mcp_servers.notes': { command: '/fixture/notes-mcp', args: ['--serve'], env: { NOTES_TOKEN: 'test-value-1' }, enabled: true },
    'mcp_servers.tracker': { url: 'https://tracker.invalid/mcp', http_headers: { Authorization: 'Bearer test-value-2' }, enabled: true },
  });
  const alone = await openCodex([]);
  expect(Object.keys(alone.thread.params.config).filter(key => key.startsWith('mcp_servers.'))).toEqual(['mcp_servers.rawdesk']);
});

it('codex reads each chosen server state from mcpServerStatus/list, page by page, and keeps error text out', async () => {
  const { adapter, outgoing, receive, written } = await openCodex(chosen);
  const asked = outgoing.length;
  const status = adapter.mcpStatus();
  const first = await written(asked);
  expect(first).toMatchObject({ method: 'mcpServerStatus/list', params: { threadId: 'thread-A' } });
  receive({ id: first.id, result: { data: [{ name: 'notes', runtimeStatus: 'connected' }, { name: 'rawdesk', runtimeStatus: 'connected' }],
    nextCursor: 'page-2' } });
  const second = await written(asked + 1);
  expect(second).toMatchObject({ method: 'mcpServerStatus/list', params: { threadId: 'thread-A', cursor: 'page-2' } });
  receive({ id: second.id, result: { data: [{ name: 'tracker', runtimeStatus: 'failed', toolsError: 'Bearer test-value-2 refused' }],
    nextCursor: null } });
  const report = await status;
  expect(report).toEqual([
    { name: 'notes', source: 'role', state: 'connected' },
    { name: 'tracker', source: 'role', state: 'failed', detail: 'failed' },
  ]);
  expect(JSON.stringify(report)).not.toContain('test-value');
});

it('codex reads unknown for each chosen server when the vendor refuses the status list', async () => {
  const { adapter, outgoing, receive, written } = await openCodex(chosen);
  const asked = outgoing.length;
  const status = adapter.mcpStatus();
  const request = await written(asked);
  receive({ id: request.id, error: { code: -32601, message: 'unknown method' } });
  expect(await status).toEqual([
    { name: 'notes', source: 'role', state: 'unknown' },
    { name: 'tracker', source: 'role', state: 'unknown' },
  ]);
});

const configured: ToolServer[] = [
  { name: 'notes', transport: 'stdio', command: 'notes-mcp', args: ['--serve'],
    env: [{ name: 'NOTES_TOKEN', credentialRef: 'cred-notes' }, { name: 'MODE', text: 'plain' }] },
  { name: 'tracker', transport: 'http', url: 'https://tracker.invalid/mcp', headers: [{ name: 'Authorization', credentialRef: 'cred-tracker' }] },
];

function binDir() {
  const dir = mkdtempSync(join(tmpdir(), 'rd-mcp-bin-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'notes-mcp'), '#!/bin/sh\n');
  chmodSync(join(dir, 'bin', 'notes-mcp'), 0o755);
  return dir;
}

it('puts each injected value in its server, starts a local one through the launcher, and keeps the engine-withheld servers', () => {
  const dir = binDir();
  const withheld = [{ name: 'billing', source: 'role' as const, state: 'notConnected' as const, reason: 'notGranted' as const, detail: 'cred-billing' }];
  const plan = roleMcpPlan({ mcpServers: configured, mcpWithheld: withheld }, {
    environment: { MCP_SECRET_A: 'test-notes', TRACKER_KEY: 'test-tracker' },
    names: { 'cred-notes': 'MCP_SECRET_A', 'cred-tracker': 'TRACKER_KEY' },
  }, { path: join(dir, 'bin'), cwd: dir });
  expect(plan).toEqual({ withheld, servers: [
    { name: 'notes', transport: 'stdio', command: process.execPath, args: [mcpLauncher, 'NOTES_TOKEN,MODE', 'notes-mcp', '--serve'],
      env: { NOTES_TOKEN: 'test-notes', MODE: 'plain' } },
    { name: 'tracker', transport: 'http', url: 'https://tracker.invalid/mcp', headers: { Authorization: 'test-tracker' } },
  ] });
  expect(mcpReport(plan, [{ name: 'tracker', source: 'role', state: 'connected' }]).map(item => item.name)).toEqual(['billing', 'tracker']);
});

it('leaves out a server whose credential has no value, with the remote reason when the remote side gave one', () => {
  const dir = binDir();
  const credentials = { environment: {}, names: { 'cred-notes': 'MCP_SECRET_A', 'cred-tracker': 'TRACKER_KEY' } };
  const search = { path: join(dir, 'bin'), cwd: dir };
  expect(roleMcpPlan({ mcpServers: configured }, credentials, search)).toEqual({ servers: [], withheld: [
    { name: 'notes', source: 'role', state: 'notConnected', reason: 'credentialUnavailable', detail: 'cred-notes' },
    { name: 'tracker', source: 'role', state: 'notConnected', reason: 'credentialUnavailable', detail: 'cred-tracker' },
  ] });
  const remote = roleMcpPlan({ mcpServers: configured }, { ...credentials,
    missing: [{ credentialRef: 'cred-notes', reason: 'grantChanged' }, { credentialRef: 'cred-tracker', reason: 'notGranted' }] }, search);
  expect(remote.withheld.map(item => item.reason)).toEqual(['grantChanged', 'notGranted']);
});

it('leaves out a stdio server whose command is not on this computer, and never installs it', () => {
  const dir = binDir();
  const plan = roleMcpPlan({ mcpServers: [configured[0]!] }, {
    environment: { MCP_SECRET_A: 'test-notes' }, names: { 'cred-notes': 'MCP_SECRET_A' },
  }, { path: join(dir, 'elsewhere'), cwd: dir });
  expect(plan).toEqual({ servers: [], withheld: [
    { name: 'notes', source: 'role', state: 'notConnected', reason: 'commandNotFound', detail: 'notes-mcp' },
  ] });
});

it('finds a command as the vendor would: by path from the working directory, or by name on an absolute PATH entry', () => {
  const dir = binDir();
  expect(findCommand('notes-mcp', { path: join(dir, 'bin'), cwd: dir, platform: 'darwin' })).toBe(true);
  expect(findCommand('./bin/notes-mcp', { path: '', cwd: dir, platform: 'darwin' })).toBe(true);
  // A relative PATH entry is skipped, as the vendor's spawn would not search it from the working directory either.
  expect(findCommand('notes-mcp', { path: relative(process.cwd(), join(dir, 'bin')), cwd: dir, platform: 'darwin' })).toBe(false);
  writeFileSync(join(dir, 'bin', 'plain-file'), '');
  expect(findCommand('plain-file', { path: join(dir, 'bin'), cwd: dir, platform: 'darwin' })).toBe(false);
});

it('leaves out a server whose settings or credential value hold ${, naming the setting and never the value', () => {
  const dir = binDir();
  const plan = roleMcpPlan({ mcpServers: configured }, {
    environment: { MCP_SECRET_A: 'test-${RAWDESK_SESSION_TOKEN}', TRACKER_KEY: 'test-tracker' },
    names: { 'cred-notes': 'MCP_SECRET_A', 'cred-tracker': 'TRACKER_KEY' },
  }, { path: join(dir, 'bin'), cwd: dir });
  expect(plan.withheld).toEqual([{ name: 'notes', source: 'role', state: 'notConnected', reason: 'unsafeValue', detail: 'env.NOTES_TOKEN' }]);
  expect(plan.servers.map(server => server.name)).toEqual(['tracker']);
  const args = roleMcpPlan({ mcpServers: [{ ...configured[0]!, args: ['--to=${HOME}'], env: [] }] }, { environment: {}, names: {} },
    { path: join(dir, 'bin'), cwd: dir });
  expect(args.withheld).toEqual([{ name: 'notes', source: 'role', state: 'notConnected', reason: 'unsafeValue', detail: 'args[0]' }]);
});

it('checks the internal MCP even with no role servers, without reporting private failure text', async () => {
  const { adapter, receive, outgoing, written, faults } = await openCodex([]);
  for (const tools of [{}, { tools_search: {}, tools_describe: {}, tools_call: {} }]) {
    const index = outgoing.length;
    const status = adapter.mcpStatus();
    const request = await written(index);
    receive({ id: request.id, result: { data: [{ name: 'rawdesk', runtimeStatus: 'connected', tools }] } });
    expect(await status).toEqual([]);
  }
  receive({ method: 'mcpServer/startupStatus/updated', params: {
    threadId: 'thread-A', name: 'rawdesk', status: 'failed', error: 'secret' } });
  expect(faults).toEqual(['missingDiscoveryTools', 'connectionFailed']);
});

it('requests and checks the collaboration catalog only for the read-only Codex tree endpoint', async () => {
  const url = 'http://127.0.0.1:51234/' + Buffer.alloc(32, 1).toString('base64url');
  const { adapter, thread, receive, outgoing, written, faults } = await openCodex(chosen, { url, permissionMode: 'read-only' });
  expect(thread.params.config['mcp_servers.rawdesk']).toMatchObject({
    url, http_headers: { 'X-RawDesk-Collaboration': '1' }, tools: { tools_collaborate: { approval_mode: 'approve' } },
  });
  expect(thread.params.config['mcp_servers.rawdesk'].tools).not.toHaveProperty('tools_call');
  for (const server of chosen) expect(thread.params.config['mcp_servers.' + server.name]).not.toHaveProperty('tools');
  const common = { tools_search: {}, tools_describe: {}, tools_call: {} };
  for (const tools of [common, { ...common, tools_collaborate: {} }]) {
    const index = outgoing.length;
    const status = adapter.mcpStatus();
    const request = await written(index);
    receive({ id: request.id, result: { data: [{ name: 'rawdesk', runtimeStatus: 'connected', tools }] } });
    await status;
    expect(faults).toEqual(['missingDiscoveryTools']);
  }
});

it('retains both sets of proxy exceptions for the child process', () => {
  const env = { NO_PROXY: 'a,localhost', no_proxy: 'b', HTTPS_PROXY: 'proxy' };
  expect(withLoopback(env)).toEqual({ HTTPS_PROXY: 'proxy', NO_PROXY: 'a,localhost,b,127.0.0.1,::1', no_proxy: 'a,localhost,b,127.0.0.1,::1' });
  expect(env.NO_PROXY).toBe('a,localhost');
});

it('bounds a stalled Codex MCP listing, ignores its late answer and accepts the next live status', async () => {
  const { adapter, outgoing, receive, written, faults } = await openCodex(chosen);
  vi.useFakeTimers();
  try {
    const offset = outgoing.length;
    const stalled = adapter.mcpStatus();
    const first = await written(offset);
    await vi.advanceTimersByTimeAsync(1501);
    expect((await stalled).map(item => item.state)).toEqual(['unknown', 'unknown']);
    expect(faults).toContain('statusUnavailable');
    const current = adapter.mcpStatus();
    const latest = await written(offset + 1);
    receive({ id: first.id, result: { data: [{ name: 'notes', runtimeStatus: 'failed' }] } });
    receive({ id: latest.id, result: { data: [{ name: 'notes', runtimeStatus: 'connected' }] } });
    expect((await current)[0]?.state).toBe('connected');
  } finally { vi.useRealTimers(); }
});
