import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { openRoundDigest, type SessionObservation } from '@rawdesk/contracts/harness';
import { expect, it } from 'vitest';
import { HostedSessions } from '../../src/sessions.js';
import { vendorAdapter } from '../../src/vendor-adapter.js';
import { vendorSession, type VendorBoot } from '../../src/vendor-session.js';
import { device, header, setup } from './fixtures.js';

it('rejects a failed launch before claiming the permit or recording possiblySent', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wire-vendor-prepare-'));
  const { open, tree, workspace } = setup('editor', 'fixture');
  const { accountRef } = open.permit.binding;
  const boot: VendorBoot = { open, registration: { ...device, engineLaunchId: 'engine' }, cwd: root, sockets: root,
    challenge: { kind: 'tree.challenge', tree, header: header('challenge'), challenge: 'nonce' }, checkpoint: join(root, 'driver.json'),
    workspaceIdentity: { workspace, volumeId: 'device', fileId: 'test' }, config: { executable: '/fixture', configDir: root,
      systemPrompt: '', model: 'fixture', settingsVersion: '1', driverVersion: 'fixture', account: { version: 1, accountRef,
        registration: { execution: device, authMode: 'subscription', driverId: 'agy', configRef: 'fixture' } } } };
  const calls: string[] = [];
  const negotiated = { ...open, kind: 'driver.openRoundV2', parameterDigest: openRoundDigest(open) };
  let session: Awaited<ReturnType<typeof vendorSession>> | undefined;
  try {
    session = await vendorSession(boot, new HostedSessions('agy', 'fixture', 'host'), async <T>(method: string, params?: unknown) => {
      calls.push(method);
      if (method === 'launch') throw Error('Executable unavailable');
      if (method === 'credentials') return {} as T;
      if ((params as { kind?: string })?.kind === 'driver.checkpoint')
        return { open: negotiated, issued: { ...negotiated, originalRequestId: open.header.requestId } } as T;
      return {} as T;
    }, reason => { throw reason; });
    await expect(session.open(boot)).rejects.toThrow('Executable unavailable');
    expect(calls).toContain('launch');
    expect(calls).not.toContain('consume');
    const checkpoint = JSON.parse(await readFile(boot.checkpoint, 'utf8'));
    expect(checkpoint.admission).toBeUndefined();
    expect(checkpoint.protocolRound).toBeUndefined();
  } finally { await session?.close(); await rm(root, { recursive: true, force: true }); }
});

it('delivers complete Codex lines in continued output and tolerates a diagnostic or broken tail', async () => {
  const { tree } = setup('editor', 'fixture');
  const thread = Promise.withResolvers<string>();
  const outgoing: Record<string, unknown>[] = [];
  const adapter = vendorAdapter('codex', { session: { tree, vendorInstanceId: 'instance', driverLaunchId: 'host' },
    cwd: '/fixture', accountRef: 'fixture', systemPrompt: '', url: 'http://localhost/fixture',
    milestone: async () => {}, live() { throw Error('No live turn'); }, report() {},
    async write(frame) { outgoing.push(frame); if (frame.method === 'thread/start') thread.resolve(String(frame.id)); } });
  function output(sequence: number, text: string, continued: boolean) {
    const evidence = { header: header(String(sequence)), sourceRef: String(sequence), sequence, observedAtMs: sequence };
    adapter.observe({ kind: 'tree.output', tree, header: evidence.header, sequence, stream: 'stdout', continued,
      bytesBase64: Buffer.from(text).toString('base64') }, evidence);
  }
  const ready = adapter.initialize();
  output(1, JSON.stringify({ id: outgoing[0]!.id, result: {} }) + '\ndiagnostic\n{"id":', true);
  const id = await thread.promise;
  output(2, JSON.stringify(id) + ',"result":{"thread":{"id":"ready"}}}\n{unparsed', false);
  expect(await ready).toMatchObject({ sessionId: 'ready' });
});

