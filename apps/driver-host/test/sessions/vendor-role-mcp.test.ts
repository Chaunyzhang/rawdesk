import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { openRoundDigest } from '@rawdesk/contracts/harness';
import type { MCPConnection } from '@rawdesk/contracts/driver';
import type { ToolServer } from '@rawdesk/contracts/organization';
import { expect, it } from 'vitest';
import { HostedSessions } from '../../src/sessions.js';
import { vendorSession, type VendorBoot } from '../../src/vendor-session.js';
import { device, header, setup } from './fixtures.js';

// The servers the world host handed over for this round: one whose credential the engine injects, one whose command is
// on no computer, and one the engine already left out. The values are test values only.
const notes: ToolServer = { name: 'notes', transport: 'stdio', command: process.execPath, args: ['--version'],
  env: [{ name: 'NOTES_TOKEN', credentialRef: 'ref' }] };
const missing: ToolServer = { name: 'missing', transport: 'stdio', command: 'rd-no-such-mcp-command', args: [] };
const billing: MCPConnection = { name: 'billing', source: 'role', state: 'notConnected', reason: 'notGranted', detail: 'billing' };

// One agy round through the production vendor session against a fake agy on the tree sockets. The engine injects the
// granted value under the variable the world host named.
async function agyRound(mcp: Pick<VendorBoot['config'], 'mcpServers' | 'mcpWithheld'>) {
  const root = await mkdtemp(join(tmpdir(), 'rd-vmcp-'));
  const socketsDir = socketDirectory({ instanceRoot: root, instanceId: 'vmcp' });
  const { open, tree, workspace } = setup('editor', 'fixture');
  const { accountRef } = open.permit.binding;
  const boot: VendorBoot = { open, registration: { ...device, engineLaunchId: 'engine' }, cwd: root, sockets: socketsDir,
    challenge: { kind: 'tree.challenge', tree, header: header('challenge'), challenge: 'nonce' },
    checkpoint: join(root, 'data', 'host', 'driver.json'), wrapperPath: join(root, 'empty-bin'), credentialNames: { ref: 'MCP_SECRET_TEST' },
    workspaceIdentity: { workspace, volumeId: 'device', fileId: 'test' }, config: { executable: '/fixture', configDir: root,
      systemPrompt: '', model: 'model', settingsVersion: '1', driverVersion: 'fixture', ...mcp,
      account: { version: 1, accountRef, registration: { execution: device, authMode: 'subscription', driverId: 'agy', configRef: 'fixture' } } } };
  const negotiated = { ...open, kind: 'driver.openRoundV2', parameterDigest: openRoundDigest(open) };
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  const queuedFrames: string[] = [];
  let outputSocket: Socket | undefined;
  let seq = 0;
  const sessionNew = Promise.withResolvers<{ mcpServers: unknown[] }>();
  const opened = Promise.withResolvers<Record<string, any>>();
  function sendFrame(frame: object) {
    const line = JSON.stringify({ kind: 'tree.output', tree, header: header('out-' + ++seq), sequence: seq,
      stream: 'stdout', continued: false, bytesBase64: Buffer.from(JSON.stringify(frame) + '\n').toString('base64') }) + '\n';
    if (outputSocket) outputSocket.write(line);
    else queuedFrames.push(line);
  }
  async function listen(leaf: string, serve: (socket: Socket) => void) {
    const server = createServer(s => {
      sockets.add(s);
      s.once('close', () => sockets.delete(s));
      s.on('error', () => s.destroy());
      serve(s);
    });
    servers.push(server);
    server.listen(localIpcPath(socketsDir, leaf));
    await once(server, 'listening');
  }
  let session: Awaited<ReturnType<typeof vendorSession>> | undefined;
  try {
    await listen('input-ack.sock', s => createInterface({ input: s }).on('line', line => {
      const packet = JSON.parse(line) as { kind?: string; bytesBase64?: string };
      if (packet.kind !== 'tree.stdin' || !packet.bytesBase64) return;
      const msg = JSON.parse(Buffer.from(packet.bytesBase64, 'base64').toString('utf8')) as { id?: unknown; method?: string; params?: any };
      if (msg.method === 'initialize') sendFrame({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1,
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } });
      else if (msg.method === 'session/new') {
        sessionNew.resolve(msg.params);
        sendFrame({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'session-A', models: { currentModelId: 'model', availableModels: [] } } });
      }
    }));
    await listen('output.sock', s => createInterface({ input: s }).once('line', () => {
      outputSocket = s;
      for (const line of queuedFrames.splice(0)) s.write(line);
    }));
    session = await vendorSession(boot, new HostedSessions('agy', 'fixture', 'host'), async <T>(method: string, params?: unknown) => {
      if (method === 'launch') return 'http://127.0.0.1/mcp' as T;
      // The engine injects the granted value under the variable the world host named.
      if (method === 'credentials') return { MCP_SECRET_TEST: 'test-value' } as T;
      if (method === 'consume') return 'consumed' as T;
      if (method === 'report') {
        const frame = params as { kind?: string };
        if (frame.kind === 'driver.checkpoint')
          return { open: negotiated, issued: { ...negotiated, originalRequestId: open.header.requestId } } as T;
        if (frame.kind === 'driver.roundOpenedV2') opened.resolve(frame);
      }
      return {} as T;
    }, reason => { throw reason; });
    await session.open(boot);
    return { handed: (await sessionNew.promise).mcpServers, report: await opened.promise };
  } finally {
    await session?.close().catch(() => {});
    for (const s of sockets) s.destroy();
    await Promise.all(servers.filter(server => server.listening).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(socketsDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}

it('an agy round gets the injected value in its chosen server and reports every server in the opened settings', async () => {
  const { handed, report } = await agyRound({ mcpServers: [notes, missing], mcpWithheld: [billing] });
  expect(handed).toEqual([
    { name: 'rawdesk', type: 'http', url: 'http://127.0.0.1/mcp', headers: [] },
    { name: 'notes', command: process.execPath, args: ['--version'], env: [{ name: 'NOTES_TOKEN', value: 'test-value' }] },
  ]);
  expect(report.settings.mcpServers).toEqual([
    { name: '*', source: 'vendorGlobal', state: 'unknown', reason: 'cannotDisable' },
    billing,
    { name: 'missing', source: 'role', state: 'notConnected', reason: 'commandNotFound', detail: 'rd-no-such-mcp-command' },
    { name: 'notes', source: 'role', state: 'submitted' },
  ]);
  expect(JSON.stringify(report)).not.toContain('test-value');
});

it('reports no MCP servers to an engine from before MCP selection, which sends neither field', async () => {
  const { handed, report } = await agyRound({});
  expect(handed).toEqual([{ name: 'rawdesk', type: 'http', url: 'http://127.0.0.1/mcp', headers: [] }]);
  expect(report.settings).not.toHaveProperty('mcpServers');
});
