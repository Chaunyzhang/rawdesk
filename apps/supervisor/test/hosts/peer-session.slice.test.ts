import { installApprovalPrograms, proxyName } from '../support/approval-programs.js';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, watch, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { PeerIdentity } from '@rawdesk/contracts/devices';
import { createLanNode } from '@rawdesk/device-transport/lan';
import { localIpcPath, socketDirectory } from '@rawdesk/device-transport/local';
import { previewOperations } from '@rawdesk/device-transport/port-preview';
import { readProcessSnapshot, sameProcess } from '@rawdesk/process-platform/process-identity';
import { releaseRegisteredTree } from '../../src/release-tree.js';
import { inventoryKey, publishRecord, saveEntry, type InventoryEntry } from '../../src/inventory.js';
import { challengeTree } from '../../src/control.js';
import { peerRoundRoute } from '../../src/peer-round-route.js';
import { officialPeerHost } from '../../src/peer-host.js';
import { executorSessionRpc } from '../../src/peer-rpc.js';
import { installLocalIdentity, startSupervisor } from '../../src/start.js';
import { identity, trust } from '../support/lan-fixture.js';

vi.mock('node:child_process', async original => {
  const actual = await original<typeof import('node:child_process')>();
  const { promisify } = await import('node:util');
  const run = promisify(actual.execFile);
  const wrapped = (...args: Parameters<typeof actual.execFile>) => actual.execFile(...args);
  Object.defineProperty(wrapped, promisify.custom, { value(file: string, args: string[], ...rest: unknown[]) {
    if (file === '/usr/sbin/sysctl' && args[1] === 'kern.bootsessionuuid') return Promise.resolve({ stdout: 'fixture-boot' });
    return Reflect.apply(run, undefined, [file, args, ...rest]);
  } });
  return { ...actual, execFile: wrapped };
});