it('attributes Antigravity child thinking to the invoking tool call in vendorSession', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rd-vt-'));
  const socketsDir = socketDirectory({ instanceRoot: root, instanceId: 'vt' });
  const { open, tree, workspace } = setup('editor', 'fixture');
  const { accountRef } = open.permit.binding;
  const boot: VendorBoot = { open, registration: { ...device, engineLaunchId: 'engine' }, cwd: root, sockets: socketsDir,
    challenge: { kind: 'tree.challenge', tree, header: header('challenge'), challenge: 'nonce' },
    checkpoint: join(root, 'data', 'host', 'driver.json'),
    workspaceIdentity: { workspace, volumeId: 'device', fileId: 'test' }, config: { executable: '/fixture', configDir: root,
      systemPrompt: '', model: 'model', settingsVersion: '1', driverVersion: 'fixture', account: { version: 1, accountRef,
        registration: { execution: device, authMode: 'subscription', driverId: 'agy', configRef: 'fixture' } } } };
  const negotiated = { ...open, kind: 'driver.openRoundV2', parameterDigest: openRoundDigest(open) };
  const servers: Server[] = [];
  const sockets = new Set<Socket>();
  const queuedFrames: string[] = [];
  let outputSocket: Socket | undefined;
  let seq = 0;
  const outputReady = Promise.withResolvers<void>();
  const promptSent = Promise.withResolvers<unknown>();
  const childStarted = Promise.withResolvers<void>();
  const thinkingReported = Promise.withResolvers<Extract<SessionObservation, { kind: 'driver.activity' }>>();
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
      const msg = JSON.parse(Buffer.from(packet.bytesBase64, 'base64').toString('utf8')) as { id?: unknown; method?: string };
      if (msg.method === 'initialize') sendFrame({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1,
        agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } } });
      else if (msg.method === 'session/new') sendFrame({ jsonrpc: '2.0', id: msg.id,
        result: { sessionId: 'session-A', models: { currentModelId: 'model', availableModels: [] } } });
      else if (msg.method === 'session/prompt') promptSent.resolve(msg.id);
    }));
    await listen('output.sock', s => createInterface({ input: s }).once('line', () => {
      outputSocket = s;
      for (const line of queuedFrames.splice(0)) s.write(line);
      outputReady.resolve();
    }));
    session = await vendorSession(boot, new HostedSessions('agy', 'fixture', 'host'), async <T>(method: string, params?: unknown) => {
      if (method === 'launch') return 'http://127.0.0.1/mcp' as T;
      if (method === 'credentials' || method === 'resource') return {} as T;
      if (method === 'consume') return 'consumed' as T;
      if (method === 'report') {
        const frame = params as { kind?: string };
        if (frame.kind === 'driver.checkpoint')
          return { open: negotiated, issued: { ...negotiated, originalRequestId: open.header.requestId } } as T;
        const report = params as SessionObservation;
        if (report.kind === 'driver.subagent' && report.event === 'start' && report.child.taskId === 'agy-child')
          childStarted.resolve();
        if (report.kind === 'driver.activity' && report.activity.kind === 'thinking')
          thinkingReported.resolve(report);
        return {} as T;
      }
      return {} as T;
    }, reason => { throw reason; });
    await session.open(boot);
    await outputReady.promise;
    await promptSent.promise;
    sendFrame({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-A',
      update: { sessionUpdate: 'tool_call', toolCallId: 'invoke-1', title: 'invoke_subagent', status: 'in_progress' } } });
    sendFrame({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'session-A',
      update: { sessionUpdate: 'tool_call_update', toolCallId: 'invoke-1', status: 'completed', rawOutput: { conversationId: 'agy-child' } } } });
    await childStarted.promise;
    sendFrame({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-child',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Step 1 ' } } } });
    sendFrame({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-child',
      update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Step 2' } } } });
    sendFrame({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'agy-child',
      update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } } } });
    const thinking = await thinkingReported.promise;
    expect(thinking).toMatchObject({ kind: 'driver.activity',
      activity: { kind: 'thinking', parentToolCallId: 'invoke-1', taskId: 'agy-child', durationMs: expect.any(Number) },
      body: 'Step 1 Step 2' });
  } finally {
    await session?.close().catch(() => {});
    for (const s of sockets) s.destroy();
    await Promise.all(servers.filter(server => server.listening).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
    await rm(socketsDir, { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});
