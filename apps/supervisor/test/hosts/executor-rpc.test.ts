import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi, beforeAll } from 'vitest';
import type { InstanceAddress, WireCommandEnvelope, WorldAddress } from '@rawdesk/contracts/base';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode, type LanPorts } from '@rawdesk/device-transport/lan';
import { connectExecutorSession, listenLocal, localIpcPath, localFailure, socketDirectory, type LocalEndpoint } from '@rawdesk/device-transport/local';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { saveEntry } from '../../src/inventory.js';
import { startPairing } from '../../src/pairing.js';
import type { PeerLaunch } from '../../src/peer-executor.js';
import { executorSessionRpc } from '../../src/peer-rpc.js';
import { activePeerRpcWriter, peerRoundRoute } from '../../src/peer-round-route.js';
import { installLocalIdentity } from '../../src/start.js';
import { identity } from '../support/lan-fixture.js';

interface StagedWorld {
  options: { endpoint: LocalEndpoint };
  close(): Promise<void>;
}

type RelayHandlers = ReadonlyMap<string, (command: WireCommandEnvelope) => Promise<unknown>>;

interface ExecutorFixtureApi {
  A: WorldAddress;
  execution: InstanceAddress;
  host: InstanceAddress;
  secret: string;
  mcpSecret: string;
  sha(value: string | Buffer): string;
  proofWorld(root: string, world: WorldAddress): StagedWorld;
  pairPorts(store: StagedWorld, peers: readonly PeerIdentity[]): Pick<LanPorts, 'read' | 'reconnect' | 'require' | 'changed' | 'exchange' | 'observe' | 'disconnect'>;
  launchFor(): PeerLaunch;
  hostSession(store: StagedWorld, handlers: RelayHandlers): {
    peerRpcLink(): unknown;
    [method: string]: ((value: Record<string, unknown>) => Promise<unknown>) | (() => unknown);
  };
}

interface CliToolApi {
  sessionExecutionMode(endpoint: LocalEndpoint): 'executor' | 'world';
  sessionTarget(command: WireCommandEnvelope, roleJson: string): WireCommandEnvelope['target'];
  runToolCli(
    connect: () => Promise<{ instance: InstanceAddress; call(command: WireCommandEnvelope): Promise<unknown> }>,
    argv: readonly string[],
    env: Record<string, string>,
    executor: boolean,
  ): Promise<unknown>;
}

const repo = fileURLToPath(new URL('../../../../', import.meta.url));
let fixtureApi!: ExecutorFixtureApi;
let cliToolApi!: CliToolApi;
let cliWireFn!: (wire: unknown) => boolean;

beforeAll(async () => {
  [fixtureApi, cliToolApi, { cliWire: cliWireFn }] = await Promise.all([
    import(pathToFileURL(join(repo, 'apps/engine/test/support/execution.ts')).href),
    import(pathToFileURL(join(repo, 'apps/cli/src/tool.ts')).href),
    import(pathToFileURL(join(repo, 'apps/engine/src/runtime/readers.ts')).href),
  ]);
});

const fixtures = async () => fixtureApi;

