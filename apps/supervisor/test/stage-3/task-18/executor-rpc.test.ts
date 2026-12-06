import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { WireCommandEnvelope } from '@rawdesk/contracts/base';
import type { WriterIdentity } from '@rawdesk/contracts/update';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { connectExecutorSession, listenLocal, localFailure, socketDirectory } from '@rawdesk/device-transport/local';
import * as processIdentity from '@rawdesk/process-platform/process-identity';
import { saveEntry } from '../../../src/inventory.js';
import { startPairing } from '../../../src/pairing.js';
import { executorSessionRpc } from '../../../src/peer-rpc.js';
import { activePeerRpcWriter, peerRoundRoute } from '../../../src/peer-round-route.js';
import { installLocalIdentity } from '../../../src/start.js';
import { identity } from '../task-17/lan-fixture.js';

const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
const fixtures = () => import(pathToFileURL(join(repo, 'apps/engine/test/stage-3/task-18/fixture.ts')).href);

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

it('carries CLI and MCP over the executor gate, preserves rejection and clears definitively unsent requests', async () => {
  const { A, execution, host, hostSession, pairPorts, proofCompany, launchFor, secret, mcpSecret, sha } = await fixtures();
  const root = mkdtempSync(join(tmpdir(), 'rd-relay-'));
  const endpoint = { instanceId: execution.instanceId, instanceRoot: join(root, 'instances', execution.instanceId) };
  installLocalIdentity(endpoint, execution.deviceId);
  const config = { mode: 'executor' as const, address: execution, kind: 'test' as const };
  writeFileSync(join(endpoint.instanceRoot, 'instance-config.json'), JSON.stringify(config));
  const sockets = socketDirectory(endpoint), pending = join(endpoint.instanceRoot, 'peer-rpc-pending');
  const staged = proofCompany(root, A);
  const a = identity(), b = identity();
  const company: PeerIdentity = { mode: 'company', address: host, companyId: A.companyId, fingerprint: a.fingerprint };
  const executor: PeerIdentity = { mode: 'executor', address: execution, allowedCompanies: [A], fingerprint: b.fingerprint };
  // Seed the test's already approved pairing. The actual device trust reader, TLS identity,
  // generation updates and both ends' authorization checks are used for every request.
  writeFileSync(join(endpoint.instanceRoot, 'device-trust.jsonl'), JSON.stringify({ instance: execution,
    entry: { kind: 'decision', commandId: 'approved', decision: { decisionId: 'approved', targetVersion: 0 },
      paired: true, subject: { peer: company, connectionGeneration: 1 } } }) + '\n');

  const methods = ['organization.read', 'budget.read', 'occupancy.status', 'inbox.list', 'inbox.read', 'workspaces.transfer'];
  const f = hostSession(staged, new Map(methods.map(method => [method, async () => ({ method })])));
  const launch = launchFor();
  const proxyAddress = join(sockets, 'm-remote.sock');
  const connected = Promise.withResolvers<Socket>();
  const proxy = createServer(socket => {
    connected.resolve(socket);
    socket.write(JSON.stringify({ generation: 1, engineLaunchId: launch.header.engineLaunchId, drain: true }) + '\n');
  });
  // No native subprocess in the Task gate: this IPC peer belongs to this very process.
  const identityProbe = vi.spyOn(processIdentity, 'socketPeerPid').mockResolvedValue(process.pid);
  const processRef = { pid: process.pid, parentPid: process.ppid, processGroupId: process.pid, startedAtUnixMicros: 1 };
  await saveEntry(endpoint.instanceRoot, { tree: launch.tree, execution, controller: host, bootId: 'fixture',
    executableDigest: '0'.repeat(64), controlSocket: join(sockets, 'control.sock'), proxy: processRef, agent: processRef }, true);

  let left!: ReturnType<typeof createLanNode>, right!: typeof left;
  const hostRoute = peerRoundRoute(staged.options.endpoint, root, () => ({
    live: address => left.live(address), request: (peer, gen, kind, wire, signal, sending) =>
      left.request(peer, kind, wire, undefined, signal, gen, sending),
  }));
  let oldWriter = false;
  const entered = Promise.withResolvers<void>();
  const stop = Promise.withResolvers<void>();
  const writer: WriterIdentity = { company: A, engineLaunchId: 'writer-1', writerEpoch: 1,
    build: { buildId: 'fixture', artifactDigest: 'a'.repeat(64) } };
  hostRoute.rpcWriter(activePeerRpcWriter(new Map([[A.companyId, writer]]), new Map(), () => writer, async (_writer, method, value) => {
    if (method === 'peerRpcLink') {
      if (oldWriter) throw localFailure('INVALID_ARGUMENT');
      return f.peerRpcLink();
    }
    const frame = (value as { frame: { originalRequestId: string } }).frame;
    if (frame.originalRequestId === 'explicit-denial') throw localFailure('ACCESS_DENIED', frame.originalRequestId);
    const result = await f[method](value as never);
    if (frame.originalRequestId === 'lost-after-send') {
      entered.resolve();
      await stop.promise;
    }
    return result;
  }));
  left = createLanNode(company, a, { ...pairPorts(staged, [executor]), ...hostRoute.options({ address: host, mode: 'company', kind: 'test' }).remote! });
  const pairing = await startPairing(endpoint, config, {
    identity: { open: () => b }, settings: { host: '127.0.0.1', port: 0, loopback: true, allowedCompanies: [A] },
    async bindListener(node) { right = node; return 0; },
    dial() { const [client, server] = duplexPair(); left.acceptStream(server); return client; },
  });
  const service = executorSessionRpc(endpoint.instanceRoot, execution, root, () => pairing);
  const online: boolean[] = [];
  const off = pairing.onLink((_peer, _gen, connected) => online.push(connected));
  const local = await listenLocal(endpoint, 'supervisor', async function* ({ request }, source, signal) {
    yield await service.local(request, source, signal);
  });
  const command = (id: string, method = 'organization.read', target: WireCommandEnvelope['target'] = host,
    params: Record<string, unknown> = {}): WireCommandEnvelope => ({ protocolMajor: 1, method, target, commandId: id, params });
  try {
    await once(proxy.listen(proxyAddress), 'listening');
    service.start();
    await right.connect('wss://127.0.0.1', company, 2);
    await service.bind({ launch, cli: sha(secret), mcp: sha(mcpSecret) });
    const socket = await connected.promise;
    const read = createInterface({ input: socket })[Symbol.asyncIterator]();
    const { call } = await connectExecutorSession(endpoint);
    const mcp = JSON.stringify({ jsonrpc: '2.0', id: 'tools', method: 'tools/list' });
    const writeMcp = (sequence: number) => {
      const id = launch.tree.launchId + ':' + sequence;
      socket.write(JSON.stringify({ kind: 'tree.mcpRequest', tree: launch.tree, sequence, commandId: id,
        header: { protocolMajor: 1, engineLaunchId: launch.header.engineLaunchId, connectionGeneration: 1,
          sender: execution, receiver: host, requestId: id },
        bytesBase64: Buffer.from(`POST /${mcpSecret} HTTP/1.1\r\nContent-Length: ${Buffer.byteLength(mcp)}\r\n\r\n${mcp}`).toString('base64'),
      }) + '\n');
    };
    writeMcp(1);
    const answer = JSON.parse((await read.next()).value!);
    expect(Buffer.from(answer.bytesBase64, 'base64').toString()).toContain('organization_read');

    await call(secret, command('same-number'));
    await expect.soft(call(secret, command('same-number', 'organization.read', host, { include: 'different' })))
      .rejects.toMatchObject({ error: { code: 'WRITE_CONFLICT' } });
    await expect(call(secret, command('explicit-denial'))).rejects.toMatchObject({
      error: { code: 'ACCESS_DENIED', correlationId: 'explicit-denial' },
    });
    expect.soft(readdirSync(pending)).toEqual([]);
    oldWriter = true;
    await expect(call(secret, command('old-build'))).rejects.toMatchObject({ error: { code: 'PROTOCOL_UNSUPPORTED' } });
    oldWriter = false;
    await expect.soft(call(secret, command('budget', 'budget.read', A, { scope: 'company', companyId: A.companyId }))).resolves.toEqual({ method: 'budget.read' });
    await expect.soft(call(secret, command('seat', 'occupancy.status', launch.permit.binding.round.role))).resolves.toEqual({ method: 'occupancy.status' });
    await expect.soft(call(secret, command('inbox', 'inbox.list', A))).resolves.toEqual({ method: 'inbox.list' });
    await expect(call(secret, command('item', 'inbox.read', A, { itemId: 'item' }))).resolves.toEqual({ method: 'inbox.read' });
    const location = { holder: execution, rootId: 'work', relativePath: '.' };
    const transfer = command('unpaired-destination', 'workspaces.transfer', execution, {
      source: { location, version: 1 }, files: [], destination: { ...location, holder: { deviceId: 'unpaired', instanceId: 'other' } },
    });
    await expect(call(secret, transfer)).rejects.toMatchObject({ error: { code: 'ACCESS_DENIED' } });
    const cliTool = await import(pathToFileURL(join(repo, 'apps/cli/src/tool.ts')).href);
    const { cliWire } = await import(pathToFileURL(join(repo, 'apps/engine/src/runtime/readers.ts')).href);
    const cliEnv = { RAWDESK_SESSION_TOKEN: secret, RAWDESK_ROLE: JSON.stringify(launch.permit.binding.round.role) };
    expect(cliTool.sessionExecutionMode(endpoint)).toBe('executor');
    const wrapped = { protocolMajor: 1, method: 'session.command', commandId: transfer.commandId,
      target: cliTool.sessionTarget(transfer, cliEnv.RAWDESK_ROLE), params: { secret, command: transfer } };
    expect(wrapped.target).toEqual(A);
    expect(cliWire(wrapped)).toBe(true);
    expect(cliWire({ ...wrapped, params: { ...wrapped.params, command: { ...transfer, method: 'organization.read' } } })).toBe(false);
    const stdout = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      await expect(cliTool.runToolCli(async () => ({ instance: execution,
        call: (command: WireCommandEnvelope) => call(secret, command) }), ['inbox', 'list', '--instance', endpoint.instanceId,
        '--target', JSON.stringify(A), '--command-id', 'parsed-cli'], cliEnv,
        cliTool.sessionExecutionMode(endpoint) === 'executor')).resolves.toEqual({ method: 'inbox.list' });
    } finally { stdout.mockRestore(); stderr.mockRestore(); }

    const inFlight = call(secret, command('lost-after-send')).catch(reason => reason);
    await Promise.race([entered.promise, inFlight.then(result => { throw Error('Call finished before disconnect: ' + JSON.stringify(result)); })]);
    right.disconnect(company);
    expect(await inFlight).toMatchObject({ error: { code: 'EFFECT_UNKNOWN' } });
    expect(JSON.parse((await read.next()).value!)).toMatchObject({ kind: 'mcp.drain' });
    // This frame was queued on the proxy before it consumed the drain marker,
    // yet reached the guardian after the link went down.
    writeMcp(2);
    socket.write('{"kind":"mcp.drained"}\n');
    const offlineMcp = JSON.parse((await read.next()).value!);
    expect(Buffer.from(offlineMcp.bytesBase64, 'base64').toString()).toMatch(/503[\s\S]*HOST_OFFLINE/);
    expect((await read.next()).done).toBe(true);
    await expect(call(secret, command('after-break'))).rejects.toMatchObject({ error: { code: 'HOST_OFFLINE' } });
    expect(online).toEqual([true, false]);
    expect.soft(readdirSync(pending)).toHaveLength(1);
  } finally {
    stop.resolve();
    off(); service.close();
    await Promise.all([local.close(), pairing.close(), left.close()]);
    if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
    await staged.close();
    identityProbe.mockRestore();
    rmSync(sockets, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  }
});