it('keeps a real remote tree, loses one reply, rejects two offline calls and recovers the original receipt', async () => {
  const repo = fileURLToPath(new URL('../../../../', import.meta.url));
  const { A, B, editor, execution, host, hostSession, launchFor, pairPorts, proofWorld, secret, sha } = await import(
    pathToFileURL(join(repo, 'apps/engine/test/support/execution.ts')).href);
  const { letters } = await import(pathToFileURL(join(repo, 'apps/engine/test/support/letters.ts')).href);
  const root = mkdtempSync(join(tmpdir(), 'rd-q-'));
  const executorRoot = join(root, 'execution', 'instances', execution.instanceId);
  const bin = join(executorRoot, 'bin');
  mkdirSync(bin, { recursive: true });
  const endpoint = { instanceId: execution.instanceId, instanceRoot: executorRoot };
  const world = proofWorld(root, A), counterpart = proofWorld(root, B);
  const ak = identity(), bk = identity(), ek = identity();
  const heldBy: PeerIdentity = { mode: 'world', address: host, worldId: A.worldId, fingerprint: ak.fingerprint };
  const other: PeerIdentity = { mode: 'world', address: { deviceId: B.deviceId, instanceId: B.instanceId }, worldId: B.worldId, fingerprint: bk.fingerprint };
  const executor: PeerIdentity = { mode: 'executor', address: execution, allowedWorlds: [A], fingerprint: ek.fingerprint };
  let left!: ReturnType<typeof createLanNode>, right!: typeof left, peer!: typeof left;
  let supervisor: Awaited<ReturnType<typeof startSupervisor>> | undefined;
  let worker: ChildProcess | undefined;
  let gone: Promise<unknown> | undefined;
  let entry: InventoryEntry | undefined;
  let registeredSockets: string | undefined;
  let guardian: ReturnType<typeof executorSessionRpc> | undefined;
  const aMail = letters(world, other, () => left), bMail = letters(counterpart, heldBy, () => peer);
  type Observer = (sender: PeerIdentity, generation: number, online: boolean) => void;
  const route = (node: () => typeof left) => ({
    live: (address: typeof host) => node().live(address),
    request: (sender: PeerIdentity, generation: number, kind: 'query' | 'command',
      wire: Parameters<typeof left.requestOnControl>[3], signal?: AbortSignal, onSending?: () => void) =>
      node().request(sender, kind, wire, undefined, signal, generation, onSending),
  });
  const writerRoute = peerRoundRoute(world.options.endpoint, root, () => route(() => left));
  const writerOptions = writerRoute.options({ address: host, kind: 'test', mode: 'world' });
  let launchId = 'writer-before-disconnect';
  const lookedUp = Promise.withResolvers<unknown>();
  const operations: string[] = [];
  const observers = new Set<Observer>();
  const onLink = (observer: Observer) => { observers.add(observer); return () => { observers.delete(observer); }; };
  const openLink = (target: typeof left) => {
    const [client, server] = duplexPair();
    client.once('close', () => server.destroy()); server.once('close', () => client.destroy());
    target.acceptStream(server);
    return client;
  };
  const limitEnv = process.platform === 'win32' ? 'RAWDESK_HANDLE_CAPACITY' : 'RAWDESK_NOFILE';
  const envBefore = process.env[limitEnv];
  const physical = join(bin, proxyName);
  const launch = launchFor();
  const run = promisify(execFile);
  const command = (name: string[], id: string, target: object, params: object, credential = secret) => run(process.execPath,
    [join(repo, 'apps/cli/target/src/main.js'), ...name, '--instance', execution.instanceId, '--command-id', id,
      '--target', JSON.stringify(target), '--params', JSON.stringify(params)], {
      env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, RAWDESK_INSTANCE: execution.instanceId, RAWDESK_INSTANCE_ROOT: executorRoot,
        RAWDESK_SESSION_TOKEN: credential }, timeout: 4_000,
    }).then(({ stdout }) => JSON.parse(stdout));
  const pendingDir = join(executorRoot, 'peer-rpc-pending');
  const abort = new AbortController();
  try {
    installApprovalPrograms(repo, bin);
    installLocalIdentity(endpoint, execution.deviceId);
    const config = { address: execution, mode: 'executor' as const, kind: 'test' as const };
    writeFileSync(join(executorRoot, 'instance-config.json'), JSON.stringify(config));
    process.env[limitEnv] = '65536';
    const execPorts = { ...trust(heldBy, { operations: {}, async *deliver() {} }),
      changed(subject: { peer: PeerIdentity }, binding: { connectionGeneration: number }, online: boolean) {
        for (const notify of observers) notify(subject.peer, binding.connectionGeneration, online);
      },
    };
    left = createLanNode(heldBy, ak, { ...pairPorts(world, [other, executor]),
      operations: { ...writerOptions.remote!.operations, ...aMail.operations, ...previewOperations },
      deliver: (kind, wire, hello, signal, bytes) => hello.source.mode === 'executor'
        ? writerOptions.remote!.deliver(kind, wire, hello, signal, bytes) : aMail.deliver(kind, wire, hello),
    });
    right = createLanNode(executor, ek, execPorts, () => openLink(left));
    peer = createLanNode(other, bk, { ...pairPorts(counterpart, [heldBy]), ...bMail }, () => openLink(left));
    async function serveGuardian() {
      const installed = executorSessionRpc(executorRoot, execution, executorRoot, () => ({ ...route(() => right), onLink }));
      const options = { sessionRpc: installed.local };
      const guardian = await startSupervisor(endpoint, executorRoot, new Promise(() => {}), 'fixture', undefined, options);
      installed.start();
      return { guardian, installed };
    }
    const first = await serveGuardian();
    supervisor = first.guardian; guardian = first.installed;
    await right.connect('wss://host.invalid', heldBy, 2);
    await peer.connect('wss://world.invalid', heldBy, 2);
    const original = await bMail.assignTo(A);
    await bMail.settle();
    expect(aMail.bodies()).toContainEqual({ body: '原单' });

    registeredSockets = socketDirectory(endpoint);
    const dir = join(registeredSockets, launch.tree.launchId);
    mkdirSync(dir, { recursive: true });
    const controlSocket = localIpcPath(dir, 'control.sock');
    const ready = join(dir, 'ready');
    const child = spawn(physical, [], { env: { SystemRoot: process.env.SystemRoot,
      ...(process.platform === 'darwin' && { DYLD_INSERT_LIBRARIES: join(bin, 'boot-probe.dylib') }), RAWDESK_TREE_LAUNCH: JSON.stringify({
      local: execution, tree: launch.tree, round: launch.permit.binding.round, header: launch.header,
      supervisorPid: process.pid, hostPid: process.pid, sharedHost: true, sockets: dir,
      ownership: { route: 'remote', tree: launch.tree, world: A, execution },
      spool: join(executorRoot, 'spool'), configFile: join(executorRoot, 'execution.json'),
      identityProgram: join(bin, 'process-identity'), cwd: executorRoot,
      command: process.execPath, args: ['-e', 'process.stdin.resume()'], env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }) }, stdio: ['ignore', 'ignore', 'pipe'] });
    worker = child;
    gone = once(child, 'exit');
    void gone.catch(() => {});
    let diagnostic = '';
    child.stderr?.on('data', chunk => { diagnostic += chunk; });
    await new Promise<void>((resolve, reject) => {
      if (existsSync(ready)) { resolve(); return; }
      const onExit = () => { cleanup(); reject(Error('Native proxy failed: ' + diagnostic)); };
      const check = () => { if (existsSync(ready)) { cleanup(); resolve(); } };
      const watcher = watch(dir, check);
      const onError = (error: Error) => { cleanup(); reject(error); };
      const cleanup = () => {
        watcher.close();
        child.off('exit', onExit);
      };
      watcher.once('error', onError);
      child.once('exit', onExit);
      if (child.exitCode !== null || child.signalCode !== null) { onExit(); return; }
      check();
    });
    const identityReport = await challengeTree(controlSocket, {
      kind: 'tree.challenge', header: launch.header, tree: launch.tree, challenge: 'rpc-fixture',
    });
    entry = { ...identityReport, execution, controller: host, tree: launch.tree, controlSocket };
    await saveEntry(executorRoot, entry, true);
    await publishRecord(join(executorRoot, 'peer-launches', inventoryKey([launch.tree.launchId]) + '.json'), { launch, phase: 'opened' }, true);
    async function readUrl() {
      const socket = createConnection(localIpcPath(dir, 'm-url.sock'));
      try {
        let text = '';
        for await (const data of socket) text += data;
        return new URL(text.trim());
      } finally { socket.destroy(); }
    }
    const url = await readUrl();
    const handlers = new Map(aMail.handlers);
    handlers.set('organization.read', async () => ({ worlds: [A.worldId] }));
    const engine = hostSession(world, handlers, launch, url.pathname.slice(1));
    writerRoute.rpcWriter({ current: () => launchId, async call(world, current, method, value) {
      expect(world).toEqual(A);
      expect(current).toBe(launchId);
      if (method === 'peerRpcLink') return engine.peerRpcLink();
      const frame = (value as { frame: { originalRequestId: string; parameterDigest: string; bytesBase64?: string } }).frame;
      operations.push(method + '/' + frame.originalRequestId);
      if (frame.bytesBase64) expect(Buffer.from(frame.bytesBase64, 'base64').toString()).not.toContain(url.pathname.slice(1));
      const result = await engine[method](value as never);
      if (frame.originalRequestId === 'lost-note' && method === 'peerRpc') left.disconnect(executor);
      if (method === 'peerRpcLookup') lookedUp.resolve(result);
      return result;
    } });
    await first.installed.bind({ launch, cli: sha(secret), mcp: sha(url.pathname.slice(1)) });
    const mcp = (name: string, params: object, id: string, commandId: string, target: object = editor(A)) => fetch(url, {
      method: 'POST', signal: abort.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { commandId, target, params } } }),
    }).then(async response => ({ status: response.status, payload: await response.json() }));
    expect(await mcp('assignments_deliver', { original, delivery: { assignmentId: original.assignmentId,
      messageId: 'delivered', body: '完成交货', artifacts: [] } }, 'online-mcp', 'send-delivery'))
      .toMatchObject({ status: 200, payload: { result: { isError: false } } });
    await aMail.settle();
    const note = { destination: B, message: { conversationId: 'peer-note', messageId: 'peer-note', body: '发给对端',
      recipients: [editor(B)], workspace: world.workspace } };
    await expect(command(['conversation', 'send'], 'lost-note', A, note)).rejects.toMatchObject({ stderr: expect.stringContaining('EFFECT_UNKNOWN') });
    await expect(command(['conversation', 'send'], 'offline-cli', A, note)).rejects.toMatchObject({ stderr: expect.stringContaining('HOST_OFFLINE') });
    expect(await mcp('assignments_deliver', {}, 'offline-mcp', 'offline-mcp')).toMatchObject({
      status: 503, payload: { error: { code: 'HOST_OFFLINE' } },
    });
    expect(existsSync(join(executorRoot, 'spool', 'mcp'))).toBe(false);
    expect(readdirSync(pendingDir)).toHaveLength(1);
    await aMail.settle();
    expect(bMail.bodies().filter((row: { body: string }) => row.body === '完成交货')).toHaveLength(1);
    expect(bMail.bodies().filter((row: { body: string }) => row.body === '发给对端')).toHaveLength(1);

    writeFileSync(join(executorRoot, 'owner-control.json'), '{}'); // Neither enroll nor sign with a real helper.
    await expect.soft(run(process.execPath, [join(repo, 'apps/cli/target/src/main.js'), 'owner', 'pair', '--params',
      JSON.stringify({ subject: { peer: heldBy, connectionGeneration: 3 }, pairingId: 'fixture' }), '--expected-version', '0'], {
      env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot, RAWDESK_INSTANCE: execution.instanceId, RAWDESK_INSTANCE_ROOT: executorRoot,
        RAWDESK_SESSION_TOKEN: secret }, timeout: 4_000,
    })).rejects.toMatchObject({ stderr: expect.stringContaining('ACCESS_DENIED') });

    guardian.close();
    launchId = 'writer-after-disconnect';
    await right.connect('wss://host.invalid', heldBy, 3);
    const checkpoint = join(executorRoot, 'trees', launch.tree.launchId);
    mkdirSync(checkpoint, { recursive: true });
    const receipt = { state: 'possiblySent', sourceRef: launch.header.requestId };
    writeFileSync(join(checkpoint, 'driver.json'), JSON.stringify({ tree: launch.tree, admission: { receipt, permit: launch.permit,
      requestId: launch.header.requestId, digest: launch.parameterDigest } }));
    // Let Task-17's real inspect register first while the old guardian still owns
    // the same local listener. RPC recovery must reuse that exact writer and generation.
    const existingHost = officialPeerHost(executorRoot, execution, executorRoot, socketDirectory(endpoint));
    try {
      expect(await existingHost.inspect(launch, { world: A, execution, engineLaunchId: launchId, connectionGeneration: 3 })).toEqual(receipt);
    } finally { existingHost.detach(); }
    await supervisor.close();
    const second = await serveGuardian();
    guardian = second.installed; supervisor = second.guardian;
    const lookupReceipt = await Promise.race([
      lookedUp.promise,
      gone.then(() => {
        throw Error(`Native proxy exited (${child.signalCode ?? child.exitCode}) before reconnection queried original request: ${operations.join(', ')}`);
      }),
    ]);
    expect(lookupReceipt).toMatchObject({ outcome: { state: 'replied', originalRequestId: 'lost-note' } });
    expect(await command(['organization', 'read'], 'new-cli', host, {})).toEqual({ worlds: [A.worldId] });
    const resumed = await mcp('organization_read', {}, 'new-mcp', 'resumed-mcp', host);
    expect(resumed).toMatchObject({ status: 200, payload: { result: { isError: false } } });
    await expect(command(['owner', 'challenge'], 'owner-cmd', A, {})).rejects.toMatchObject({ stderr: expect.stringContaining('ACCESS_DENIED') });
    expect(operations).not.toContain('peerRpc/owner-cmd');
    expect(operations.filter(call => call.includes('lost-note'))).toEqual(['peerRpc/lost-note', 'peerRpcLookup/lost-note']);
    expect(operations.filter(call => call.includes('offline'))).toEqual([]);
    expect(engine.receipts()).toHaveLength(4);
    expect(readdirSync(pendingDir)).toHaveLength(0);
    expect(existsSync(join(executorRoot, 'spool', 'mcp'))).toBe(false);
  } finally {
    abort.abort();
    if (envBefore === undefined) delete process.env[limitEnv];
    else process.env[limitEnv] = envBefore;
    try {
      if (entry) await releaseRegisteredTree(executorRoot, entry, launch.permit.binding.round, true);
    } finally {
      guardian?.close();
      if (worker?.exitCode === null && worker.signalCode === null) worker.kill();
      await gone;
      if (entry) {
        const remaining = await readProcessSnapshot(executorRoot);
        for (const process of [entry.agent, entry.proxy]) {
          if (process && remaining.has(process.pid)) expect(sameProcess(remaining.get(process.pid)!, process)).toBe(false);
        }
      }
      await writerRoute.close(); aMail.close(); bMail.close();
      await Promise.all([supervisor?.close(), left?.close(), right?.close(), peer?.close(), world.close(), counterpart.close()]);
      if (registeredSockets) rmSync(registeredSockets, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 20_000);