it('preserves a guardian error frame and reports a missing reply after local submission as unknown', async () => {
  const { execution, host, secret } = await fixtures();
  const root = mkdtempSync(join(tmpdir(), 'rd-rpc-eof-'));
  const endpoint = { instanceId: execution.instanceId, instanceRoot: join(root, 'instances', execution.instanceId) };
  installLocalIdentity(endpoint, execution.deviceId);
  writeFileSync(join(endpoint.instanceRoot, 'instance-config.json'), JSON.stringify({ mode: 'executor', address: execution, kind: 'test' }));
  const sockets = socketDirectory(endpoint);
  let received = 0;
  const server = await listenLocal(endpoint, 'supervisor', async function* ({ request }) {
    received++;
    if (request.commandId === 'explicit-offline') throw localFailure('HOST_OFFLINE', request.commandId);
    // The authenticated guardian read the request, then closed without an answer.
  });
  const cmd = (commandId: string): WireCommandEnvelope => ({ protocolMajor: 1, method: 'organization.read', commandId, target: host, params: {} });
  try {
    const { call } = await connectExecutorSession(endpoint);
    await expect(call(secret, cmd('explicit-offline'))).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE', correlationId: 'explicit-offline' } });
    await expect(call(secret, cmd('guardian-disappeared'))).rejects.toMatchObject({
      error: { code: 'EFFECT_UNKNOWN', retry: 'reconcileFirst', correlationId: 'guardian-disappeared' },
    });
    expect(received).toBe(2);
  } finally {
    await server.close();
    rmSync(sockets, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

async function openRelayGate(extraHandlers?: RelayHandlers) {
  const { A, execution, host, hostSession, pairPorts, proofWorld, launchFor, secret, mcpSecret, sha } = await fixtures();
  const root = mkdtempSync(join(tmpdir(), 'rd-relay-'));
  const endpoint = { instanceId: execution.instanceId, instanceRoot: join(root, 'instances', execution.instanceId) };
  installLocalIdentity(endpoint, execution.deviceId);
  const config = { mode: 'executor' as const, address: execution, kind: 'test' as const };
  writeFileSync(join(endpoint.instanceRoot, 'instance-config.json'), JSON.stringify(config));
  const sockets = socketDirectory(endpoint), pending = join(endpoint.instanceRoot, 'peer-rpc-pending');
  const staged = proofWorld(root, A);
  const a = identity(), b = identity();
  const world: PeerIdentity = { mode: 'world', address: host, worldId: A.worldId, fingerprint: a.fingerprint };
  const executor: PeerIdentity = { mode: 'executor', address: execution, allowedWorlds: [A], fingerprint: b.fingerprint };
  writeFileSync(join(endpoint.instanceRoot, 'device-trust.jsonl'), JSON.stringify({ instance: execution,
    entry: { kind: 'decision', commandId: 'approved', decision: { decisionId: 'approved', targetVersion: 0 },
      paired: true, subject: { peer: world, connectionGeneration: 1 } } }) + '\n');

  const methods = ['organization.read', 'budget.read', 'occupancy.status', 'inbox.list', 'inbox.read', 'workspaces.transfer', 'conversation.send'];
  const handlers = new Map<string, (command: WireCommandEnvelope) => Promise<unknown>>(methods.map(method => [method, async () => ({ method })]));
  if (extraHandlers) for (const [method, handler] of extraHandlers) handlers.set(method, handler);
  const f = hostSession(staged, handlers);
  const launch = launchFor();
  const treeSockets = join(sockets, launch.tree.launchId);
  mkdirSync(treeSockets, { recursive: true });
  const proxyAddress = localIpcPath(treeSockets, 'm-remote.sock');
  const connected = Promise.withResolvers<Socket>();
  const proxy = createServer(socket => {
    connected.resolve(socket);
    socket.write(JSON.stringify({ generation: 1, engineLaunchId: launch.header.engineLaunchId, drain: true }) + '\n');
  });
  const identityProbe = vi.spyOn(processIdentity, 'socketPeerPid').mockResolvedValue(process.pid);
  const processRef = { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 };
  await saveEntry(endpoint.instanceRoot, { tree: launch.tree, execution, controller: host, bootId: 'fixture',
    executableDigest: '0'.repeat(64), controlSocket: localIpcPath(treeSockets, 'control.sock'), proxy: processRef, agent: processRef }, true, true);

  let left!: ReturnType<typeof createLanNode>, right!: typeof left;
  const hostRoute = peerRoundRoute(staged.options.endpoint, root, () => ({
    live: address => left.live(address),
    request: (peer, gen, kind, wire, signal, sending) =>
      left.request(peer, kind, wire, undefined, signal, gen, sending),
  }));
  const entered = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  const writer: WriterIdentity = { world: A, engineLaunchId: 'writer-1', writerEpoch: 1,
    build: { buildId: 'fixture', artifactDigest: 'a'.repeat(64) } };
  hostRoute.rpcWriter(activePeerRpcWriter(new Map([[A.worldId, writer]]), new Map(), () => writer, async (_writer, method, value) => {
    if (method === 'peerRpcLink') return f.peerRpcLink();
    const frame = (value as { frame: { originalRequestId: string } }).frame;
    if (frame.originalRequestId === 'explicit-denial') throw localFailure('ACCESS_DENIED', frame.originalRequestId);
    const callMethod = f[method] as (arg: Record<string, unknown>) => Promise<unknown>;
    const result = await callMethod(value as Record<string, unknown>);
    if (frame.originalRequestId === 'lost-after-send') {
      entered.resolve();
      await stop.promise;
    }
    return result;
  }));
  left = createLanNode(world, a, { ...pairPorts(staged, [executor]), ...hostRoute.options({ address: host, mode: 'world', kind: 'test' }).remote! });
  const pairing = await startPairing(endpoint, config, {
    identity: { open: () => b }, settings: { host: '127.0.0.1', port: 0, loopback: true, allowedWorlds: [A] },
    async bindListener(node) { right = node; return 0; },
    dial() { const [client, server] = duplexPair(); left.acceptStream(server); return client; },
  });
  const service = executorSessionRpc(endpoint.instanceRoot, execution, root, () => pairing);
  const online: boolean[] = [];
  const off = pairing.onLink((_peer, _gen, up) => online.push(up));
  const local = await listenLocal(endpoint, 'supervisor', async function* ({ request }, source, signal) {
    yield await service.local(request, source, signal);
  });
  await once(proxy.listen(proxyAddress), 'listening');
  service.start();
  await right.connect('wss://127.0.0.1', world, 2);
  await service.bind({ launch, cli: sha(secret), mcp: sha(mcpSecret) });
  const socket = await connected.promise;
  const read = createInterface({ input: socket })[Symbol.asyncIterator]();
  const { call } = await connectExecutorSession(endpoint);
  const command = (id: string, method = 'organization.read', target: WireCommandEnvelope['target'] = host,
    params: Record<string, unknown> = {}): WireCommandEnvelope => ({ protocolMajor: 1, method, target, commandId: id, params });
  const writeMcp = (sequence: number, body = JSON.stringify({ jsonrpc: '2.0', id: 'tools', method: 'tools/list' })) => {
    const id = launch.tree.launchId + ':' + sequence;
    socket.write(JSON.stringify({ kind: 'tree.mcpRequest', tree: launch.tree, sequence, commandId: id,
      header: { protocolMajor: 1, engineLaunchId: launch.header.engineLaunchId, connectionGeneration: 1,
        sender: execution, receiver: host, requestId: id },
      bytesBase64: Buffer.from(`POST /${mcpSecret} HTTP/1.1\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`).toString('base64'),
    }) + '\n');
  };
  return {
    A, endpoint, execution, host, launch, world, secret, pending, online, entered, stop,
    call, command, writeMcp, read, socket, right,
    async close() {
      stop.resolve();
      off(); service.close();
      await Promise.all([local.close(), pairing.close(), left.close()]);
      if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
      await staged.close();
      identityProbe.mockRestore();
      rmSync(sockets, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it('forwards authorized MCP tools through the executor relay', async () => {
  const gate = await openRelayGate();
  try {
    gate.writeMcp(1);
    const listAnswer = JSON.parse((await gate.read.next()).value!);
    expect(Buffer.from(listAnswer.bytesBase64, 'base64').toString()).toContain('conversation_send');
    gate.writeMcp(2, JSON.stringify({
      jsonrpc: '2.0', id: 'describe', method: 'tools/call',
      params: { name: 'tools_describe', arguments: { names: ['organization_read'] } },
    }));
    const describeAnswer = JSON.parse((await gate.read.next()).value!);
    expect(Buffer.from(describeAnswer.bytesBase64, 'base64').toString()).toContain('organization_read');
  } finally {
    await gate.close();
  }
});

it('rejects conflicting parameters for an already applied command ID', async () => {
  const gate = await openRelayGate();
  const { call, command, host, secret } = gate;
  try {
    await call(secret, command('same-number'));
    await expect(call(secret, command('same-number', 'organization.read', host, { include: 'different' })))
      .rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
  } finally {
    await gate.close();
  }
});

it('forwards authorized reads and returns explicit refusal errors with correlation IDs verbatim', async () => {
  const gate = await openRelayGate();
  const { A, call, command, launch, pending, secret } = gate;
  try {
    await expect(call(secret, command('explicit-denial'))).rejects.toMatchObject({
      error: { code: 'ACCESS_DENIED', correlationId: 'explicit-denial' },
    });
    expect(readdirSync(pending)).toEqual([]);
    await expect(call(secret, command('budget', 'budget.read', A, { scope: 'world', worldId: A.worldId }))).resolves.toEqual({ method: 'budget.read' });
    await expect(call(secret, command('seat', 'occupancy.status', launch.permit.binding.round.role))).resolves.toEqual({ method: 'occupancy.status' });
    await expect(call(secret, command('inbox', 'inbox.list', A))).resolves.toEqual({ method: 'inbox.list' });
    await expect(call(secret, command('item', 'inbox.read', A, { itemId: 'item' }))).resolves.toEqual({ method: 'inbox.read' });
  } finally {
    await gate.close();
  }
});

it('rejects cross-instance workspace transfers to unpaired destinations', async () => {
  const gate = await openRelayGate();
  const { call, command, execution, secret } = gate;
  try {
    const location = { holder: execution, rootId: 'work', relativePath: '.' };
    const transfer = command('unpaired-destination', 'workspaces.transfer', execution, {
      source: { location, version: 1 }, files: [], destination: { ...location, holder: { deviceId: 'unpaired', instanceId: 'other' } },
    });
    await expect(call(secret, transfer)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
  } finally {
    await gate.close();
  }
});

it('routes valid CLI tool wrappers in executor mode and rejects unlisted tool methods', async () => {
  const gate = await openRelayGate();
  const { A, call, command, endpoint, execution, launch, secret } = gate;
  try {
    const cliTool = cliToolApi;
    const cliWire = cliWireFn;
    const cliEnv = { RAWDESK_SESSION_TOKEN: secret, RAWDESK_ROLE: JSON.stringify(launch.permit.binding.round.role) };
    expect(cliTool.sessionExecutionMode(endpoint)).toBe('executor');
    const location = { holder: execution, rootId: 'work', relativePath: '.' };
    const transfer = command('tool-transfer', 'workspaces.transfer', execution, {
      source: { location, version: 1 }, files: [], destination: { ...location, holder: { deviceId: 'unpaired', instanceId: 'other' } },
    });
    const wrapped = { protocolMajor: 1, method: 'session.command', commandId: transfer.commandId,
      target: cliTool.sessionTarget(transfer, cliEnv.RAWDESK_ROLE), params: { secret, command: transfer } };
    expect(wrapped.target).toEqual(A);
    expect(cliWire(wrapped)).toBe(true);
    expect(cliWire({ ...wrapped, params: { ...wrapped.params, command: { ...transfer, method: 'organization.read' } } })).toBe(false);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await expect(cliTool.runToolCli(async () => ({ instance: execution,
        call: (cmd: WireCommandEnvelope) => call(secret, cmd) }), ['inbox', 'list', '--instance', endpoint.instanceId,
        '--target', JSON.stringify(A), '--command-id', 'parsed-cli'], cliEnv,
        cliTool.sessionExecutionMode(endpoint) === 'executor')).resolves.toEqual({ method: 'inbox.list' });
    } finally { stdout.mockRestore(); stderr.mockRestore(); }
  } finally {
    await gate.close();
  }
});

it('applies default activity.query caps, preserves structured hints, and drops unexpected hints on remote executor RPC', async () => {
  let seenActivityParams: Record<string, unknown> | undefined;
  const gate = await openRelayGate(new Map<string, (command: WireCommandEnvelope) => Promise<unknown>>([
    ['activity.query', async cmd => {
      seenActivityParams = cmd.params;
      return {
        events: [],
        position: { target: cmd.target, filter: cmd.params, watermark: 1, snapshotId: cmd.commandId, connectionGeneration: 1, complete: true },
      };
    }],
    ['organization.update', async cmd => ({
      commandId: cmd.commandId,
      status: 'failed',
      error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'params.changes.office', correlationId: cmd.commandId },
    })],
    ['inbox.read', async cmd => {
      throw {
        error: { code: 'ACCESS_DENIED', location: 'params.itemId', retry: 'correctInput', correlationId: cmd.commandId },
        hint: 'public-command-hint',
      };
    }],
    ['inbox.list', async () => {
      throw Object.assign(new Error('internal db failure'), { hint: 'secret-internal-hint' });
    }],
  ]));
  const { A, call, command, endpoint, execution, launch, secret } = gate;
  try {
    const cliEnv = { RAWDESK_SESSION_TOKEN: secret, RAWDESK_ROLE: JSON.stringify(launch.permit.binding.round.role) };
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await cliToolApi.runToolCli(
        async () => ({ instance: execution, call: (cmd: WireCommandEnvelope) => call(secret, cmd) }),
        ['activity', 'query', '--instance', endpoint.instanceId, '--command-id', 'rpc-activity'],
        cliEnv,
        cliToolApi.sessionExecutionMode(endpoint) === 'executor',
      );
      expect(seenActivityParams).toEqual({
        limit: 20,
        maxBytes: 16000,
        includeRoleSnapshots: false,
        excludeKinds: ['budget.usage', 'budget.reserved', 'budget.released', 'conversations.roundDelivery'],
      });

      const orgUpdate = await cliToolApi.runToolCli(
        async () => ({ instance: execution, call: (cmd: WireCommandEnvelope) => call(secret, cmd) }),
        [
          'organization', 'update', '--instance', endpoint.instanceId,
          '--command-id', 'rpc-org-hint', '--expected-version', '1',
          '--params', JSON.stringify({
            subject: { kind: 'node', id: 'n1' },
            changes: { office: { ownerDeviceId: A.deviceId, rootId: 'studio', relativePath: '.' } },
          }),
        ],
        cliEnv,
        cliToolApi.sessionExecutionMode(endpoint) === 'executor',
      );
      expect(orgUpdate).toEqual({
        commandId: 'rpc-org-hint',
        status: 'failed',
        error: { code: 'INVALID_ARGUMENT', retry: 'correctInput', location: 'params.changes.office', correlationId: 'rpc-org-hint' },
        hint: '给节点设工作目录请用 changes.roots，填写 preferredRoot 和 roots 列表。',
      });
    } finally { stdout.mockRestore(); stderr.mockRestore(); }

    const refused = await call(secret, command('rpc-throw-hint', 'inbox.read', A, { itemId: 'item-1' })).catch(reason => reason);
    expect(refused).toEqual({
      error: { code: 'ACCESS_DENIED', location: 'params.itemId', retry: 'correctInput', correlationId: 'rpc-throw-hint' },
      hint: 'public-command-hint',
    });

    const unexpected = await call(secret, command('rpc-unexpected', 'inbox.list', A, {})).catch(reason => reason);
    expect(unexpected).toMatchObject({
      error: { code: 'EFFECT_UNKNOWN', retry: 'sameCommand', correlationId: 'rpc-unexpected' },
    });
    expect(unexpected).not.toHaveProperty('hint');
    expect(JSON.stringify(unexpected)).not.toContain('secret-internal-hint');
    expect(JSON.stringify(unexpected)).not.toContain('internal db failure');
  } finally {
    await gate.close();
  }
});

it('drains MCP with 503 HOST_OFFLINE and clears unsent calls when the world link drops mid-flight', async () => {
  const gate = await openRelayGate();
  const { call, command, entered, online, pending, read, right, secret, socket, world, writeMcp } = gate;
  try {
    const inFlight = call(secret, command('lost-after-send')).catch(reason => reason);
    await Promise.race([entered.promise, inFlight.then(result => { throw Error('Call finished before disconnect: ' + JSON.stringify(result)); })]);
    right.disconnect(world);
    expect(await inFlight).toMatchObject({ error: { code: 'EFFECT_UNKNOWN' } });
    expect(JSON.parse((await read.next()).value!)).toMatchObject({ kind: 'mcp.drain' });
    writeMcp(2);
    socket.write('{"kind":"mcp.drained"}\n');
    const offlineMcp = JSON.parse((await read.next()).value!);
    expect(Buffer.from(offlineMcp.bytesBase64, 'base64').toString()).toMatch(/503[\s\S]*HOST_OFFLINE/);
    expect((await read.next()).done).toBe(true);
    await expect(call(secret, command('after-break'))).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
    expect(online).toEqual([true, false]);
    expect.soft(readdirSync(pending)).toHaveLength(1);
  } finally {
    await gate.close();
  }
});

it.each(['detach', 'unbind', 'missing-greeting', 'drain-handshake'] as const)(
  'closes the original proxy socket on %s',
  async phase => {
    const { A, execution, host, launchFor, secret, mcpSecret, sha } = await fixtures();
    const root = mkdtempSync(join(tmpdir(), 'rd-rpc-close-'));
    const endpoint = { instanceId: execution.instanceId, instanceRoot: join(root, 'instances', execution.instanceId) };
    installLocalIdentity(endpoint, execution.deviceId);
    const sockets = socketDirectory(endpoint), launch = launchFor();
    const treeSockets = join(sockets, launch.tree.launchId);
    mkdirSync(treeSockets, { recursive: true });
    const world: PeerIdentity = { mode: 'world', address: host, worldId: A.worldId, fingerprint: identity().fingerprint };
    let link = new AbortController(), generation = 2;
    const linkObservers = new Set<(peer: PeerIdentity, generation: number, online: boolean) => void>();
    const service = executorSessionRpc(endpoint.instanceRoot, execution, root, () => ({
      live: () => link.signal.aborted ? undefined : { peer: world, connectionGeneration: generation,
        trustVersion: 1, commandVersions: {}, signal: link.signal },
      request: async () => { throw Error('Lost link must not start a world RPC'); },
      onLink(observer) { linkObservers.add(observer); return () => { linkObservers.delete(observer); }; },
    }));
    const early = phase === 'drain-handshake' || phase === 'missing-greeting';
    const supportsDrain = phase === 'drain-handshake';
    const verification = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    const greeted = Promise.withResolvers<void>();
    const identityProbe = vi.spyOn(processIdentity, 'socketPeerPid').mockImplementation(async (_version, socket) => {
      if (early && phase !== 'missing-greeting') socket.once('data', () => greeted.resolve());
      entered.resolve();
      if (early) await verification.promise;
      return process.pid;
    });
    const processRef = { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 };
    const accepted = Promise.withResolvers<Socket>();
    const order: string[] = [];
    const socketsOpened = new Set<Socket>();
    const proxy = createServer(socket => {
      autoClose(socket);
      if (order.length === 0) {
        order.push('first');
        socket.once('end', () => { order.push('first EOF'); });
        accepted.resolve(socket);
        if (phase === 'missing-greeting') return;
        if (phase === 'detach' || phase === 'unbind') {
          socket.on('data', chunk => {
            if (chunk.toString().includes('"mcp.drain"')) socket.write('{"kind":"mcp.drained"}\n');
          });
        }
      } else {
        order.push('second');
      }
      socket.write(JSON.stringify({ generation: socketsOpened.size, engineLaunchId: launch.header.engineLaunchId, drain: true }) + '\n');
    });
    function autoClose(socket: Socket) {
      socketsOpened.add(socket);
      socket.once('close', () => socketsOpened.delete(socket));
    }
    function offline(notify = true) {
      link.abort();
      if (notify) for (const listener of linkObservers) listener(world, generation, false);
    }
    const bind = () => service.bind({ launch, cli: sha(secret), mcp: sha(mcpSecret) });
    try {
      await saveEntry(endpoint.instanceRoot, { tree: launch.tree, execution, controller: host, bootId: 'fixture',
        executableDigest: '0'.repeat(64), controlSocket: localIpcPath(treeSockets, 'control.sock'), proxy: processRef, agent: processRef }, true, true);
      await once(proxy.listen(localIpcPath(treeSockets, 'm-remote.sock')), 'listening');
      service.start();
      const bound = bind().catch((error: unknown) => error);
      const socket = await accepted.promise;
      const eof = once(socket, 'end');
      if (!early) {
        expect(await bound).toBeUndefined();
        if (phase === 'unbind') await service.unbind(launch);
        else offline();
      } else {
        await entered.promise;
        if (phase !== 'missing-greeting') await greeted.promise;
        offline(!supportsDrain);
        verification.resolve();
        const outcome = await bound;
        expect.soft(outcome).toMatchObject({ error: { code: 'HOST_OFFLINE' } });
      }

      if (supportsDrain) {
        const replies = createInterface({ input: socket })[Symbol.asyncIterator]();
        const first = await replies.next();
        expect(JSON.parse(first.value!)).toEqual({ kind: 'mcp.drain' });
        link = new AbortController(); generation = 3;
        const rebound = bind().catch((error: unknown) => error);
        socket.write('{"kind":"mcp.drained"}\n');
        await eof;
        expect(await rebound).toBeUndefined();
        expect(order).toEqual(['first', 'first EOF', 'second']);
      } else {
        await eof;
      }
    } finally {
      verification.resolve();
      service.close();
      for (const socket of socketsOpened) socket.destroy();
      if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
      identityProbe.mockRestore();
      rmSync(sockets, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  },
);