it.each(['detach', 'unbind', 'legacy-handshake', 'missing-greeting', 'drain-handshake'] as const)(
  'closes the original proxy socket on %s',
  async phase => {
    const { A, execution, host, launchFor, secret, mcpSecret, sha } = await fixtures();
    const root = mkdtempSync(join(tmpdir(), 'rd-rpc-close-'));
    const endpoint = { instanceId: execution.instanceId, instanceRoot: join(root, 'instances', execution.instanceId) };
    installLocalIdentity(endpoint, execution.deviceId);
    const sockets = socketDirectory(endpoint), launch = launchFor();
    const company: PeerIdentity = { mode: 'company', address: host, companyId: A.companyId, fingerprint: identity().fingerprint };
    let link = new AbortController(), generation = 2;
    const linkObservers = new Set<(peer: PeerIdentity, generation: number, online: boolean) => void>();
    const service = executorSessionRpc(endpoint.instanceRoot, execution, root, () => ({
      live: () => link.signal.aborted ? undefined : { peer: company, connectionGeneration: generation,
        trustVersion: 1, commandVersions: {}, signal: link.signal },
      request: async () => { throw Error('Lost link must not start a company RPC'); },
      onLink(observer) { linkObservers.add(observer); return () => { linkObservers.delete(observer); }; },
    }));
    const early = phase.endsWith('handshake') || phase === 'missing-greeting';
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
      } else {
        order.push('second');
      }
      socket.write(JSON.stringify({ generation: socketsOpened.size, engineLaunchId: launch.header.engineLaunchId,
        ...(supportsDrain && { drain: true }) }) + '\n');
    });
    function autoClose(socket: Socket) {
      socketsOpened.add(socket);
      socket.once('close', () => socketsOpened.delete(socket));
    }
    function offline(notify = true) {
      link.abort();
      if (notify) for (const listener of linkObservers) listener(company, generation, false);
    }
    // The deadline only reports broken teardown. Passing always requires the actual socket event.
    function eventually<T>(done: Promise<T>, message: string) {
      return Promise.race([done, once(AbortSignal.timeout(350), 'abort').then(() => { throw Error(message); })]);
    }
    const bind = () => service.bind({ launch, cli: sha(secret), mcp: sha(mcpSecret) });
    try {
      await saveEntry(endpoint.instanceRoot, { tree: launch.tree, execution, controller: host, bootId: 'fixture',
        executableDigest: '0'.repeat(64), controlSocket: join(sockets, 'control.sock'), proxy: processRef, agent: processRef }, true);
      await once(proxy.listen(join(sockets, 'm-remote.sock')), 'listening');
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
        if (phase !== 'missing-greeting') await eventually(greeted.promise, 'Guardian did not read the proxy greeting');
        offline(!supportsDrain);
        verification.resolve();
        const outcome = await eventually(bound, 'Binding did not stop when its handshake was aborted');
        expect.soft(outcome).toMatchObject({ error: { code: 'HOST_OFFLINE' } });
      }

      if (supportsDrain) {
        const replies = createInterface({ input: socket })[Symbol.asyncIterator]();
        const first = await eventually(replies.next(), 'New proxy never received a drain request');
        expect(JSON.parse(first.value!)).toEqual({ kind: 'mcp.drain' });
        link = new AbortController(); generation = 3;
        const rebound = bind().catch((error: unknown) => error);
        socket.write('{"kind":"mcp.drained"}\n');
        await eventually(eof, 'Guardian did not close after its drain ACK');
        expect(await eventually(rebound, 'Next generation did not attach after drain')).toBeUndefined();
        expect(order).toEqual(['first', 'first EOF', 'second']);
      } else {
        await eventually(eof, 'Legacy proxy did not receive EOF');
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
